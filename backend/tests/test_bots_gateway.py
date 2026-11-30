"""Provider-neutral gateway invariants (no provider SDK required)."""
import hashlib
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from app.bots_gateway import gateway
from app.bots_gateway.operations import receive_message, rpc
from app.models import (
    Assignment,
    BotEventReceipt,
    ConnectionCode,
    ConnectorDeletion,
    ConnectorDelivery,
    Conversation,
    ExternalEndpoint,
    Message,
    MessengerAccount,
    User,
)
from app.modules.communication.accounts import sync_messenger_account
from app.modules.communication.outbox import (
    enqueue_message_deletions,
    enqueue_web_delivery,
    record_result,
)
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import event, select

SECRET = "test-media-" + "x" * 40  # pragma: allowlist secret


def authorize(db, platform, payload):
    result = rpc(db, platform, "delivery.authorize_batch", {"jobs": [payload]})[payload["id"]]
    if not result["ok"]:
        raise HTTPException(result["code"])
    return result["result"]


def prepare(db, users):
    teacher = db.get(User, users["teacher-one"])
    student = db.get(User, users["student-one"])
    assignment = Assignment(teacher_id=teacher.id, student_id=student.id, active=True)
    db.add(assignment)
    db.flush()
    chat = Conversation(assignment=assignment, teacher=teacher, student=student, status="active")
    db.add(chat)
    sync_messenger_account(db, teacher.id, "alpha", "teacher", "100")
    sync_messenger_account(db, student.id, "beta", "student", "200")
    db.commit()
    return chat


def test_media_is_platform_scoped_and_idempotent(tmp_path, monkeypatch):
    app = FastAPI()
    app.state.bots_gateway = SimpleNamespace(platforms=("alpha", "beta"))
    app.include_router(gateway.router)
    monkeypatch.setattr(gateway, "MEDIA_DIR", tmp_path)
    monkeypatch.setenv("BOTS_MEDIA_SECRET_ALPHA", SECRET)
    monkeypatch.setenv("BOTS_MEDIA_SECRET_BETA", SECRET + "beta")
    headers = {"Authorization": "Bearer " + SECRET}
    with TestClient(app) as client:
        url = "/internal/bots/media/alpha/inbound/event-1"
        assert client.put(url, content=b"test").status_code == 403
        assert client.put(url.replace("/alpha/", "/beta/"), content=b"test", headers=headers).status_code == 403
        assert client.put(url, content=b"test", headers=headers).json() == {"size": 4}
        assert client.put(url, content=b"new", headers=headers).json() == {"size": 4}
        assert gateway.media_path("alpha", "event-1")[0].read_bytes() == b"test"


@pytest.mark.parametrize("body", ["hello", "student@example.test", "@sample_user", "https://t.me/sample_user", "+1 202 555 0100"])
def test_inbound_receipt_and_cross_provider_outbox(api, body):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        chat_id = chat.id
        event = {"id":"event-1", "external_message_id":"42", "actor":"student", "chat_id":"200",
                 "channel":"private", "kind":"text", "text":body}
        receive_message(db, "beta", event, ("alpha", "beta"), gateway.media_path)
        receive_message(db, "beta", event, ("alpha", "beta"), gateway.media_path)
        # Повтор события сохраняет исходный ID сообщения.
        receive_message(db, "beta", {**event, "id":"event-2"}, ("alpha", "beta"), gateway.media_path)
        assert db.query(Message).count() == 1
        assert db.query(BotEventReceipt).count() == 2
        job = db.query(ConnectorDelivery).one()
        assert job.platform == "alpha" and job.chat_id == "100"
        assert job.status == "queued"
        assert authorize(db, "alpha", {"id":job.id})["text"].endswith(body)
        with pytest.raises(HTTPException):
            authorize(db, "beta", {"id":job.id})
        view = rpc(db, "alpha", "conversation.open", {"actor":"teacher", "conversation_id":chat_id})
        assert view["messages"][0]["text"] == body
        record_result(db, job, "delivered", "message-123")
        record_result(db, job, "unknown")
        row = db.query(Message).one()
        assert json.loads(row.metadata_json)["messenger_deliveries"]["alpha"]["status"] == "delivered"


def test_max_private_delivery_works_in_both_directions(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        teacher_max = "teacher-max"
        student_max = "student-max"
        sync_messenger_account(db, chat.teacher_id, "max", teacher_max, teacher_max)
        sync_messenger_account(db, chat.student_id, "max", student_max, student_max)
        db.commit()

        receive_message(db, "max", {"id": "student-max-1", "external_message_id": "s1",
            "actor": student_max, "chat_id": student_max, "channel": "private",
            "kind": "text", "text": "Вопрос ученика"}, ("max",), gateway.media_path)
        student_message = db.query(Message).filter_by(source_platform="max").one()
        student_delivery = db.query(ConnectorDelivery).filter_by(message_id=student_message.id).one()
        assert (student_delivery.platform, student_delivery.recipient_id, student_delivery.chat_id) == (
            "max", chat.teacher_id, teacher_max)
        assert authorize(db, "max", {"id": student_delivery.id})["text"].endswith("Вопрос ученика")
        record_result(db, student_delivery, "delivered", "teacher-reply-id")

        receive_message(db, "max", {"id": "teacher-max-1", "external_message_id": "t1",
            "actor": teacher_max, "chat_id": teacher_max, "channel": "private",
            "conversation_id": chat.id, "kind": "text", "text": "Ответ преподавателя"},
            ("max",), gateway.media_path)
        teacher_message = db.query(Message).filter_by(source_platform="max", sender_id=chat.teacher_id).one()
        teacher_delivery = db.query(ConnectorDelivery).filter_by(message_id=teacher_message.id).one()
        assert (teacher_delivery.platform, teacher_delivery.recipient_id, teacher_delivery.chat_id) == (
            "max", chat.student_id, student_max)
        assert authorize(db, "max", {"id": teacher_delivery.id})["text"].endswith("Ответ преподавателя")


@pytest.mark.parametrize("platform", ["telegram", "max"])
def test_connection_code_cannot_move_account_between_school_profiles(api, platform):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        actor = "99887766"
        sync_messenger_account(db, chat.teacher_id, platform, actor, actor)
        now = datetime.now(UTC)
        for user_id, code in ((chat.student_id, "STUDENT2"), (users["teacher-two"], "TEACHER2"),
                              (chat.teacher_id, "TEACHER3")):
            db.add(ConnectionCode(user_id=user_id, code_hash=hashlib.sha256(code.encode()).hexdigest(),
                                  created_at=now, expires_at=now + timedelta(days=36500)))
        db.commit()

        for code in ("STUDENT2", "TEACHER2"):
            result = rpc(db, platform, "account.bind", {"actor": actor, "chat_id": actor, "code": code})
            assert result == {"account": None, "reason": "identity_already_linked"}
            account = db.scalar(select(MessengerAccount).where(
                MessengerAccount.platform == platform, MessengerAccount.external_user_id == actor,
            ))
            assert account.user_id == chat.teacher_id
            assert db.query(MessengerAccount).filter_by(platform=platform).count() == 1

        result = rpc(db, platform, "account.bind", {"actor": actor, "chat_id": actor, "code": "TEACHER3"})
        assert result["account"]["id"] == chat.teacher_id
        sync_messenger_account(db, chat.teacher_id, platform, None)
        db.commit()
        result = rpc(db, platform, "account.bind", {"actor": actor, "chat_id": actor, "code": "STUDENT2"})
        assert result["account"]["id"] == chat.student_id


def test_account_cannot_open_other_conversation(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, users["teacher-two"], "alpha", "other", "300")
        db.commit()
        with pytest.raises(HTTPException) as err:
            rpc(db, "alpha", "conversation.open", {"actor":"other", "conversation_id":chat.id})
        assert err.value.status_code == 403


def test_web_outbox_rolls_back_with_message(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                      text="queued", metadata_json="{}")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("alpha", "beta"))
        db.flush()
        assert db.query(ConnectorDelivery).count() == 1
        db.rollback()
        assert db.query(Message).count() == db.query(ConnectorDelivery).count() == 0


def test_revoked_binding_cancels_pending_job(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                      text="queued", metadata_json="{}")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("alpha", "beta"))
        db.commit()
        job = db.query(ConnectorDelivery).one()
        sync_messenger_account(db, chat.student_id, "beta", None)
        db.commit()
        with pytest.raises(HTTPException) as err:
            authorize(db, "beta", {"id":job.id})
        assert err.value.status_code == 403
        assert job.status == "cancelled"


def reply(db, chat, kind="text"):
    row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                  text="reply", content_type=kind, metadata_json=json.dumps(
                      {"media": {"archive_status": "stored", "file_name": "photo.jpg", "mime_type": "image/jpeg"}}
                      if kind == "photo" else {}))
    db.add(row)
    db.flush()
    enqueue_web_delivery(db, row, ("alpha", "beta"))
    db.commit()
    return row


@pytest.mark.parametrize("kind", ["text", "photo"])
def test_private_and_group_fanout_and_partial_delivery(api, kind):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        db.add(ExternalEndpoint(platform="beta", user_id=chat.student_id,
                                chat_id="group", thread_id="topic", preferred=False))
        db.commit()
        receive_message(db, "beta", {"id":"private-1", "actor":"student", "chat_id":"200",
                        "channel":"private", "kind":"text", "text":"hello"}, ("alpha", "beta"), gateway.media_path)
        row = reply(db, chat, kind)
        jobs = db.query(ConnectorDelivery).filter_by(message_id=row.id).all()
        assert {(j.chat_id, j.thread_id) for j in jobs} == {("200", ""), ("group", "topic")}
        group = next(j for j in jobs if j.thread_id)
        private = next(j for j in jobs if not j.thread_id)
        payload = authorize(db, "beta", {"id":group.id})
        assert payload["thread_id"] == "topic"
        assert bool(payload["media"]) == (kind == "photo")
        record_result(db, group, "failed")
        assert json.loads(row.metadata_json)["messenger_deliveries"]["beta"]["status"] == "queued"
        assert authorize(db, "beta", {"id":private.id})["thread_id"] is None
        record_result(db, private, "delivered", "1000")
        ledger = json.loads(row.metadata_json)["messenger_deliveries"]["beta"]
        assert ledger["status"] == "partial"
        assert ledger["delivered"][0]["endpoint_type"] == "private"
        assert ledger["errors"][0]["endpoint_type"] == "group"
        assert db.query(Message).count() == 2


def test_bot_reply_fanout_and_rebind(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        rpc(db, "beta", "endpoint.bind", {"actor":"student","chat_id":"group","thread_id":"topic"})
        receive_message(db, "alpha", {"id":"teacher-1","actor":"teacher","chat_id":"100",
                        "channel":"private","conversation_id":chat.id,"kind":"text","text":"hello"},
                        ("alpha","beta"), gateway.media_path)
        assert db.query(Message).count() == 1
        jobs = db.query(ConnectorDelivery).all()
        assert len(jobs) == 2
        group = next(j for j in jobs if j.thread_id)
        private = next(j for j in jobs if not j.thread_id)
        rpc(db, "beta", "endpoint.bind", {"actor":"student","chat_id":"new-group","thread_id":"new-topic"})
        with pytest.raises(HTTPException) as err:
            authorize(db, "beta", {"id":group.id})
        assert err.value.status_code == 403
        assert group.status == "cancelled"
        assert authorize(db, "beta", {"id":private.id})["chat_id"] == "200"


def test_delete_copies_in_both_chats(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        rpc(db, "beta", "endpoint.bind", {"actor":"student","chat_id":"group","thread_id":"topic"})
        row = reply(db, chat)
        for job in db.query(ConnectorDelivery).all():
            record_result(db, job, "delivered", "123")
        assert len(json.loads(row.metadata_json)["messenger_deliveries"]["beta"]["delivered"]) == 2
        assert enqueue_message_deletions(db, row) == (2, 0)
        db.delete(row)
        db.commit()
        assert db.query(Message).count() == 0
        deletes = db.query(ConnectorDeletion).all()
        assert {d.chat_id for d in deletes} == {"group", "200"}
        for deletion in deletes:
            assert authorize(db, "beta", {"id":deletion.id})["operation"] == "delete"
            record_result(db, deletion, "delivered", "123")
        assert all(d.status == "delivered" for d in deletes)


def test_late_receipt_after_deletion(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        rpc(db, "beta", "endpoint.bind", {"actor":"student","chat_id":"group","thread_id":"topic"})
        row = reply(db, chat)
        jobs = db.query(ConnectorDelivery).all()
        group = next(j for j in jobs if j.thread_id)
        private = next(j for j in jobs if not j.thread_id)
        authorize(db, "beta", {"id":group.id})
        assert enqueue_message_deletions(db, row) == (1, 0)
        db.delete(row)
        db.commit()
        assert private.status == "cancelled"
        assert group.message_id is None
        record_result(db, group, "delivered", "late-id")
        assert db.query(ConnectorDeletion).one().chat_id == "group"
        record_result(db, group, "delivered", "late-id")
        assert db.query(ConnectorDeletion).count() == 1



def test_batch_claim_retry_and_route_order(api):
    from datetime import timedelta

    from app.bots_gateway import transport
    from app.modules.communication.outbox import now_utc

    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        rpc(db, "beta", "endpoint.bind", {"actor":"student","chat_id":"group","thread_id":"topic"})
        first = reply(db, chat)
        second = reply(db, chat)
        jobs = db.query(ConnectorDelivery).order_by(ConnectorDelivery.created_at, ConnectorDelivery.id).all()
        first_private = next(j for j in jobs if j.message_id == first.id and not j.thread_id)
        first_group = next(j for j in jobs if j.message_id == first.id and j.thread_id)
        second_private = next(j for j in jobs if j.message_id == second.id and not j.thread_id)
        claim = "a" * 32
        batch = rpc(db, "beta", "delivery.authorize_batch", {"jobs":[
            {"id":first_private.id,"claim":claim}, {"id":first_group.id,"claim":"b"*32},
            {"id":second_private.id,"claim":"c"*32}]})
        assert batch[first_private.id]["ok"] and batch[first_group.id]["ok"]
        assert batch[second_private.id] == {"ok":False,"code":425}
        assert authorize(db, "beta", {"id":first_private.id,"claim":claim})["id"] == first_private.id
        with pytest.raises(HTTPException) as error:
            authorize(db, "beta", {"id":first_private.id,"claim":"d"*32})
        assert error.value.status_code == 425
        first_private.started_at = now_utc() - timedelta(minutes=20)
        db.commit()
        transport.project_pending(db, ("beta",), {})
        assert first_private.id in {e[0] for e in transport.candidates(db, ("beta",))}
        with pytest.raises(HTTPException) as error:
            authorize(db, "beta", {"id":first_private.id,"claim":"d"*32})
        assert error.value.status_code == 409
        record_result(db, first_private, "delivered", "receipt")
        assert authorize(db, "beta", {"id":second_private.id,"claim":"c"*32})["id"] == second_private.id


def test_additive_recovery_migration(tmp_path):
    from app.migrations.delivery_recovery import upgrade_delivery_recovery
    from sqlalchemy import create_engine, inspect, text

    engine = create_engine("sqlite:///" + str(tmp_path / "legacy.sqlite"))
    with engine.begin() as c:
        for table in ("connector_deliveries", "connector_deletions"):
            c.execute(text("CREATE TABLE " + table + " (id VARCHAR(64) PRIMARY KEY)"))
            c.execute(text("INSERT INTO " + table + " VALUES (:value)"), {"value": "old"})  # nosec B608 - fixed test table names
        upgrade_delivery_recovery(c)
        upgrade_delivery_recovery(c)
        for table in ("connector_deliveries", "connector_deletions"):
            assert {"claim_id","started_at","published_at","broker_seq"} <= {col["name"] for col in inspect(c).get_columns(table)}
            assert c.scalar(text("SELECT id FROM " + table)) == "old"  # nosec B608 - fixed test table names


def test_outbox_publishes_private_and_topic_independently():
    import asyncio
    from types import SimpleNamespace

    from app.bots_gateway.contracts import decode

    async def run():
        core = gateway.BotsGateway()
        private_started = asyncio.Event()
        topic_started = asyncio.Event()
        calls = []

        async def publish(subject, data, headers):
            job = decode(data)
            calls.append(job["id"])
            if job["id"] == "private-1":
                private_started.set()
                await topic_started.wait()
                raise OSError("simulated temporary publication failure")
            if job["id"] == "topic-1":
                topic_started.set()
                await private_started.wait()
            return SimpleNamespace(seq=len(calls))

        core.js = SimpleNamespace(publish=publish)
        entries = [
            ("private-1", "telegram", "200", "", "queued", False, None),
            ("private-2", "telegram", "200", "", "queued", False, None),
            ("topic-1", "telegram", "-1001", "7", "queued", False, None),
            ("topic-2", "telegram", "-1001", "7", "queued", False, None),
        ]
        try:
            acks = await asyncio.wait_for(core.publish_route_batch(entries), 2)
            assert {job_id for job_id, _ in acks} == {"topic-1", "topic-2"}
            assert "private-2" not in calls
            assert calls.index("topic-1") < calls.index("topic-2")
        finally:
            await core.close()

    asyncio.run(run())


def test_topic_and_private_keep_independent_order_for_ten_messages(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        rpc(db, "beta", "endpoint.bind", {"actor":"student","chat_id":"group","thread_id":"topic"})
        messages = [reply(db, chat) for _ in range(10)]
        private, group = [], []
        for message in messages:
            jobs = db.query(ConnectorDelivery).filter_by(message_id=message.id).all()
            assert len(jobs) == 2
            private.append(next(j for j in jobs if not j.thread_id))
            group.append(next(j for j in jobs if j.thread_id))
        # Задержка личного адреса не блокирует группу.
        authorize(db, "beta", {"id":private[0].id})
        for i, job in enumerate(group):
            assert authorize(db, "beta", {"id":job.id})["thread_id"] == "topic"
            record_result(db, job, "delivered", str(i+1))
        record_result(db, private[0], "delivered", "1")
        for i, job in enumerate(private[1:], 2):
            assert authorize(db, "beta", {"id":job.id})["thread_id"] is None
            record_result(db, job, "delivered", str(i))
        for message in messages:
            ledger = json.loads(message.metadata_json)["messenger_deliveries"]["beta"]
            assert ledger["status"] == "delivered"
            assert {item["endpoint_type"] for item in ledger["delivered"]} == {"private", "group"}


def test_initial_topic_binding_routes_first_teacher_message_without_student_message(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        assert not db.query(Message).count()
        args = {"actor": "student", "chat_id": "group", "thread_id": "topic"}
        assert rpc(db, "beta", "endpoint.bind", args) == {"bound": True}
        assert rpc(db, "beta", "endpoint.bind", args) == {"bound": True}
        first = reply(db, chat)
        jobs = db.query(ConnectorDelivery).filter_by(message_id=first.id).all()
        assert {(job.chat_id, job.thread_id) for job in jobs} == {("200", ""), ("group", "topic")}
        assert db.query(Message).count() == 1
        for job in jobs:
            payload = authorize(db, "beta", {"id": job.id})
            assert payload["chat_id"] == job.chat_id
            assert payload["thread_id"] == (job.thread_id or None)


def test_telegram_candidate_discovery_is_platform_and_role_scoped(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        sync_messenger_account(db, chat.teacher_id, "telegram", "456", "456")
        db.commit()
        assert rpc(db, "telegram", "endpoint.student_candidates", {"after": 0}) == {
            "actors": ["123"], "next": None,
        }
        with pytest.raises(HTTPException) as exc:
            rpc(db, "alpha", "endpoint.student_candidates", {"after": 0})
        assert exc.value.status_code == 403


def test_telegram_forum_moves_between_groups_but_not_topics(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        sync_messenger_account(db, chat.teacher_id, "telegram", "456", "456")
        sync_messenger_account(db, users["student-two"], "telegram", "789", "789")
        db.add(ExternalEndpoint(platform="telegram", user_id=users["student-two"],
                                chat_id="-1001", thread_id="99"))
        db.commit()
        first = {"id": "forum-first", "external_message_id": "48", "actor": "123",
                 "chat_id": "-1001", "thread_id": "47", "channel": "group",
                 "kind": "text", "text": "1"}
        assert db.get(ExternalEndpoint, ("telegram", chat.student_id)) is None
        # Сообщение работает без приглашения и команды.
        receive_message(db, "telegram", first, ("telegram",), gateway.media_path)
        endpoint = db.get(ExternalEndpoint, ("telegram", chat.student_id))
        assert (endpoint.chat_id, endpoint.thread_id) == ("-1001", "47")
        incoming = db.query(Message).filter_by(sender_id=chat.student_id).one()
        assert incoming.text == "1"
        assert json.loads(incoming.metadata_json)["source_thread_id"] == "47"
        assert db.query(ConnectorDelivery).filter_by(message_id=incoming.id).one().chat_id == "456"

        def teacher_reply():
            row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                          text="Reply", metadata_json="{}", delivery_status="delivered")
            db.add(row)
            db.flush()
            enqueue_web_delivery(db, row, ("telegram",))
            db.commit()
            return db.query(ConnectorDelivery).filter_by(message_id=row.id).all()

        jobs = teacher_reply()
        assert {(job.chat_id, job.thread_id) for job in jobs} == {("123", ""), ("-1001", "47")}
        for job in jobs:
            payload = authorize(db, "telegram", {"id": job.id})
            assert payload["chat_id"] == job.chat_id
            assert payload["thread_id"] == (job.thread_id or None)
            record_result(db, job, "delivered", "previous-copy")
        with pytest.raises(HTTPException) as exc:
            receive_message(db, "telegram", {**first, "id": "occupied", "external_message_id": "49",
                            "thread_id": "99"}, ("telegram",), gateway.media_path)
        assert exc.value.status_code == 403
        db.rollback()
        assert (endpoint.chat_id, endpoint.thread_id) == ("-1001", "47")

        # Нельзя привязать другую свободную тему этой группы.
        def allowed(group, thread):
            return rpc(db, "telegram", "account.resolve", {"actor": "123", "group": True,
                       "chat_id": group, "thread_id": thread})["route_allowed"]

        assert not allowed("-1001", "69")
        with pytest.raises(HTTPException) as exc:
            receive_message(db, "telegram", {**first, "id": "other-topic",
                            "external_message_id": "70", "thread_id": "69"},
                            ("telegram",), gateway.media_path)
        assert exc.value.status_code == 403
        # Нельзя занять тему, уже назначенную другому ученику.
        other = db.get(ExternalEndpoint, ("telegram", users["student-two"]))
        other.chat_id = "-1002"
        db.commit()
        with pytest.raises(HTTPException) as exc:
            receive_message(db, "telegram", {**first, "id": "other-owner",
                            "external_message_id": "71", "chat_id": "-1002", "thread_id": "99"},
                            ("telegram",), gateway.media_path)
        assert exc.value.status_code == 409
        db.rollback()
        assert (endpoint.chat_id, endpoint.thread_id) == ("-1001", "47")
        # Первое сообщение новой группы заменяет старый адрес.
        queued = teacher_reply()
        assert allowed("-1002", "69")
        receive_message(db, "telegram", {**first, "id": "new-group",
                        "external_message_id": "73", "chat_id": "-1002", "thread_id": "69"},
                        ("telegram",), gateway.media_path)
        assert (endpoint.chat_id, endpoint.thread_id) == ("-1002", "69")
        assert not allowed("-1002", "47")
        with pytest.raises(HTTPException) as exc:
            receive_message(db, "telegram", {**first, "id": "new-group-other-topic",
                            "external_message_id": "74", "chat_id": "-1002", "thread_id": "47"},
                            ("telegram",), gateway.media_path)
        assert exc.value.status_code == 403
        receive_message(db, "telegram", {**first, "id": "forum-replay"}, ("telegram",), gateway.media_path)
        assert (endpoint.chat_id, endpoint.thread_id) == ("-1002", "69")
        old_job = next(job for job in queued if job.thread_id)
        with pytest.raises(HTTPException) as exc:
            authorize(db, "telegram", {"id": old_job.id})
        assert exc.value.status_code == 403 and old_job.status == "cancelled"
        receive_message(db, "telegram", {**first, "id": "private", "external_message_id": "71",
                        "chat_id": "123", "thread_id": None, "channel": "private"},
                        ("telegram",), gateway.media_path)
        assert (endpoint.chat_id, endpoint.thread_id) == ("-1002", "69")
        assert db.query(Message).filter_by(sender_id=chat.student_id).count() == 3
        assert {(job.chat_id, job.thread_id) for job in teacher_reply()} == {("123", ""), ("-1002", "69")}
        assert allowed("-1002", "69")
        assert (other.chat_id, other.thread_id) == ("-1002", "99")
        for actor in ("456", "999"):
            with pytest.raises(HTTPException) as exc:
                receive_message(db, "telegram", {**first, "id": "invalid-" + actor,
                                "actor": actor, "conversation_id": chat.id}, ("telegram",), gateway.media_path)
            assert exc.value.status_code == 403


def test_group_identity_lookup_does_not_read_message_history(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        sync_messenger_account(db, chat.teacher_id, "telegram", "456", "456")
        sync_messenger_account(db, users["student-two"], "telegram", "789", "789")
        db.commit()
        chat_id = chat.id
        db.expire_all()
        statements = []

        def capture(*args):
            statements.append(args[2].lower())

        engine = db.get_bind()
        event.listen(engine, "before_cursor_execute", capture)
        try:
            for actor, role, conversations, budget in (
                ("123", "student", [{"id": chat_id}], 2),
                ("456", "teacher", [], 1),
                ("789", "student", [], 2),
                ("999", None, [], 1),
            ):
                statements.clear()
                result = rpc(db, "telegram", "account.resolve", {"actor": actor, "group": True})
                assert result["conversations"] == conversations
                assert (result["account"]["role"] if result["account"] else None) == role
                assert len(statements) <= budget, statements
                assert not any(" from messages" in sql.replace("\n", " ") or
                               "row_number(" in sql for sql in statements)
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        # Преподаватель получает полный список в личном чате.
        view = rpc(db, "telegram", "account.resolve", {"actor": "456"})
        assert view["conversations"][0]["id"] == chat_id
        assert "unread_previews" in view["conversations"][0]


def test_outbox_fanout_uses_two_selects_and_is_idempotent_before_flush(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        rpc(db, "beta", "endpoint.bind", {"actor": "student", "chat_id": "group", "thread_id": "topic"})
        sync_messenger_account(db, chat.student_id, "alpha", "other-student", "300")
        db.commit()
        row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                      text="Reply", metadata_json="{}")
        db.add(row)
        db.flush()
        statements = []

        def capture(*args):
            if args[2].lstrip().upper().startswith("SELECT"):
                statements.append(args[2])

        engine = db.get_bind()
        event.listen(engine, "before_cursor_execute", capture)
        try:
            enqueue_web_delivery(db, row, ())
            assert not statements
            enqueue_web_delivery(db, row, ("alpha", "beta"))
            assert len(statements) == 2, statements
            # Повторная постановка учитывает незаписанные ORM-строки.
            enqueue_web_delivery(db, row, ("alpha", "beta"))
        finally:
            event.remove(engine, "before_cursor_execute", capture)
        db.commit()
        jobs = db.query(ConnectorDelivery).filter_by(message_id=row.id).all()
        assert {(j.platform, j.chat_id, j.thread_id) for j in jobs} == {
            ("alpha", "300", ""), ("beta", "200", ""), ("beta", "group", "topic"),
        }
        enqueue_web_delivery(db, row, ("alpha", "beta"))
        db.commit()
        assert db.query(ConnectorDelivery).filter_by(message_id=row.id).count() == 3


def test_telegram_explicit_invitation_takes_priority_before_student_message(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        db.commit()
        assert rpc(db, "telegram", "endpoint.bind", {
            "actor": "123", "chat_id": "-1001", "thread_id": "47",
        }) == {"bound": True}
        assert not db.query(Message).count()
        assert rpc(db, "telegram", "endpoint.bind", {
            "actor": "123", "chat_id": "-1001", "thread_id": "99",
        }) == {"bound": False, "reason": "topic_locked"}
        event = {"id": "wrong-first", "external_message_id": "50", "actor": "123",
                 "chat_id": "-1001", "thread_id": "99", "channel": "group",
                 "kind": "text", "text": "Other topic"}
        with pytest.raises(HTTPException) as exc:
            receive_message(db, "telegram", event, ("telegram",), gateway.media_path)
        assert exc.value.status_code == 403
        assert not db.query(Message).count()
        assert not db.query(ConnectorDelivery).count()
        row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                      text="First reply", metadata_json="{}", delivery_status="delivered")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("telegram",))
        db.commit()
        assert {(job.chat_id, job.thread_id) for job in db.query(ConnectorDelivery).all()} == {
            ("123", ""), ("-1001", "47"),
        }


def test_multipart_receipts_keep_all_known_copies_for_deletion(api):
    from app.modules.communication.outbox import enqueue_message_deletions
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        db.add(ExternalEndpoint(platform="telegram", user_id=chat.student_id,
                                chat_id="-1001", thread_id="7"))
        db.commit()
        row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                      text="Long text", metadata_json="{}", delivery_status="delivered")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("telegram",))
        db.commit()
        jobs = db.query(ConnectorDelivery).filter_by(message_id=row.id).all()
        group = next(job for job in jobs if job.thread_id)
        private = next(job for job in jobs if not job.thread_id)
        record_result(db, group, "failed", "11", external_ids=["11", "12"])
        record_result(db, private, "delivered", "21")
        ledger = json.loads(row.metadata_json)["messenger_deliveries"]["telegram"]
        assert ledger["status"] == "partial"
        assert {copy["external_message_id"] for copy in ledger["delivered"]} == {"11", "12", "21"}
        enqueue_message_deletions(db, row)
        assert {(job.chat_id, job.external_message_id) for job in db.query(ConnectorDeletion)} == {
            ("-1001", "11"), ("-1001", "12"), ("123", "21")}


def test_admin_can_reset_only_selected_student_topic(api):
    make_client, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        student = chat.student_id
        other = users["student-two"]
        sync_messenger_account(db, student, "telegram", "123", "123")
        sync_messenger_account(db, other, "telegram", "789", "789")
        db.add_all([
            ExternalEndpoint(platform="telegram", user_id=student, chat_id="-1001", thread_id="7"),
            ExternalEndpoint(platform="telegram", user_id=other, chat_id="-1002", thread_id="7"),
        ])
        db.commit()
        first = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher", text="reply")
        db.add(first)
        db.flush()
        enqueue_web_delivery(db, first, ("telegram",))
        db.commit()
        jobs = db.query(ConnectorDelivery).filter_by(message_id=first.id, platform="telegram").all()
        group_id = next(job.id for job in jobs if job.thread_id)
        private_id = next(job.id for job in jobs if not job.thread_id)
    path = f"/api/admin/users/{student}/messengers/telegram/reset-topic"
    student_client = make_client()
    assert student_client.post("/api/auth/login", json={"username": "student-one",
        "password": "student-password-1"}).status_code == 200  # pragma: allowlist secret
    assert student_client.post(path).status_code == 401  # shared permission policy
    client = make_client()
    assert client.post("/api/auth/login", json={"username": "test-admin",
        "password": "a-long-test-password-123"}).status_code == 200  # pragma: allowlist secret
    assert client.post(path).json() == {"ok": True}
    assert client.post(path).json() == {"ok": True}
    with sessions() as db:
        assert db.get(ExternalEndpoint, ("telegram", student)) is None
        assert db.get(ExternalEndpoint, ("telegram", other)).thread_id == "7"
        with pytest.raises(HTTPException) as exc:
            authorize(db, "telegram", {"id": group_id})
        assert exc.value.status_code == 403
        assert authorize(db, "telegram", {"id": private_id})["chat_id"] == "123"
        assert rpc(db, "telegram", "endpoint.bind", {
            "actor": "123", "chat_id": "-1001", "thread_id": "9",
        }) == {"bound": True}
        assert db.get(ExternalEndpoint, ("telegram", student)).thread_id == "9"


def test_core_ack_confirms_only_current_committed_forum_route(api, monkeypatch):
    _, users, sessions = api
    monkeypatch.setattr(gateway, "SessionLocal", sessions)
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        db.commit()
    core = gateway.BotsGateway()
    try:
        core.platforms = ("telegram",)
        event = {"id": "first", "external_message_id": "10", "actor": "123",
                 "channel": "group", "chat_id": "-1001", "thread_id": "7",
                 "pending_topic": True, "kind": "text", "text": "Hi"}
        contact = {**event, "id": "contact", "external_message_id": "9", "kind": "contact", "text": ""}
        assert core._consume_event("telegram", "inbound", contact) == {"route_confirmed": True}
        assert core._consume_event("telegram", "inbound", event) == {"route_confirmed": True}
        assert core._consume_event("telegram", "inbound", event) == {"route_confirmed": True}
        moved = {**event, "id": "moved", "external_message_id": "11", "chat_id": "-1002"}
        assert core._consume_event("telegram", "inbound", moved) == {"route_confirmed": True}
        assert core._consume_event("telegram", "inbound", event) == {"route_confirmed": False}
    finally:
        core._db_executor.shutdown()


def test_delivery_overview_preserves_unlinked_and_pending_routes(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        db.commit()
        assert rpc(db, "telegram", "endpoint.bind", {
            "actor": "123", "chat_id": "-1001", "thread_id": "47",
        }) == {"bound": True}
        row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                      text="Overview", metadata_json="{}", delivery_status="delivered")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("telegram", "max"))
        db.commit()
        ledger = json.loads(row.metadata_json)["messenger_deliveries"]
        assert ledger["max"]["status"] == "not_connected"
        assert ledger["max"]["errors"] == [{"user_id": chat.student_id, "endpoint_type": "private",
                                            "reason": "not_connected"}]
        assert ledger["telegram"]["status"] == "queued"
        assert {item["endpoint_type"] for item in ledger["telegram"]["pending"]} == {"private", "group"}
        jobs = db.query(ConnectorDelivery).filter_by(message_id=row.id).all()
        assert len(jobs) == 2
        group = next(job for job in jobs if job.thread_id)
        private = next(job for job in jobs if not job.thread_id)
        record_result(db, group, "delivered", "101")
        ledger = json.loads(row.metadata_json)["messenger_deliveries"]
        assert ledger["telegram"]["status"] == "queued"
        assert len(ledger["telegram"]["delivered"]) == 1
        assert [item["endpoint_type"] for item in ledger["telegram"]["pending"]] == ["private"]
        record_result(db, private, "failed")
        ledger = json.loads(row.metadata_json)["messenger_deliveries"]
        assert ledger["telegram"]["status"] == "partial"
        assert ledger["telegram"]["pending"] == []
        assert ledger["max"]["status"] == "not_connected"


@pytest.mark.parametrize("role", ["admin", "teacher", "student"])
@pytest.mark.parametrize("teacher_links,student_links", [
    ((), ()), (("telegram",), ("max",)), (("max",), ("telegram",)),
    (("telegram", "max"), ()), ((), ("telegram", "max")),
    (("telegram", "max"), ("telegram", "max")),
])
def test_actual_messenger_fanout_depends_only_on_recipient_links(api, role, teacher_links, student_links):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        links = {chat.teacher_id: teacher_links, chat.student_id: student_links}
        for user_id, platforms in links.items():
            for platform in platforms:
                actor = str(user_id + 1000)
                sync_messenger_account(db, user_id, platform, actor, actor)
        db.commit()
        sender_id = chat.student_id if role == "student" else chat.teacher_id
        row = Message(conversation_id=chat.id, sender_id=sender_id, sender_role=role,
                      text="Fanout test", metadata_json="{}", delivery_status="delivered")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("telegram", "max"))
        db.commit()
        targets = {chat.teacher_id, chat.student_id} if role == "admin" else (
            {chat.student_id} if role == "teacher" else {chat.teacher_id}
        )
        expected = {(platform, uid) for uid in targets for platform in links[uid]}
        jobs = db.query(ConnectorDelivery).filter_by(message_id=row.id).all()
        assert {(job.platform, job.recipient_id) for job in jobs} == expected
        assert len(jobs) == len(expected)
        for job in jobs:
            assert authorize(db, job.platform, {"id": job.id})["recipient"] == str(job.recipient_id + 1000)
            record_result(db, job, "delivered", "sent-" + job.id)
        ledger = json.loads(row.metadata_json)["messenger_deliveries"]
        assert {(platform, item["user_id"]) for platform, result in ledger.items()
                for item in result["delivered"]} == expected
        assert {(platform, item["user_id"]) for platform, result in ledger.items()
                for item in result["errors"] if item["reason"] == "not_connected"} == {
            (platform, uid) for uid in targets for platform in ("telegram", "max")
            if platform not in links[uid]
        }


def test_max_private_send_uses_user_id_even_with_old_dialog_address(api):
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "max", "123", "old-dialog-id")
        db.commit()
        rpc(db, "max", "endpoint.bind", {"actor": "123", "chat_id": "-456"})
        row = Message(conversation_id=chat.id, sender_id=chat.teacher_id, sender_role="teacher",
                      text="MAX test", metadata_json="{}", delivery_status="delivered")
        db.add(row)
        db.flush()
        enqueue_web_delivery(db, row, ("max",))
        db.commit()
        jobs = db.query(ConnectorDelivery).filter_by(message_id=row.id).all()
        assert {job.chat_id for job in jobs} == {"123", "-456"}
        private = next(job for job in jobs if job.chat_id == "123")
        group = next(job for job in jobs if job.chat_id == "-456")
        assert authorize(db, "max", {"id": group.id})["endpoint_type"] == "group"
        # A job created by a previous release may contain the legacy private address.
        private.chat_id = "old-dialog-id"
        db.commit()
        payload = authorize(db, "max", {"id": private.id})
        assert payload["endpoint_type"] == "private"
        assert payload["recipient"] == "123"

@pytest.mark.parametrize("platform,other", [("telegram", "max"), ("max", "telegram")])
@pytest.mark.parametrize("role", ["teacher", "student"])
def test_bot_code_corrects_manual_id_and_protects_bot_binding(api, monkeypatch, platform, other, role):
    from app.bots_gateway import operations
    from app.modules.communication.accounts import get_messenger_account, get_messenger_user

    monkeypatch.setattr(operations, "_bind_limit", operations.SlidingWindowLimiter())
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        user_id = chat.teacher_id if role == "teacher" else chat.student_id
        other_user_id = chat.student_id if role == "teacher" else chat.teacher_id
        sync_messenger_account(db, user_id, platform, "111", "old-chat", "old-name")
        sync_messenger_account(db, user_id, other, "444", "444")
        sync_messenger_account(db, other_user_id, platform, "222", "222")
        db.add(ExternalEndpoint(platform=platform, user_id=user_id, chat_id="-999", thread_id="47"))
        now = datetime.now(UTC)
        code = "ABCD2345"
        db.add(ConnectionCode(user_id=user_id, code_hash=hashlib.sha256(code.encode()).hexdigest(),
                              created_at=now, expires_at=now + timedelta(days=36500)))
        db.commit()

        def bind(actor, value=code):
            return rpc(db, platform, "account.bind", {"actor": actor, "chat_id": actor, "code": value})

        assert get_messenger_account(db, user_id, platform).binding_source == "manual"
        assert bind("222")["reason"] == "identity_already_linked"
        assert bind("333", "WRNG2345")["reason"] == "invalid"
        assert get_messenger_account(db, user_id, platform).external_user_id == "111"
        assert bind("333")["account"]["id"] == user_id
        account = get_messenger_account(db, user_id, platform)
        assert (account.external_user_id, account.external_chat_id, account.binding_source) == ("333", "333", "bot")
        assert account.username is None
        assert get_messenger_user(db, platform, "111") is None
        assert db.get(ExternalEndpoint, (platform, user_id)) is None
        assert get_messenger_account(db, user_id, other).external_user_id == "444"
        rejected = bind("333", "WRNG2345")
        assert rejected["reason"] == "already_linked"
        assert rejected["account"]["id"] == user_id

        # Re-saving the same ID through the admin path must not downgrade it.
        sync_messenger_account(db, user_id, platform, "000333")
        db.commit()
        assert get_messenger_account(db, user_id, platform).binding_source == "bot"
        assert bind("555")["reason"] == "account_already_linked"
        assert get_messenger_account(db, user_id, platform).external_user_id == "333"


@pytest.mark.parametrize("platform", ["telegram", "max"])
def test_legacy_binding_can_be_verified_but_not_silently_replaced(api, platform):
    from app.modules.communication.accounts import get_messenger_account

    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, platform, "111", binding_source="legacy")
        now = datetime.now(UTC)
        code = "ABCD2345"
        db.add(ConnectionCode(user_id=chat.student_id, code_hash=hashlib.sha256(code.encode()).hexdigest(),
                              created_at=now, expires_at=now + timedelta(days=36500)))
        db.commit()
        result = rpc(db, platform, "account.bind", {"actor": "222", "chat_id": "222", "code": code})
        assert result["reason"] == "account_already_linked"
        result = rpc(db, platform, "account.bind", {"actor": "111", "chat_id": "111", "code": code})
        assert result["account"]["id"] == chat.student_id
        assert get_messenger_account(db, chat.student_id, platform).binding_source == "bot"


def test_student_telegram_attachment_reference_is_private_and_routes_to_teacher(api):
    from app.modules.messaging.service import panel_message_dict
    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        sync_messenger_account(db, chat.teacher_id, "telegram", "456", "456")
        sync_messenger_account(db, chat.teacher_id, "max", "789", "789")
        db.commit()
        reference = {"bot_id": "999", "file_id": "source_file", "kind": "photo"}
        receive_message(db, "telegram", {"id": "photo-evt", "actor": "123", "chat_id": "123",
            "channel": "private", "kind": "photo", "text": "", "media_unavailable": True,
            "telegram_file": reference}, ("telegram", "max"), gateway.media_path)
        row = db.query(Message).one()
        assert row.content_type == "photo"
        assert "telegram_file" not in panel_message_dict(row)["metadata"]
        assert "telegram_file" not in panel_message_dict(row, expose_internal_metadata=False)["metadata"]
        jobs = {job.platform: job for job in db.query(ConnectorDelivery)}
        assert jobs["telegram"].recipient_id == chat.teacher_id
        assert authorize(db, "telegram", {"id": jobs["telegram"].id})["telegram_file"] == reference
        assert "telegram_file" not in authorize(db, "max", {"id": jobs["max"].id})


def test_linked_student_send_lookup_does_not_depend_on_history_preview(api, monkeypatch):
    from app.bots_gateway import operations

    _, users, sessions = api
    with sessions() as db:
        chat = prepare(db, users)
        sync_messenger_account(db, chat.student_id, "telegram", "123", "123")
        db.commit()
        chat_id = chat.id

        def broken_history(*args):
            raise AssertionError("sending must not format history")
        monkeypatch.setattr(operations, "summaries", broken_history)
        view = rpc(db, "telegram", "account.resolve", {
            "actor": "123", "group": False, "for_message": True,
        })
        assert view["account"]["role"] == "student"
        assert view["conversations"] == [{"id": chat_id}]
        receive_message(db, "telegram", {
            "id": "student-reply", "actor": "123", "chat_id": "123",
            "channel": "private", "kind": "text", "text": "Saturday",
        }, ("alpha", "telegram"), gateway.media_path)
        assert db.query(Message).one().text == "Saturday"
        assert db.query(ConnectorDelivery).one().recipient_id == chat.teacher_id



@pytest.mark.parametrize("platform", ["telegram", "max"])
def test_unlinked_notice_reservation_is_shared_by_independent_sessions(api, platform):
    _, users, sessions = api
    actor = "0042"
    args = {"actor": actor}
    with sessions() as db:
        chat = prepare(db, users)
        student_id = chat.student_id
        assert rpc(db, platform, "account.unlinked_notice", args) == {"send_notice": True}
    with sessions() as db:
        # Same actor in a different process and with canonical ID.
        assert rpc(db, platform, "account.unlinked_notice", {"actor": "42"}) == {"send_notice": False}
        assert rpc(db, platform, "account.unlinked_notice", {**args, "explicit": True}) == {"send_notice": False}
        from app.modules.communication.accounts import unlinked_notice_key
        receipt = db.get(BotEventReceipt, unlinked_notice_key(platform, actor))
        receipt.created_at = datetime.now(UTC) - timedelta(minutes=2)
        db.commit()
    with sessions() as db:
        assert rpc(db, platform, "account.unlinked_notice", {**args, "explicit": True}) == {"send_notice": True}
        sync_messenger_account(db, student_id, platform, "42")
        db.commit()
    with sessions() as db:
        assert rpc(db, platform, "account.unlinked_notice", args) == {"send_notice": False}
        sync_messenger_account(db, student_id, platform, None)
        db.commit()
    with sessions() as db:
        assert rpc(db, platform, "account.unlinked_notice", args) == {"send_notice": True}



@pytest.mark.parametrize("platform", ["telegram", "max"])
def test_invalid_code_feedback_is_reserved_only_while_unlinked(api, platform):
    _, users, sessions = api
    args = {"actor": "42", "event_id": "input-1"}
    with sessions() as db:
        chat = prepare(db, users)
        student_id = chat.student_id
        assert rpc(db, platform, "account.invalid_code_notice", args) == {"send_notice": True}
    with sessions() as db:
        assert rpc(db, platform, "account.invalid_code_notice", args) == {"send_notice": False}
        sync_messenger_account(db, student_id, platform, "42")
        db.commit()
    with sessions() as db:
        assert rpc(db, platform, "account.invalid_code_notice", {**args, "event_id": "input-2"}) == {
            "send_notice": False}
        assert rpc(db, platform, "account.unlinked_notice", {"actor": "42", "explicit": True}) == {
            "send_notice": False}
