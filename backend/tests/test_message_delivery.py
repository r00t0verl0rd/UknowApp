"""Web messaging and provider-independent delivery tests."""
import json

import pytest
from app.bots_gateway.gateway import media_path
from app.bots_gateway.operations import receive_message
from app.models import ConnectorDelivery, Message
from app.modules.communication.accounts import get_messenger_pair, sync_messenger_account
from app.modules.communication.contracts import MessengerPlatform
from app.modules.communication.outbox import enqueue_web_delivery, job_payload, record_result
from helpers import create_conversation


def login(client, username, password):
    response = client.post(
        "/api/auth/login",
        json={"username": username, "password": password},
    )
    assert response.status_code == 200
    return response.json()


@pytest.mark.parametrize("body", ["Ответ доступен в UknowApp", "student@example.test", "@sample_user", "https://t.me/sample_user", "+1 202 555 0100"])
def test_chat_delivery_ticks_follow_uknowapp_persistence_and_read_state(api, body):
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    created = admin.post(
        "/api/admin/assignments",
        json={
            "teacher_id": users["teacher-one"],
            "student_id": users["student-one"],
        },
    )
    assert created.status_code == 201
    conversation_id = created.json()["id"]

    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    student = make_client()
    login(student, "student-one", "student-password-1")

    sent = teacher.post(
        f"/api/panel/conversations/{conversation_id}/messages",
        json={"text": body},
    )
    assert sent.status_code == 201
    assert sent.json()["delivery_status"] == "delivered"
    assert sent.json()["panel_read_at"] is None

    # Счётчик зависит от прочтения, а не от доставки.
    student_inbox_before_read = student.get("/api/panel/conversations")
    assert student_inbox_before_read.status_code == 200
    assert student_inbox_before_read.json()[0]["unread_count"] == 1

    # Ученик получает сообщение без привязки Telegram.
    received = student.get(
        f"/api/panel/conversations/{conversation_id}/messages",
    )
    assert received.status_code == 200
    assert received.json()[0]["text"] == body
    student_inbox_after_read = student.get("/api/panel/conversations")
    assert student_inbox_after_read.status_code == 200
    assert student_inbox_after_read.json()[0]["unread_count"] == 0

    # Прочтение — отдельное событие, меняющее галочки.
    refreshed = teacher.get(
        f"/api/panel/conversations/{conversation_id}/messages",
    )
    assert refreshed.status_code == 200
    assert refreshed.json()[0]["delivery_status"] == "delivered"
    assert refreshed.json()[0]["panel_read_at"] is not None
    recovered = teacher.post(
        f"/api/panel/conversations/{conversation_id}/sync",
        json={"after_id": sent.json()["id"], "known_message_ids": [sent.json()["id"]]},
    )
    assert recovered.status_code == 200
    assert recovered.json()["messages"] == []
    assert recovered.json()["updated_messages"][0]["panel_read_at"] is not None
    direct = teacher.get(f"/api/panel/messages/{sent.json()['id']}")
    assert direct.status_code == 200
    assert direct.json()["panel_read_at"] is not None

    # Обратное направление использует те же счётчики.
    student_reply = student.post(
        f"/api/panel/conversations/{conversation_id}/messages",
        json={"text": body},
    )
    assert student_reply.status_code == 201
    teacher_inbox_before_read = teacher.get("/api/panel/conversations")
    assert teacher_inbox_before_read.status_code == 200
    assert teacher_inbox_before_read.json()[0]["unread_count"] == 1
    teacher_read = teacher.get(
        f"/api/panel/conversations/{conversation_id}/messages",
    )
    assert teacher_read.status_code == 200
    teacher_inbox_after_read = teacher.get("/api/panel/conversations")
    assert teacher_inbox_after_read.status_code == 200
    assert teacher_inbox_after_read.json()[0]["unread_count"] == 0


def test_personal_chat_exposes_admin_read_receipt_to_sender(api):
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    created = admin.post(
        "/api/panel/personal-conversations",
        json={"user_id": users["teacher-one"]},
    )
    assert created.status_code == 201
    conversation_id = created.json()["id"]

    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    sent = teacher.post(
        f"/api/panel/personal-conversations/{conversation_id}/messages",
        json={"text": "Личное сообщение", "client_message_id": "personal-retry-001"},
    )
    sent_duplicate = teacher.post(
        f"/api/panel/personal-conversations/{conversation_id}/messages",
        json={"text": "Личное сообщение", "client_message_id": "personal-retry-001"},
    )
    assert sent.status_code == 201
    assert sent_duplicate.json()["id"] == sent.json()["id"]
    assert sent.json()["panel_read_at"] is None

    admin_inbox_before_read = admin.get("/api/panel/personal-conversations")
    assert admin_inbox_before_read.status_code == 200
    assert admin_inbox_before_read.json()[0]["unread_count"] == 1

    admin_received = admin.get(
        f"/api/panel/personal-conversations/{conversation_id}/messages",
    )
    assert admin_received.status_code == 200
    assert admin_received.json()[0]["text"] == "Личное сообщение"
    admin_inbox_after_read = admin.get("/api/panel/personal-conversations")
    assert admin_inbox_after_read.status_code == 200
    assert admin_inbox_after_read.json()[0]["unread_count"] == 0

    teacher_refreshed = teacher.get(
        f"/api/panel/personal-conversations/{conversation_id}/messages",
    )
    assert teacher_refreshed.status_code == 200
    assert teacher_refreshed.json()[0]["panel_read_at"] is not None
    direct = teacher.get(f"/api/panel/personal-messages/{sent.json()['id']}")
    assert direct.status_code == 200
    assert direct.json()["panel_read_at"] is not None
    recovered = teacher.post(
        f"/api/panel/personal-conversations/{conversation_id}/sync",
        json={"after_id": sent.json()["id"], "known_message_ids": [sent.json()["id"]]},
    )
    assert recovered.status_code == 200
    assert recovered.json()["messages"] == []
    assert recovered.json()["updated_messages"][0]["panel_read_at"] is not None
    assert recovered.json()["summary"]["unread_count"] == 0



@pytest.mark.parametrize("personal", [False, True])
def test_background_fetch_preserves_unread_until_explicit_receipt(api, personal):
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    if personal:
        collection = "/api/panel/personal-conversations"
        created = admin.post(collection, json={"user_id": users["teacher-one"]})
        reader = admin
    else:
        collection = "/api/panel/conversations"
        created = admin.post("/api/admin/assignments", json={
            "teacher_id": users["teacher-one"], "student_id": users["student-one"],
        })
        reader = make_client()
        login(reader, "student-one", "student-password-1")
    assert created.status_code == 201
    path = f"{collection}/{created.json()['id']}"

    first = teacher.post(f"{path}/messages", json={"text": "Первое"})
    first_id = first.json()["id"]
    fetched = reader.get(f"{path}/messages", params={"limit": 50, "mark_read": "false"})
    assert [row["id"] for row in fetched.json()] == [first_id]
    sync = reader.post(f"{path}/sync", json={"mark_read": False, "paged": True})
    assert sync.json()["summary"]["unread_count"] == 1
    assert sync.json()["messages"][0]["panel_read_at"] is None

    second = teacher.post(f"{path}/messages", json={"text": "Пришло после загрузки"})
    second_id = second.json()["id"]
    receipt = reader.post(f"{path}/read", json={"message_ids": [first_id]})
    assert receipt.status_code == 200
    assert receipt.json()["unread_count"] == 1
    repeated = reader.post(f"{path}/read", json={"message_ids": [first_id]})
    assert repeated.json()["unread_count"] == 1
    statuses = teacher.get(f"{path}/messages", params={"mark_read": "false"}).json()
    assert statuses[0]["panel_read_at"]
    assert statuses[1]["panel_read_at"] is None

    if not personal:
        # Квитанции наблюдателя не меняют прочтение участника.
        observed = admin.get(collection).json()[0]
        assert observed["unread_count"] == 1
        assert observed["admin_unread_count"] == 2
        assert "admin_unread_count" not in reader.get(collection).json()[0]
        history = admin.get(f"{path}/messages").json()
        assert all(row["admin_read_at"] is None for row in history)
        assert admin.post(f"{path}/sync", json={"paged": True}).json()["summary"]["admin_unread_count"] == 2
        receipt = admin.post(f"{path}/read", json={"message_ids": [second_id]}).json()
        assert receipt["unread_count"] == 1
        assert receipt["admin_unread_count"] == 1
        assert "admin_read_at" not in teacher.get(f"{path}/messages", params={"mark_read": "false"}).json()[0]
        other_admin_session = make_client()
        login(other_admin_session, "test-admin", "a-long-test-password-123")
        assert other_admin_session.get(collection).json()[0]["admin_unread_count"] == 1
        assert other_admin_session.post(f"{path}/read", json={"message_ids": [second_id]}).json()["admin_unread_count"] == 1
    assert reader.post(f"{path}/read", json={"message_ids": [second_id]}).json()["unread_count"] == 0
    assert admin.get(collection).json()[0]["unread_count"] == 0
    if not personal:
        assert admin.get(collection).json()[0]["admin_unread_count"] == 1
        assert other_admin_session.post(f"{path}/read", json={"message_ids": [first_id]}).json()["admin_unread_count"] == 0
        assert admin.get(collection).json()[0]["admin_unread_count"] == 0
        assert reader.get(collection).json()[0]["unread_count"] == 0


def test_personal_attachments_are_private_downloadable_and_idempotent(api):
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    student = make_client()
    login(student, "student-one", "student-password-1")

    for member, user_id, name in (
        (teacher, users["teacher-one"], "teacher"),
        (student, users["student-one"], "student"),
    ):
        created = admin.post("/api/panel/personal-conversations", json={"user_id": user_id})
        assert created.status_code == 201
        chat_id = created.json()["id"]
        path = f"/api/panel/personal-conversations/{chat_id}/attachments"
        payload = {"text": "Смотрите вложение", "client_message_id": f"test-upload-{name}"}
        file = {"file": ("notes.txt", b"Hello from private chat", "text/plain")}
        uploaded = member.post(path, data=payload, files=file)
        assert uploaded.status_code == 201, uploaded.text
        message = uploaded.json()
        assert message["content_type"] == "document"
        assert message["text"] == "Смотрите вложение"
        assert message["metadata"]["media"]["file_name"] == "notes.txt"
        assert message["metadata"]["media"]["archive_status"] == "stored"
        assert "local_path" not in message["metadata"]["media"]
        duplicate = member.post(path, data=payload, files=file)
        assert duplicate.status_code == 201
        assert duplicate.json()["id"] == message["id"]

        media_url = f"/api/panel/personal-messages/{message['id']}/media"
        received = admin.get(media_url)
        assert received.status_code == 200
        assert received.content == b"Hello from private chat"
        cached = {"If-None-Match": received.headers["etag"]}
        assert received.headers["cache-control"] == "private, no-cache"
        reused = admin.get(media_url, headers=cached)
        assert reused.status_code == 304 and reused.content == b""
        received_by_sender = member.get(media_url)
        assert received_by_sender.status_code == 200
        part = member.get(media_url, headers={"Range": "bytes=0-4"})
        assert part.status_code == 206 and part.content == b"Hello"
        assert part.headers["content-range"] == f"bytes 0-4/{len(received.content)}"
        assert part.headers["accept-ranges"] == "bytes"
        tail = member.get(media_url, headers={"Range": "bytes=-4", "If-Range": received.headers["etag"]})
        assert tail.status_code == 206 and tail.content == b"chat"
        assert member.get(media_url, headers={"Range": "bytes=9999-"}).status_code == 416
        forced = member.get(media_url, params={"download": "true"})
        assert forced.status_code == 200
        assert forced.headers["content-disposition"].startswith("attachment")
        assert forced.content == received.content
        unrelated = student if name == "teacher" else teacher
        assert unrelated.get(media_url, headers=cached).status_code == 404
        summary = admin.get(f"/api/panel/personal-conversations/{chat_id}/messages")
        assert summary.status_code == 200
        assert summary.json()[0]["metadata"]["media"]["file_name"] == "notes.txt"

        removed = member.delete(f"/api/panel/personal-messages/{message['id']}")
        assert removed.status_code == 200
        assert admin.get(media_url).status_code == 404



def test_missing_personal_attachment_keeps_history_available(api, monkeypatch, tmp_path):
    from app.infrastructure.storage import uploads
    from app.modules.personal_chat import operations

    media_root = tmp_path / "test-media"
    for module in (uploads, operations):
        monkeypatch.setattr(module, "MEDIA_DIR", media_root)
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    chat_id = admin.post("/api/panel/personal-conversations", json={
        "user_id": users["teacher-one"],
    }).json()["id"]
    uploaded = teacher.post(
        f"/api/panel/personal-conversations/{chat_id}/attachments",
        files={"file": ("missing.txt", b"test file", "text/plain")},
    )
    assert uploaded.status_code == 201
    message_id = uploaded.json()["id"]
    assert uploaded.json()["metadata"]["media"]["available"] is True
    for path in media_root.rglob("*"):
        if path.is_file():
            path.unlink()
    history = admin.get(f"/api/panel/personal-conversations/{chat_id}/messages")
    assert history.status_code == 200
    assert history.json()[0]["metadata"]["media"]["available"] is False
    assert "local_path" not in history.json()[0]["metadata"]["media"]
    assert admin.get(f"/api/panel/personal-messages/{message_id}/media").status_code == 404


def test_participant_attachment_batch_retry_persists_each_file_once(api, monkeypatch, tmp_path):
    import io
    from zipfile import ZipFile

    from app.infrastructure.storage import media, uploads
    from app.modules.panel import conversations

    root = tmp_path / "attachments"
    for module in (media, uploads, conversations):
        monkeypatch.setattr(module, "MEDIA_DIR", root)
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    created = admin.post("/api/admin/assignments", json={
        "teacher_id": users["teacher-one"], "student_id": users["student-one"],
    })
    assert created.status_code == 201
    chat_id = created.json()["id"]
    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    student = make_client()
    login(student, "student-one", "student-password-1")
    base = f"/api/panel/conversations/{chat_id}"
    sent_ids = []
    for index, content in enumerate((b"first", b"second", b"third")):
        fields = {"client_message_id": "ag:" + "a" * 32 + f":{index:02d}", "text": "Материалы" if index == 0 else ""}
        files = {"file": (f"file-{index}.txt", content, "text/plain")}
        sent = teacher.post(base + "/attachments", data=fields, files=files)
        assert sent.status_code == 201, sent.text
        retried = teacher.post(base + "/attachments", data=fields, files=files)
        assert retried.status_code == 201, retried.text
        assert retried.json()["id"] == sent.json()["id"]
        sent_ids.append(sent.json()["id"])

    assert len(set(sent_ids)) == 3
    assert len(list(root.rglob("*.txt"))) == 3
    received = student.get(base + "/messages", params={"mark_read": "false"})
    assert received.status_code == 200
    assert [row["id"] for row in received.json()] == sent_ids
    assert [row["text"] for row in received.json()] == ["Материалы", "", ""]
    assert student.get("/api/panel/conversations").json()[0]["unread_count"] == 3
    groups = [row["metadata"]["attachment_group"] for row in received.json()]
    assert len({group["id"] for group in groups}) == 1
    assert [group["index"] for group in groups] == [0, 1, 2]
    response = student.get(f"/api/panel/messages/{sent_ids[1]}/media?group=true")
    assert response.status_code == 200
    assert "attachment" in response.headers["content-disposition"]
    with ZipFile(io.BytesIO(response.content)) as archive:
        assert archive.namelist() == ["01_file-0.txt", "02_file-1.txt", "03_file-2.txt"]
        assert [archive.read(name) for name in archive.namelist()] == [b"first", b"second", b"third"]
    bad = teacher.post(base + "/attachments",
        data={"client_message_id": "ag:" + "a" * 32 + ":13"},
        files={"file": ("overflow.txt", b"overflow", "text/plain")})
    assert bad.status_code == 400
    assert len(list(root.rglob("*.txt"))) == 3


def test_messenger_pair_requires_both_participants_on_same_platform(api):
    _, users, sessions = api
    with sessions() as db:
        teacher_id = users["teacher-one"]
        student_id = users["student-one"]
        sync_messenger_account(
            db, teacher_id, MessengerPlatform.TELEGRAM,
            external_user_id="teacher-telegram-user",
        )
        db.commit()

        teacher_account, student_account = get_messenger_pair(
            db, teacher_id, student_id, MessengerPlatform.TELEGRAM,
        )
        assert teacher_account is not None
        assert student_account is None

        sync_messenger_account(
            db, student_id, MessengerPlatform.TELEGRAM,
            external_user_id="student-telegram-user",
        )
        db.commit()
        teacher_account, student_account = get_messenger_pair(
            db, teacher_id, student_id, MessengerPlatform.TELEGRAM,
        )
        assert teacher_account is not None
        assert student_account is not None
        assert get_messenger_pair(
            db, teacher_id, student_id, MessengerPlatform.MAX,
        ) == (None, None)


def test_panel_message_client_id_prevents_duplicate_persistence(api):
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    assignment = admin.post(
        "/api/admin/assignments",
        json={"teacher_id": users["teacher-one"], "student_id": users["student-one"]},
    )
    conversation_id = assignment.json()["id"]

    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    payload = {"text": "Повторно отправленный запрос", "client_message_id": "retry-key-001"}
    first = teacher.post(
        f"/api/panel/conversations/{conversation_id}/messages",
        json=payload,
    )
    second = teacher.post(
        f"/api/panel/conversations/{conversation_id}/messages",
        json=payload,
    )
    assert first.status_code == second.status_code == 201
    assert first.json()["id"] == second.json()["id"]
    rows = teacher.get(f"/api/panel/conversations/{conversation_id}/messages")
    assert len(rows.json()) == 1


@pytest.mark.parametrize("role,linked,targets", [
    ("teacher", ("student",), {"student-chat"}),
    ("student", ("teacher",), {"teacher-chat"}),
    ("admin", ("student", "teacher"), {"student-chat", "teacher-chat"}),
    ("admin", ("student",), {"student-chat"}),
    ("teacher", ("teacher",), set()),
    ("student", ("student",), set()),
    ("admin", (), set()),
])
def test_panel_delivery_uses_recipient_connection_only(api, role, linked, targets):
    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        for party in linked:
            sync_messenger_account(db, users[party + "-one"], "alpha", party, party + "-chat")
        db.commit()
        row = Message(conversation_id=chat.id, sender_id=chat.student_id if role == "student" else chat.teacher_id,
                      sender_role=role, text="Reply", delivery_status="delivered")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("alpha",))
        db.commit()
        jobs = db.query(ConnectorDelivery).all()
        assert {job.chat_id for job in jobs} == targets
        for job in jobs:
            assert job_payload(db, job)["text"].endswith("Reply")
            record_result(db, job, "delivered", "provider-id")
        assert row.delivery_status == "delivered"


def test_reply_without_linked_student_is_still_saved(api):
    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        sync_messenger_account(db, chat.teacher_id, "alpha", "teacher", "100")
        db.commit()
        receive_message(db, "alpha", {"id":"one", "actor":"teacher", "channel":"private",
            "chat_id":"100", "conversation_id":chat.id, "kind":"text", "text":"Reply"}, ("alpha",), media_path)
        assert db.query(Message).one().text == "Reply"
        assert db.query(ConnectorDelivery).count() == 0


@pytest.mark.parametrize("personal", [False, True])
def test_deleted_last_message_id_cannot_be_reused(api, personal):
    make_client, users, _ = api
    admin = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    student = make_client()
    login(student, "student-one", "student-password-1")
    if personal:
        created = admin.post("/api/panel/personal-conversations",
                             json={"user_id": users["student-one"]})
        reader = admin
        collection = "personal-conversations"
        resource = "personal-messages"
    else:
        created = admin.post("/api/admin/assignments", json={
            "teacher_id": users["teacher-one"], "student_id": users["student-one"]})
        reader = make_client()
        login(reader, "teacher-one", "teacher-password-1")
        collection = "conversations"
        resource = "messages"
    assert created.status_code == 201
    path = f"/api/panel/{collection}/{created.json()['id']}"
    sent = student.post(path + "/messages", json={"text": "first"})
    assert sent.status_code == 201
    old = sent.json()["id"]
    assert student.delete(f"/api/panel/{resource}/{old}").status_code == 200
    sent = student.post(path + "/messages", json={"text": "second"})
    assert sent.status_code == 201
    assert sent.json()["id"] > old
    sync = reader.post(path + "/sync", json={
        "after_id": old, "known_message_ids": [old], "paged": True, "mark_read": False})
    assert sync.status_code == 200
    assert sync.json()["deleted_message_ids"] == [old]
    assert [row["text"] for row in sync.json()["messages"]] == ["second"]

@pytest.mark.parametrize("role,source", [
    ("admin", "web"), ("teacher", "web"), ("student", "web"),
    ("teacher", "telegram"), ("student", "telegram"),
    ("teacher", "max"), ("student", "max"),
])
@pytest.mark.parametrize("kind,name,mime", [
    ("photo", "image.png", "image/png"), ("document", "lesson.pdf", "application/pdf"),
    ("audio", "music.mp3", "audio/mpeg"), ("voice", "voice.ogg", "audio/ogg"),
    ("video", "lesson.mp4", "video/mp4"), ("video_note", "circle.mp4", "video/mp4"),
    ("animation", "gif.gif", "image/gif"), ("sticker", "sticker.webp", "image/webp"),
])
def test_media_fanout_preserves_archive_for_all_roles_and_sources(api, tmp_path, role, source, kind, name, mime):
    from app.models import User

    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        for platform in ("telegram", "max"):
            sync_messenger_account(db, chat.teacher_id, platform, "123", "123")
            sync_messenger_account(db, chat.student_id, platform, "456", "456")
        db.commit()
        path = tmp_path / name
        path.write_bytes(b"test media bytes")
        media = {"kind": kind, "file_name": name, "mime_type": mime,
                 "file_size": path.stat().st_size, "local_path": name, "archive_status": "stored"}
        sender = chat.student_id if role == "student" else chat.teacher_id
        if source == "web":
            if role == "admin":
                admin = User(role="admin", full_name="Admin")
                db.add(admin)
                db.flush()
                sender = admin.id
            row = Message(conversation_id=chat.id, sender_id=sender, sender_role=role,
                          text="caption", content_type=kind, delivery_status="delivered",
                          metadata_json=json.dumps({"media": media}))
            db.add(row)
            db.flush()
            enqueue_web_delivery(db, row, ("telegram", "max"))
            db.commit()
        else:
            actor = "123" if role == "teacher" else "456"
            receive_message(db, source, {"id": "test-media", "actor": actor,
                "chat_id": actor, "channel": "private", "conversation_id": chat.id,
                "kind": kind, "text": "caption", "media": media},
                ("telegram", "max"), lambda platform, event: (path, name))
            row = db.query(Message).one()
        assert row.sender_role == role
        assert json.loads(row.metadata_json)["media"]["archive_status"] == "stored"
        targets = {chat.student_id, chat.teacher_id} if role == "admin" else {
            chat.student_id if role == "teacher" else chat.teacher_id}
        jobs = db.query(ConnectorDelivery).filter_by(message_id=row.id).all()
        assert {(job.platform, job.recipient_id) for job in jobs} == {
            (platform, uid) for platform in ("telegram", "max") for uid in targets}
        for job in jobs:
            payload = job_payload(db, job)
            assert payload["kind"] == kind
            assert payload["media"]["file_name"] == name
            assert payload["media"]["mime_type"] == mime
            assert payload["media"]["file_size"] == path.stat().st_size
            assert payload["text"].endswith("caption")
            record_result(db, job, "delivered", "sent-" + job.id)
        assert path.read_bytes() == b"test media bytes"

@pytest.mark.parametrize("role", ["admin", "teacher", "student"])
@pytest.mark.parametrize("name,mime,kind", [
    ("image.png", "image/png", "photo"), ("lesson.pdf", "application/pdf", "document"),
    ("voice.ogg", "audio/ogg", "voice"), ("music.mp3", "audio/mpeg", "audio"),
    ("video.mp4", "video/mp4", "video"), ("animation.gif", "image/gif", "animation"),
])
def test_web_attachment_api_archives_and_fans_out_to_private_and_group_routes(api, monkeypatch, tmp_path, role, name, mime, kind):
    from types import SimpleNamespace

    from app.bots_gateway import gateway
    from app.infrastructure.storage import uploads
    from app.main import app
    from app.models import ExternalEndpoint
    from app.modules.panel import conversations

    for module in (uploads, conversations, gateway):
        monkeypatch.setattr(module, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(app.state, "bots_gateway", SimpleNamespace(
        platforms=("telegram", "max"), wake_outbox=lambda: None), raising=False)
    make_client, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        chat_id, teacher_id, student_id = chat.id, chat.teacher_id, chat.student_id
        for platform in ("telegram", "max"):
            sync_messenger_account(db, teacher_id, platform, "123", "123")
            sync_messenger_account(db, student_id, platform, "456", "456")
            db.add(ExternalEndpoint(platform=platform, user_id=student_id,
                                    chat_id="-1001" if platform == "telegram" else "-2002",
                                    thread_id="47" if platform == "telegram" else ""))
        db.commit()
    clients = {}
    for party, username, password in [
        ("admin", "test-admin", "a-long-test-password-123"),
        ("teacher", "teacher-one", "teacher-password-1"),
        ("student", "student-one", "student-password-1"),
    ]:
        clients[party] = make_client()
        login(clients[party], username, password)
    url = f"/api/panel/conversations/{chat_id}/attachments"
    file = {"file": (name, b"attachment bytes", mime)}
    fields = {"text": "caption", "client_message_id": "web-media-test"}
    response = clients[role].post(url, files=file, data=fields)
    assert response.status_code == 201, response.text
    message = response.json()
    assert message["content_type"] == kind
    assert message["metadata"]["media"]["archive_status"] == "stored"
    assert clients[role].post(url, files=file, data=fields).json()["id"] == message["id"]
    for client in clients.values():
        stored = client.get(f"/api/panel/messages/{message['id']}/media")
        assert stored.status_code == 200
        assert stored.content == b"attachment bytes"
        if mime.startswith(("audio/", "video/")):
            url = f"/api/panel/messages/{message['id']}/media"
            first = client.get(url, headers={"Range": "bytes=0-3"})
            assert first.status_code == 206 and first.content == b"atta"
            assert first.headers["content-range"] == f"bytes 0-3/{len(stored.content)}"
            assert first.headers["content-disposition"].startswith("inline")
            last = client.get(url, headers={"Range": "bytes=-5"})
            assert last.status_code == 206 and last.content == b"bytes"
            assert first.headers["etag"] == stored.headers["etag"]
    with sessions() as db:
        jobs = db.query(ConnectorDelivery).filter_by(message_id=message["id"]).all()
        expected = set()
        for platform, group, thread in (("telegram", "-1001", "47"), ("max", "-2002", "")):
            if role != "student":
                expected.update({(platform, student_id, "456", ""), (platform, student_id, group, thread)})
            if role != "teacher":
                expected.add((platform, teacher_id, "123", ""))
        assert {(job.platform, job.recipient_id, job.chat_id, job.thread_id) for job in jobs} == expected
        for job in jobs:
            payload = job_payload(db, job)
            assert payload["media"]["file_name"] == name
            assert payload["media"]["mime_type"] == mime
            assert payload["media"]["file_size"] == len(b"attachment bytes")


@pytest.mark.parametrize("platform,chat,thread", [("telegram", "-1001", "47"), ("max", "-2002", "")])
@pytest.mark.parametrize("kind,mime,name", [("voice", "audio/ogg", "voice.ogg"), ("video", "video/mp4", "video.mp4"),
                                             ("photo", "image/png", "photo.png"), ("document", "application/pdf", "file.pdf")])
def test_student_group_media_reaches_teacher_in_both_bots(api, tmp_path, platform, chat, thread, kind, mime, name):
    from app.models import ExternalEndpoint

    _, users, sessions = api
    with sessions() as db:
        conversation = create_conversation(db, users["teacher-one"], users["student-one"])
        for provider in ("telegram", "max"):
            sync_messenger_account(db, conversation.teacher_id, provider, "123", "123")
            sync_messenger_account(db, conversation.student_id, provider, "456", "456")
        db.add(ExternalEndpoint(platform=platform, user_id=conversation.student_id,
                                chat_id=chat, thread_id=thread))
        db.commit()
        path = tmp_path / name
        path.write_bytes(b"media bytes")
        receive_message(db, platform, {"id": "group-media", "actor": "456", "chat_id": chat,
            "thread_id": thread, "channel": "group", "kind": kind, "text": "",
            "media": {"file_name": name, "mime_type": mime}},
            ("telegram", "max"), lambda _platform, _event: (path, name))
        row = db.query(Message).one()
        assert row.sender_id == conversation.student_id
        assert json.loads(row.metadata_json)["media"]["archive_status"] == "stored"
        jobs = db.query(ConnectorDelivery).all()
        assert {(job.platform, job.recipient_id) for job in jobs} == {
            ("telegram", conversation.teacher_id), ("max", conversation.teacher_id)}
        assert all(job_payload(db, job)["media"]["file_name"] == name for job in jobs)


@pytest.mark.parametrize("source,role,channel", [
    ("telegram", "student", "private"), ("telegram", "teacher", "private"),
    ("max", "student", "private"), ("max", "teacher", "private"),
    ("telegram", "student", "group"), ("max", "student", "group"),
])
def test_bot_messages_reach_panel_history_sync_and_original_media(api, monkeypatch, tmp_path, source, role, channel):
    from app.bots_gateway import gateway
    from app.models import ExternalEndpoint
    from app.modules.panel import conversations, link_previews

    for module in (gateway, conversations):
        monkeypatch.setattr(module, "MEDIA_DIR", tmp_path)
    make_client, users, sessions = api
    clients = {}
    for party, username, password in [
        ("admin", "test-admin", "a-long-test-password-123"),
        ("teacher", "teacher-one", "teacher-password-1"),
        ("student", "student-one", "student-password-1"),
        ("other", "teacher-two", "teacher-password-2"),
    ]:
        clients[party] = make_client()
        login(clients[party], username, password)
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        chat_id = chat.id
        for platform in ("telegram", "max"):
            sync_messenger_account(db, chat.teacher_id, platform, "123", "123")
            sync_messenger_account(db, chat.student_id, platform, "456", "456")
        actor = "123" if role == "teacher" else "456"
        address, thread = actor, ""
        if channel == "group":
            address, thread = ("-1001", "47") if source == "telegram" else ("-2002", "")
            db.add(ExternalEndpoint(platform=source, user_id=chat.student_id,
                                    chat_id=address, thread_id=thread))
        db.commit()

    base = f"/api/panel/conversations/{chat_id}"
    url = "https://example.org/lesson?q=1"
    async def preview(value):
        assert value == url
        return {"site": "Example", "title": "Lesson", "description": "", "image": None}
    monkeypatch.setattr(link_previews, "preview_for", preview)
    cursor = 0
    for kind, filename, mime in [
        ("text", "", ""), ("photo", "image.webp", "image/webp"),
        ("voice", "voice.ogg", "audio/ogg"), ("audio", "song.mp3", "audio/mpeg"),
        ("video", "clip.mp4", "video/mp4"), ("video_note", "circle.mp4", "video/mp4"),
        ("animation", "gif.gif", "image/gif"), ("sticker", "sticker.webp", "image/webp"),
        ("document", "lesson.pdf", "application/pdf"),
    ]:
        ident = "panel-" + kind
        content = ("fixture-" + kind).encode()
        event = {"id": ident, "actor": actor, "chat_id": address, "thread_id": thread,
                 "channel": channel, "conversation_id": chat_id, "kind": kind, "text": url}
        if filename:
            path, _ = gateway.media_path(source, ident)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            event["media"] = {"file_name": filename, "mime_type": mime, "width": 640, "height": 480}
        with sessions() as db:
            receive_message(db, source, event, ("telegram", "max"), gateway.media_path)
            receive_message(db, source, event, ("telegram", "max"), gateway.media_path)
            row = db.query(Message).order_by(Message.id.desc()).first()
            message_id = row.id
            assert row.sender_role == role
            assert db.query(ConnectorDelivery).filter_by(message_id=message_id).count() == 2

        for party in ("admin", "teacher", "student"):
            client = clients[party]
            sync = client.post(base + "/sync", json={"after_id": cursor, "mark_read": False})
            assert sync.status_code == 200
            assert [item["id"] for item in sync.json()["messages"]] == [message_id]
            item = sync.json()["messages"][0]
            assert item["content_type"] == kind and item["text"] == url
            assert client.get(f"/api/panel/messages/{message_id}").json()["text"] == url
            if filename:
                metadata = item["metadata"]["media"]
                assert metadata["archive_status"] == "stored"
                assert metadata["file_name"] == filename
                assert metadata["width"] == 640 and metadata["height"] == 480
                result = client.get(f"/api/panel/messages/{message_id}/media")
                assert result.status_code == 200 and result.content == content
            if kind == "text":
                result = client.get(f"/api/panel/messages/{message_id}/link-preview")
                assert result.status_code == 200 and result.json()["title"] == "Lesson"
        assert clients["other"].get(f"/api/panel/messages/{message_id}").status_code in (403, 404)
        if filename:
            assert clients["other"].get(f"/api/panel/messages/{message_id}/media").status_code in (403, 404)
        cursor = message_id

def test_personal_group_zip_uses_private_chat_access(api, monkeypatch, tmp_path):
    import io
    from zipfile import ZipFile

    from app.infrastructure.storage import media, uploads
    from app.modules.personal_chat import operations

    for module in (media, uploads, operations):
        monkeypatch.setattr(module, "MEDIA_DIR", tmp_path)
    make_client, users, _ = api
    admin, teacher, student = make_client(), make_client(), make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    login(teacher, "teacher-one", "teacher-password-1")
    login(student, "student-one", "student-password-1")
    chat_id = admin.post("/api/panel/personal-conversations", json={"user_id": users["teacher-one"]}).json()["id"]
    base = f"/api/panel/personal-conversations/{chat_id}/attachments"
    first_id = None
    for index, content in enumerate((b"one", b"two")):
        response = teacher.post(base, data={"client_message_id": "ag:" + "c" * 32 + f":{index:02d}"},
                                files={"file": ("file.txt", content, "text/plain")})
        assert response.status_code == 201, response.text
        first_id = first_id or response.json()["id"]
    url = f"/api/panel/personal-messages/{first_id}/media?group=true"
    assert student.get(url).status_code == 404
    response = admin.get(url)
    assert response.status_code == 200
    with ZipFile(io.BytesIO(response.content)) as archive:
        assert archive.namelist() == ["01_file.txt", "02_file.txt"]
        assert [archive.read(name) for name in archive.namelist()] == [b"one", b"two"]
