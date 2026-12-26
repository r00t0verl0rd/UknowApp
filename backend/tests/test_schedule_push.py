"""Role defaults, account isolation, event delivery and reminder invalidation."""
import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from app.core import runtime_database
from app.models import Assignment, LessonSlot, PushJob
from app.modules.notifications import service, vapid
from app.modules.notifications.schedule import enqueue_due_reminders
from app.modules.system import routes
from sqlalchemy import select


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
    accounts, users, _ = clients(api, monkeypatch)
    for role, defaults in {
        "student": {"chat": True, "reminder": True, "change": True, "balance": True},
        "teacher": {"chat": True, "reminder": False, "booking": False, "change": True},
        "admin": {"chat": True, "booking": False, "change": False},
    }.items():
        prefs = accounts[role].get("/api/push/preferences").json()["categories"]
        assert {k: v["enabled"] for k, v in prefs.items()} == defaults
    assert category(accounts["student"], "reminder", enabled=False, minutes=10)["minutes"] == 10
    assert accounts["other"].get("/api/push/preferences").json()["categories"]["reminder"] == {
        "enabled": True, "minutes": 30}
    assert accounts["admin"].put("/api/push/preferences/balance", json={"enabled": True}).status_code == 403
    assert accounts["teacher"].put("/api/push/preferences/reminder",
        json={"enabled": True, "minutes": 12}).status_code == 422
    assert category(accounts["admin"], "booking", enabled=True,
                    participant_ids=[users["teacher-one"]])["participant_ids"] == [users["teacher-one"]]


def test_notifications_for_schedule_operations_and_filters(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
    admin, teacher, student = (accounts[role] for role in ("admin", "teacher", "student"))
    student_id = users["student-one"]
    category(teacher, "booking", enabled=True)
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
    assert booking[0][1]["body"] == "Записался ученик: Student One"
    changes = [(role, payload) for role, _, payload in result if payload["category"] == "change"]
    assert sorted(role for role, _ in changes) == ["admin", "admin", "student", "student", "teacher", "teacher"]
    assert all(f"participant={student_id}" in payload["url"] for role, payload in changes if role == "admin")
    assert all("lessonAt=" in payload["url"] for _, payload in changes)
    assert not any(payload["category"] == "chat" for _, _, payload in result)


def test_reminders_are_deduplicated_and_cancelled_when_slot_changes(api, monkeypatch):
    accounts, users, sessions = clients(api, monkeypatch)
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
    assert accounts["student"].post("/api/push/preferences/access", json=access).status_code == 200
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
