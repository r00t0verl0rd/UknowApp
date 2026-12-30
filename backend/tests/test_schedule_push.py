"""Role defaults, account isolation, event delivery and reminder invalidation."""
import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from app.core import runtime_database
from app.models import Admin, Assignment, LessonSlot, PushJob, User
from app.modules.notifications import service, vapid
from app.modules.notifications.schedule import enqueue_due_reminders, lesson_push
from app.modules.system import routes
from sqlalchemy import inspect, select, text

import pytest
from test_sqlite_to_postgres import target  # noqa: F401

pytestmark = pytest.mark.parametrize("api", ["sqlite", "postgresql"], indirect=True)


def login(make_client, username, password):
    client = make_client()
    assert client.post("/api/auth/login", json={"username": username, "password": password}).status_code == 200
    return client


def clients(api, monkeypatch):
    make_client, users, sessions = api
    monkeypatch.setattr(routes, "is_safe_push_endpoint", lambda _: True)
    monkeypatch.setattr(vapid, "VAPID_PRIVATE_KEY", "fake-private-key")
    result = {}
    for number, (role, username, password) in enumerate((
        ("admin", "test-admin", "a-long-test-password-123"),  # pragma: allowlist secret
        ("teacher", "teacher-one", "teacher-password-1"),
        ("student", "student-one", "student-password-1"),
        ("other", "student-two", "student-password-2"),
    )):
        client = login(make_client, username, password)
        assert client.post("/api/push/subscribe", json={"endpoint": f"https://web.push.apple.com/{number}",
            "keys": {"p256dh": "k"*30, "auth": "a"*16}}).status_code == 200
        result[role] = client
    with sessions() as db:
        db.add(Assignment(teacher_id=users["teacher-one"], student_id=users["student-one"]))
        db.commit()
    return result, users, sessions


def category(client, key, **values):
    response = client.put("/api/push/preferences/" + key, json=values)
    assert response.status_code == 200, response.text
    return response.json()


def jobs():
    with runtime_database.RuntimeSessionLocal() as db:
        return [(job.recipient_role, job.recipient_user_id, json.loads(job.payload))
                for job in db.scalars(select(PushJob).where(PushJob.payload.is_not(None)))]


def test_defaults_and_preferences_are_account_scoped(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    for role, defaults in {
        "student": {"chat": True, "booking": True, "reminder": True, "change": True, "balance": True},
        "teacher": {"chat": True, "reminder": False, "booking": True, "change": True},
        "admin": {"chat": True, "booking": False, "change": False},
    }.items():
        prefs = accounts[role].get("/api/push/preferences").json()["categories"]
        assert {k: v["enabled"] for k, v in prefs.items()} == defaults
    assert category(accounts["student"], "reminder", enabled=False, minutes=10)["minutes"] == 10
    assert accounts["other"].get("/api/push/preferences").json()["categories"]["reminder"] == {
        "enabled": True, "minutes": 60}
    assert category(accounts["student"], "reminder", enabled=True)["minutes"] == 60
    assert category(accounts["student"], "reminder", enabled=True, minutes=30)["minutes"] == 30
    assert accounts["student"].get("/api/push/preferences").json()["categories"]["reminder"]["minutes"] == 30
    assert accounts["admin"].put("/api/push/preferences/balance", json={"enabled": True}).status_code == 403
    assert accounts["teacher"].put("/api/push/preferences/reminder",
        json={"enabled": True, "minutes": 12}).status_code == 422
    for role in ("student", "teacher"):
        assert category(accounts[role], "booking", enabled=False) == {"enabled": False}
        assert accounts[role].get("/api/push/preferences").json()["categories"]["booking"] == {"enabled": False}
    assert accounts["other"].get("/api/push/preferences").json()["categories"]["booking"] == {"enabled": True}
    with sessions() as db:
        service.schedule_push(db, [users["student-one"], users["teacher-one"], users["student-two"]],
                              "UknowSchool", "Новая запись", "/schedule", category="booking")
    assert [(role, uid) for role, uid, _ in jobs()] == [("student", users["student-two"])]
    assert category(accounts["admin"], "booking", enabled=True,
                    participant_ids=[users["teacher-one"]])["participant_ids"] == [users["teacher-one"]]


def test_notifications_for_schedule_operations_and_filters(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    admin, teacher, student = (accounts[role] for role in ("admin", "teacher", "student"))
    student_id = users["student-one"]
    category(admin, "booking", enabled=True, participant_ids=[users["student-two"]])
    category(admin, "change", enabled=True, participant_ids=[student_id])
    category(student, "chat", enabled=False)
    grant = {"id": str(uuid4()), "quantity": 5}
    for _ in range(2):
        assert admin.post(f"/api/schedule/students/{student_id}/grants", json=grant).status_code == 200
    start = (datetime.now(UTC) + timedelta(days=2)).replace(hour=12, minute=0, second=0, microsecond=0)
    slot_id = str(uuid4())
    assert teacher.post("/api/schedule/slots", json={"id": slot_id, "starts_at": start.isoformat()}).status_code == 200
    assert student.patch(f"/api/schedule/slots/{slot_id}", json={"action": "book", "revision": 1}).status_code == 200
    moved = start + timedelta(days=1)
    assert teacher.patch(f"/api/schedule/slots/{slot_id}", json={
        "action": "move", "revision": 2, "starts_at": moved.isoformat()}).status_code == 200
    assert student.patch(f"/api/schedule/slots/{slot_id}", json={"action": "cancel", "revision": 3}).status_code == 200
    assert admin.post(f"/api/schedule/students/{student_id}/corrections", json={
        "id": str(uuid4()), "quantity": -2, "expected_purchased": 5}).status_code == 200
    with sessions() as db:
        service.schedule_push(db, [student_id], "Сообщение", "от Teacher")
    result = jobs()
    assert [(role, payload["body"]) for role, _, payload in result if payload["category"] == "balance"] == [
        ("student", "Начислено 5 уроков"), ("student", "Списано 2 урока")]
    booking = [(role, payload) for role, _, payload in result if payload["category"] == "booking"]
    assert len(booking) == 1 and booking[0][0] == "teacher"
    assert booking[0][1]["body"] == "Ученик записался на урок: Student One"
    changes = [(role, payload) for role, _, payload in result if payload["category"] == "change"]
    assert sorted(role for role, _ in changes) == ["admin", "admin", "student", "teacher"]
    assert {(role, payload["body"]) for role, payload in changes} == {
        ("admin", "Перенос преподавателем: Teacher One → Student One"),
        ("admin", "Отмена учеником: Student One → Teacher One"),
        ("student", "Время начала урока изменилось"), ("teacher", "По инициативе ученика: Student One")}
    assert [payload["body"] for role, payload in changes if role == "student"] == [
        "Время начала урока изменилось"]
    assert all(payload["lesson_start"] == int(moved.timestamp()) for _, payload in changes)
    assert booking[0][1]["lesson_start"] == int(start.timestamp())
    assert student.patch(f"/api/schedule/slots/{slot_id}", json={"action": "book", "revision": 4}).status_code == 200
    before_cancel = sum(payload["category"] == "change" and role == "admin" for role, _, payload in jobs())
    assert admin.patch(f"/api/schedule/slots/{slot_id}", json={"action": "cancel_and_close", "revision": 5}).status_code == 200
    after_cancel = [(role, payload) for role, _, payload in jobs() if payload["category"] == "change"]
    assert sum(role == "admin" for role, _ in after_cancel) == before_cancel
    assert sorted(role for role, _ in after_cancel) == ["admin", "admin", "student", "student", "teacher", "teacher"]
    assert all(f"participant={student_id}" in payload["url"] for role, payload in changes if role == "admin")
    assert all("lessonAt=" in payload["url"] for _, payload in changes)
    assert not any(payload["category"] == "chat" for _, _, payload in result)


def test_reminders_are_deduplicated_and_cancelled_when_slot_changes(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    category(accounts["student"], "reminder", enabled=True, minutes=30)
    now = datetime.now(UTC)
    start = int(now.timestamp()) + 30 * 60
    slot_id = str(uuid4())
    with sessions() as db:
        db.add(LessonSlot(id=slot_id, teacher_id=users["teacher-one"], student_id=users["student-one"],
                          starts_at=start, ends_at=start + 3000, status="booked"))
        db.commit()
    enqueue_due_reminders(now)
    enqueue_due_reminders(now + timedelta(seconds=20))
    assert [(role, payload["body"]) for role, _, payload in jobs()] == [("student", "Урок через 30 минут")]
    category(accounts["teacher"], "reminder", enabled=True, minutes=30)
    enqueue_due_reminders(now + timedelta(seconds=20))
    assert len(jobs()) == 2
    claimed = service._claim(now + timedelta(seconds=30))
    assert len(claimed) == 2
    assert all(service._target(job) for job in claimed)
    # The receipt capability is scoped to the recipient account.
    student_job = next(job for job in claimed if job.recipient_role == "student")
    access = {**json.loads(student_job.payload), "token": student_job.token}
    assert access["lesson_start"] == start
    assert accounts["student"].patch("/api/view-preferences", json={
        "values": {"value:settings.timezone": "Asia/Novosibirsk"}}).status_code == 200
    assert accounts["student"].post("/api/push/preferences/access", json=access).json() == {
        "ok": True, "timezone": "Asia/Novosibirsk"}
    assert accounts["other"].post("/api/push/preferences/access", json=access).status_code == 403
    with sessions() as db:
        slot = db.get(LessonSlot, slot_id)
        slot.starts_at += 3600
        slot.ends_at += 3600
        slot.revision += 1
        db.commit()
    assert all(service._target(job) is None for job in claimed)
    assert accounts["student"].post("/api/push/preferences/access", json=access).status_code == 403
    enqueue_due_reminders(now + timedelta(hours=1))
    assert len(jobs()) == 4


def test_archived_and_deleted_admin_filters_remain_explicit(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    admin = accounts["admin"]
    archived, removed = users["student-two"], users["teacher-two"]
    category(admin, "booking", enabled=True, participant_ids=[archived, removed])
    with sessions() as db:
        db.get(User, archived).archived_at = datetime.now(UTC)
        db.delete(db.get(User, removed))
        db.commit()
    assert admin.get("/api/push/preferences").json()["categories"]["booking"]["participant_ids"] == []
    assert category(admin, "booking", enabled=False, participant_ids=[archived, removed]) == {
        "enabled": False, "participant_ids": []}
    assert category(admin, "booking", enabled=True, participant_ids=[archived, removed]) == {
        "enabled": True, "participant_ids": []}
    with sessions() as db:
        service.schedule_push(db, [], "UknowSchool", "Новая запись", "/schedule",
                              include_admin=True, category="booking", participants=(users["student-one"],))
    assert jobs() == []
    assert category(admin, "booking", enabled=True, participant_ids=None)["participant_ids"] is None
    with sessions() as db:
        service.schedule_push(db, [], "UknowSchool", "Новая запись", "/schedule",
                              include_admin=True, category="booking", participants=(users["student-one"],))
    assert len(jobs()) == 1


def test_reminder_index_migration(api):
    from app.migrations import create_lesson_slot_status_start_index

    _, _, sessions = api
    with sessions() as db:
        connection = db.connection()
        connection.execute(text("DROP INDEX ix_lesson_slots_status_start"))
        create_lesson_slot_status_start_index(connection)
        create_lesson_slot_status_start_index(connection)
        indexes = {index["name"]: index["column_names"] for index in inspect(connection).get_indexes("lesson_slots")}
        assert indexes["ix_lesson_slots_status_start"] == ["status", "starts_at"]
        if connection.dialect.name == "sqlite":
            plan = connection.execute(text("EXPLAIN QUERY PLAN SELECT * FROM lesson_slots "
                "WHERE status = 'booked' AND starts_at > 100 AND starts_at <= 200")).all()
            assert any("SEARCH" in row[3] and "ix_lesson_slots_status_start" in row[3] for row in plan)


def test_admin_lesson_recipients(api, monkeypatch):
    accounts, users, _ = clients(api, monkeypatch)
    admin, teacher, student = (accounts[role] for role in ("admin", "teacher", "student"))
    url = "/api/push/preferences"
    settings = "/api/schedule/settings"
    assert "recipients" not in admin.get(url).json()
    assert admin.get(settings).json()["lesson_recipients"] == "both"
    for client in (student, teacher):
        assert client.put(settings, json={"lesson_recipients": "both"}).status_code in (401, 403)
    assert admin.put(settings, json={"lesson_recipients": "none"}).status_code == 422
    with api[2]() as db:
        db.add(Admin(config_key="test-two", name="Другой администратор",
                     username="test-admin-two", login_key="test-admin-two",
                     password_hash=db.scalar(select(Admin.password_hash))))
        db.commit()
    other_admin = login(api[0], "test-admin-two", "a-long-test-password-123")  # pragma: allowlist secret
    student_id = users["student-one"]
    category(student, "balance", enabled=False)
    category(teacher, "booking", enabled=False)
    assert admin.post(f"/api/schedule/students/{student_id}/grants", json={
        "id": str(uuid4()), "quantity": 2}).status_code == 200
    start = (datetime.now(UTC) + timedelta(days=3)).replace(hour=12, minute=0, second=0, microsecond=0)
    slot_id = str(uuid4())
    assert admin.post("/api/schedule/slots", json={"id": slot_id, "teacher_id": users["teacher-one"],
        "starts_at": start.isoformat()}).status_code == 200
    slot = f"/api/schedule/slots/{slot_id}"
    assert admin.patch(slot, json={"action": "book", "revision": 1, "student_id": student_id}).status_code == 200
    # The explicit teacher opt-out wins; the student receives the default-enabled category.
    assert [(role, data["body"]) for role, _, data in jobs()] == [
        ("student", "Администратор записал вас на урок. Преподаватель: Teacher One")]
    for revision, recipient in enumerate(("student", "teacher"), 2):
        assert other_admin.put(settings, json={"lesson_recipients": recipient}).status_code == 200
        assert admin.get(settings).json()["lesson_recipients"] == recipient
        moved = start + timedelta(days=revision)
        assert admin.patch(slot, json={"action": "move", "revision": revision,
            "starts_at": moved.isoformat()}).status_code == 200
        assert [(role, data["body"]) for role, _, data in jobs()
                if data["lesson_start"] == int(moved.timestamp())] == [
            (recipient, "Администратор перенёс урок." if recipient == "student"
             else "Администратор перенёс урок. Ученик: Student One")]
    assert admin.put(settings, json={"lesson_recipients": "both"}).status_code == 200
    assert other_admin.get(settings).json()["lesson_recipients"] == "both"
    category(student, "change", enabled=False)
    assert admin.patch(slot, json={"action": "cancel_and_close", "revision": 4}).status_code == 200
    assert len(jobs()) == 4
    assert ("teacher", "Администратор отменил урок. Ученик: Student One") in [
        (role, data["body"]) for role, _, data in jobs()]
    category(teacher, "booking", enabled=True)
    next_id = str(uuid4())
    next_start = start + timedelta(days=5)
    assert teacher.post("/api/schedule/slots", json={"id": next_id, "starts_at": next_start.isoformat()}).status_code == 200
    assert admin.patch(f"/api/schedule/slots/{next_id}", json={
        "action": "book", "revision": 1, "student_id": student_id}).status_code == 200
    assert sorted((role, data["body"]) for role, _, data in jobs()
                  if data["lesson_start"] == int(next_start.timestamp())) == [
        ("student", "Администратор записал вас на урок. Преподаватель: Teacher One"),
        ("teacher", "Администратор записал к вам ученика: Student One")]

    teacher_slot = str(uuid4())
    teacher_start = start + timedelta(days=6)
    assert teacher.post("/api/schedule/slots", json={
        "id": teacher_slot, "starts_at": teacher_start.isoformat()}).status_code == 200
    assert teacher.patch(f"/api/schedule/slots/{teacher_slot}", json={
        "action": "book", "revision": 1, "student_id": student_id}).status_code == 200
    assert [(role, data["body"]) for role, _, data in jobs()
            if data["lesson_start"] == int(teacher_start.timestamp())] == [
        ("student", "Вас записали на урок. Преподаватель: Teacher One")]


@pytest.mark.parametrize("role, event_category, action, expected", [
    ("student", "booking", "book", "Самозапись: Student One → Teacher One"),
    ("teacher", "booking", "book", "Запись преподавателем: Teacher One → Student One"),
    ("admin", "booking", "book", "Запись администратором: Student One → Teacher One"),
    ("teacher", "change", "move", "Перенос преподавателем: Teacher One → Student One"),
    ("admin", "change", "move", "Перенос администратором: Student One → Teacher One"),
    ("student", "change", "cancel", "Отмена учеником: Student One → Teacher One"),
    ("teacher", "change", "cancel", "Отмена преподавателем: Teacher One → Student One"),
    ("admin", "change", "cancel", "Отмена администратором: Student One → Teacher One"),
])
def test_admin_push_identifies_lesson_initiator(api, monkeypatch, role, event_category, action, expected):
    accounts, users, sessions = clients(api, monkeypatch)
    category(accounts["admin"], event_category, enabled=True)
    with sessions() as db:
        if role == "admin":
            existing = db.scalar(select(Admin))
            actor = Admin(config_key="test-two", name="Другой администратор",
                          username="test-admin-two", login_key="test-admin-two",
                          password_hash=existing.password_hash)
            db.add(actor)
            db.commit()
            actor_id = actor.id
        else:
            actor_id = users[f"{role}-one"]
        lesson_push(db, event_category, action, users["teacher-one"], users["student-one"],
                    int(datetime.now(UTC).timestamp()), (role, actor_id))
    assert [payload["body"] for recipient, _, payload in jobs() if recipient == "admin"] == [expected]


@pytest.mark.parametrize("role,action,title,body", [
    ("teacher", "move", "Урок перенесён", "Время начала урока изменилось"),
    ("admin", "move", "Урок перенесён", "Администратор перенёс урок."),
    ("teacher", "cancel", "Урок отменён", "Преподаватель отменил урок."),
    ("admin", "cancel", "Урок отменён", "Администратор отменил урок."),
    ("admin", "cancel_and_close", "Урок отменён", "Администратор отменил урок."),
])
def test_student_lesson_change_push(api, monkeypatch, role, action, title, body):
    _, users, sessions = clients(api, monkeypatch)
    student_id = users["student-one"]
    teacher_id = users["teacher-one"]
    with sessions() as db:
        actor_id = db.scalar(select(Admin.id)) if role == "admin" else teacher_id
        lesson_push(db, "change", action, teacher_id, student_id,
                    int(datetime.now(UTC).timestamp()), (role, actor_id))
    assert [(uid, payload["title"], payload["body"]) for recipient, uid, payload in jobs()
            if recipient == "student"] == [(student_id, title, body)]


def test_extended_reminder_intervals(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    student = accounts["student"]
    for minutes in (5, 10, 15, 20, 30, 45, 60, 120, 180, 240, 300, 360, 720, 1440):
        assert category(student, "reminder", enabled=True, minutes=minutes)["minutes"] == minutes
        assert student.get("/api/push/preferences").json()["categories"]["reminder"]["minutes"] == minutes
    assert student.put("/api/push/preferences/reminder",
        json={"enabled": True, "minutes": 90}).status_code == 422
    now = datetime.now(UTC)
    start = int(now.timestamp()) + 1440 * 60
    slot_id = str(uuid4())
    with sessions() as db:
        db.add(LessonSlot(id=slot_id, teacher_id=users["teacher-one"], student_id=users["student-one"],
                          starts_at=start, ends_at=start + 3000, status="booked"))
        db.commit()
    enqueue_due_reminders(now)
    assert [(role, payload["body"]) for role, _, payload in jobs()] == [("student", "Урок через 24 часа")]

def test_global_participant_recipient_filter(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    admin = accounts["admin"]
    teacher_id, student_id = users["teacher-one"], users["student-one"]
    url = "/api/schedule/settings"
    assert admin.get(url).json()["lesson_recipient_ids"] is None
    assert accounts["teacher"].put(url, json={"lesson_recipient_ids": []}).status_code in (401, 403)
    assert admin.put(url, json={"lesson_recipient_ids": [True]}).status_code == 422
    assert admin.put(url, json={"lesson_recipient_ids": [student_id, student_id, 999999]}).json()["lesson_recipient_ids"] == [student_id]
    category(accounts["teacher"], "booking", enabled=True)
    with sessions() as db:
        for index, (role, ids, expected) in enumerate((
            ("both", [student_id], {"student"}),
            ("both", [teacher_id], {"teacher"}),
            ("teacher", [student_id], set()),
            ("both", [], set()),
            ("both", None, {"teacher", "student"}),
        )):
            assert admin.put(url, json={"lesson_recipients": role, "lesson_recipient_ids": ids}).status_code == 200
            start = int(datetime.now(UTC).timestamp()) + index * 3600
            db.expire_all()
            lesson_push(db, "booking", "book", teacher_id, student_id, start, ("admin", db.scalar(select(Admin.id))))
            assert {role for role, _, payload in jobs() if payload["lesson_start"] == start} == expected
    # Hard deletion must not transfer a selected recipient to a future reused ID.
    other_id = users["student-two"]
    assert admin.put(url, json={"lesson_recipient_ids": [other_id]}).status_code == 200
    assert admin.delete(f"/api/admin/users/{other_id}?permanent=true").status_code == 200
    assert admin.get(url).json()["lesson_recipient_ids"] == []


def test_other_admin_push_independent_of_global_recipients(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    admin = accounts["admin"]
    with sessions() as db:
        admin_id = db.scalar(select(Admin.id))
        other = Admin(config_key="test-two", name="Другой администратор",
                      username="test-admin-two", login_key="test-admin-two",
                      password_hash=db.scalar(select(Admin.password_hash)))
        db.add(other)
        db.commit()
        other_id = other.id
    other = login(api[0], "test-admin-two", "a-long-test-password-123")  # pragma: allowlist secret
    assert other.post("/api/push/subscribe", json={"endpoint": "https://web.push.apple.com/other-admin",
        "keys": {"p256dh": "k"*30, "auth": "a"*16}}).status_code == 200
    assert admin.put("/api/schedule/settings", json={"lesson_recipient_ids": []}).status_code == 200
    teacher_id, student_id = users["teacher-one"], users["student-one"]
    for key in ("booking", "change"):
        category(admin, key, enabled=True)
        category(other, key, enabled=True, participant_ids=[teacher_id])
    start = int(datetime.now(UTC).timestamp())
    with sessions() as db:
        for index, (key, action, actor_id, expected_id) in enumerate((
            ("booking", "book", admin_id, other_id),
            ("change", "move", admin_id, other_id),
            ("change", "cancel", other_id, admin_id),
        )):
            at = start + index * 3600
            db.expire_all()
            lesson_push(db, key, action, teacher_id, student_id, at, ("admin", actor_id))
            assert [(role, uid) for role, uid, payload in jobs() if payload["lesson_start"] == at] == [
                ("admin", expected_id)]
        category(other, "change", enabled=True, participant_ids=[users["student-two"]])
        db.expire_all()
        lesson_push(db, "change", "cancel", teacher_id, student_id, start + 10800, ("admin", admin_id))
        assert not [payload for _, _, payload in jobs() if payload["lesson_start"] == start + 10800]
