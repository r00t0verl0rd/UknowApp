"""Integration coverage for lesson balances, authorization and concurrent booking."""

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier
from uuid import uuid4

import pytest
from app.event_hub import current_event_id, replay_ram_updates
from app.migrations import upgrade_schema
from app.models import (
    Admin,
    Assignment,
    Conversation,
    LessonGrant,
    LessonSlot,
    Message,
    PersonalConversation,
    PersonalMessage,
    User,
)
from app.modules import schedule
from app.modules.administration import routes
from app.modules.auth.service import require_panel_user
from app.modules.dependencies import get_db
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.orm import Session
from test_sqlite_to_postgres import target  # noqa: F401


@pytest.fixture(params=["sqlite", "postgresql"])
def school(request, tmp_path):
    url = ("sqlite:///" + str(tmp_path / "school.db")
           if request.param == "sqlite" else request.getfixturevalue("target"))
    engine = create_engine(url)
    with engine.begin() as connection:
        if engine.dialect.name == "sqlite":
            connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        upgrade_schema(connection)
    with Session(engine) as db:
        db.add_all([
            User(id=11, role="teacher", full_name="Teacher"),
            User(id=12, role="student", full_name="Student A"),
            User(id=13, role="student", full_name="Student B"),
            User(id=14, role="teacher", full_name="Other teacher"),
            Admin(id=1, config_key="1", name="Admin", username="administrator",
                  login_key="administrator", password_hash=uuid4().hex, is_active=True),
        ])
        db.flush()
        db.add_all([Assignment(teacher_id=11, student_id=12), Assignment(teacher_id=11, student_id=13)])
        db.commit()

    def db_dependency():
        with Session(engine) as db:
            yield db

    def principal(http: Request):
        actor = int(http.headers["x-actor"])
        return {"role": "admin" if actor == 1 else "teacher" if actor in (11, 14) else "student",
                "user_id": actor if actor != 1 else None, "admin_id": 1 if actor == 1 else None}

    app = FastAPI()
    app.state.engine = engine
    app.include_router(schedule.router)
    app.include_router(routes.router)
    app.dependency_overrides = {get_db: db_dependency, require_panel_user: principal}
    try:
        yield app
    finally:
        engine.dispose()


def send(app, verb, actor, path="", payload=None):
    with TestClient(app) as client:
        return client.request(verb, "/api/schedule" + path, headers={"x-actor": str(actor)}, json=payload)


def open_lesson(app, starts_at, teacher=11):
    slot_id = str(uuid4())
    data = {"id": slot_id, "starts_at": starts_at.isoformat()}
    assert send(app, "POST", teacher, "/slots", data).status_code == 200
    assert send(app, "POST", teacher, "/slots", data).status_code == 200
    return slot_id


@pytest.fixture
def lesson_time():
    return (datetime.now(UTC) + timedelta(days=1)).replace(hour=12, minute=0, second=0, microsecond=0)


def test_schedule_event_is_scoped_and_only_sent_after_success(school, lesson_time):
    cursor = current_event_id()
    open_lesson(school, lesson_time)
    event_id = current_event_id()
    assert event_id == cursor + 1
    for role, participant in [("admin", None), ("teacher", 11), ("student", 12), ("student", 13)]:
        [(_, payload)] = replay_ram_updates({"role": role, "user_id": participant}, cursor)
        assert json.loads(payload) == {"schedule_changed": True, "event_id": event_id}
    assert not replay_ram_updates({"role": "teacher", "user_id": 14}, cursor)
    denied = {"id": str(uuid4()), "starts_at": lesson_time.isoformat()}
    assert send(school, "POST", 11, "/slots", denied).status_code == 409
    assert current_event_id() == event_id


def test_lesson_flow(school, lesson_time, monkeypatch):
    slot = open_lesson(school, lesson_time)
    other_slot = open_lesson(school, lesson_time, teacher=14)
    action = lambda actor, operation, revision: send(
        school, "PATCH", actor, "/slots/" + slot, {"action": operation, "revision": revision})
    grant = {"id": str(uuid4()), "quantity": 2}
    assert send(school, "POST", 11, "/students/12/grants", grant).status_code in (401, 403)
    assert action(1, "cancel", 1).status_code == 403
    assert action(14, "close", 1).status_code == 404
    assert send(school, "GET", 13, "?participant_id=12").status_code == 403
    assert [row["id"] for row in send(school, "GET", 12).json()["slots"]] == [slot]
    assert send(school, "PATCH", 12, "/slots/" + other_slot, {"action": "book", "revision": 1}).status_code == 404
    assert action(12, "book", 1).status_code == 409
    for _ in range(2):
        assert send(school, "POST", 1, "/students/12/grants", grant).status_code == 200
    overlap = {"id": str(uuid4()), "starts_at": (lesson_time + timedelta(minutes=5)).isoformat()}
    assert send(school, "POST", 11, "/slots", overlap).status_code == 409
    assert send(school, "GET", 11).json()["counters"]["queue"] == 2
    assert action(12, "book", 1).status_code == 200
    assert action(11, "close", 2).status_code == 409
    assert send(school, "GET", 13).json()["slots"] == []
    admin_view = send(school, "GET", 1, "?participant_id=11").json()
    assert admin_view["slots"][0]["student_name"] == "Student A"
    assert "queue" not in admin_view
    assert admin_view["counters"]["queue"] == 1
    assert admin_view["counters"]["past"] == 0
    assert send(school, "GET", 12).json()["counters"] == {
        "purchased": 2, "available": 1, "past": 0, "active": 1,
    }
    assert action(12, "cancel", 2).status_code == 200
    assert action(12, "book", 1).status_code == 409
    moved = lesson_time + timedelta(hours=1)
    assert send(school, "PATCH", 11, "/slots/" + slot, {
        "action": "move", "revision": 3, "starts_at": moved.isoformat(),
    }).status_code == 200
    assert action(12, "book", 4).status_code == 200
    monkeypatch.setattr(schedule, "time", lambda: (moved + timedelta(minutes=51)).timestamp())
    assert action(12, "cancel", 5).status_code == 409
    assert send(school, "GET", 12).json()["counters"]["past"] == 1
    assert send(school, "GET", 11).json()["counters"]["past"] == 1


@pytest.mark.parametrize("same_slot", [True, False])
def test_concurrent_bookings_preserve_seats_and_credit(school, lesson_time, same_slot):
    first = open_lesson(school, lesson_time)
    second = first if same_slot else open_lesson(school, lesson_time + timedelta(hours=1))
    other_student = 13 if same_slot else 12
    for student in {12, other_student}:
        assert send(school, "POST", 1, f"/students/{student}/grants",
                    {"id": str(uuid4()), "quantity": 1}).status_code == 200
    barrier = Barrier(2)

    def book(actor_slot):
        actor, slot = actor_slot
        barrier.wait(timeout=10)
        return send(school, "PATCH", actor, "/slots/" + slot, {"action": "book", "revision": 1}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(book, [(12, first), (other_student, second)])) == [200, 409]
    assert send(school, "GET", 11).json()["counters"]["active"] == 1


def test_eight_lessons(school, lesson_time, monkeypatch):
    barrier = Barrier(2)

    def race(pair):
        def run(fn):
            barrier.wait(timeout=10)
            return fn().status_code
        with ThreadPoolExecutor(max_workers=2) as pool:
            return sorted(pool.map(run, pair))

    def grant():
        return send(school, "POST", 1, "/students/12/grants",
                    {"id": str(uuid4()), "quantity": 8, "expected_purchased": 0})

    assert race([grant, grant]) == [200, 409]
    slots = [open_lesson(school, lesson_time + timedelta(days=i)) for i in range(9)]

    def change(i, action="book", revision=1):
        return send(school, "PATCH", 12, "/slots/" + slots[i], {"action": action, "revision": revision})

    def check(available, active, past=0):
        assert send(school, "GET", 12, "?include_slots=false").json()["counters"] == {
            "purchased": 8, "available": available, "active": active, "past": past,
        }

    for i in range(7):
        assert change(i).status_code == 200
    assert race([lambda: change(7), lambda: change(8)]) == [200, 409]
    check(0, 8)
    assert race([lambda: change(1, "cancel", 2)] * 2) == [200, 404]
    check(1, 7)
    assert change(1, revision=3).status_code == 200
    assert change(1, "cancel", 2).status_code == 409
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() + schedule.DURATION)
    assert change(0, "cancel", 2).status_code == 409
    check(0, 7, 1)
    with TestClient(school) as client:
        for actor in (11, 12):
            assert client.delete(f"/api/admin/users/{actor}", headers={"x-actor": "1"}).status_code == 409
    check(0, 7, 1)


def test_close_races_booking_and_grant_retry(school, lesson_time):
    slot = open_lesson(school, lesson_time)
    barrier = Barrier(2)
    grant = {"id": str(uuid4()), "quantity": 8, "expected_purchased": 0}

    def retry(_):
        barrier.wait(timeout=10)
        return send(school, "POST", 1, "/students/12/grants", grant).status_code

    def change(actor):
        barrier.wait(timeout=10)
        return send(school, "PATCH", actor, "/slots/" + slot,
                    {"action": "book" if actor == 12 else "close", "revision": 1}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert list(pool.map(retry, range(2))) == [200, 200]
        booking, closing = pool.map(change, [12, 11])
    assert sorted([booking, closing]) == [200, 409]
    used = int(booking == 200)
    assert send(school, "GET", 12).json()["counters"] == {
        "purchased": 8, "available": 8 - used, "active": used, "past": 0,
    }


def test_assignment_cancellation_correction_and_archive(school, lesson_time):
    def admin(method, path, payload=None):
        with TestClient(school) as client:
            return client.request(method, "/api/admin" + path, headers={"x-actor": "1"}, json=payload)

    slot = open_lesson(school, lesson_time)
    slot_path = f"/slots/{slot}"
    grant_path = "/students/12/grants"
    correction_path = "/students/12/corrections"
    assert send(school, "POST", 1, grant_path, {"id": str(uuid4()), "quantity": 2}).status_code == 200
    assert send(school, "PATCH", 12, slot_path, {"action": "book", "revision": 1}).status_code == 200
    assert admin("DELETE", "/assignments/12").status_code == 409
    assert admin("POST", "/assignments", {"teacher_id": 14, "student_id": 12}).status_code == 409
    correction = {"id": str(uuid4()), "quantity": -2, "expected_purchased": 2}
    assert send(school, "POST", 1, correction_path, correction).status_code == 409
    cancel = {"action": "cancel_and_close", "revision": 2}
    assert send(school, "PATCH", 14, slot_path, cancel).status_code == 404
    assert send(school, "PATCH", 11, slot_path, cancel).status_code == 200
    assert send(school, "PATCH", 1, slot_path, cancel).status_code == 409
    assert send(school, "GET", 12).json()["slots"] == []

    for _ in range(2):
        assert send(school, "POST", 1, correction_path, correction).status_code == 200
    assert admin("POST", "/assignments", {"teacher_id": 14, "student_id": 12}).status_code == 201
    assert admin("DELETE", "/assignments/12").status_code == 200
    assert admin("DELETE", "/users/12").json()["archived_user_id"] == 12
    assert all(user["id"] != 12 for user in admin("GET", "/users").json())
    assert [user["id"] for user in admin("GET", "/users?archived=true").json()] == [12]
    replacement = admin("POST", "/users", {"full_name": "Student A", "role": "student"})
    assert replacement.status_code == 201
    assert send(school, "GET", 1, "?participant_id=12").json()["counters"] == {
        "purchased": 0, "available": 0, "active": 0, "past": 0,
    }


def test_explicit_archive_restore_and_permanent_delete(school):
    with TestClient(school) as client:
        def admin(method, path, payload=None):
            return client.request(method, "/api/admin/users" + path, headers={"x-actor": "1"}, json=payload)

        # Empty profiles can be archived intentionally and deleted explicitly afterwards.
        assert admin("POST", "/13/archive").status_code == 200
        archived = admin("GET", "?archived=true").json()
        assert len(archived) == 1 and archived[0]["id"] == 13
        assert archived[0]["archived_at"] and archived[0]["can_delete"] is True
        assert admin("DELETE", "/13?permanent=true").status_code == 200
        assert admin("GET", "?archived=true").json() == []

        with Session(school.state.engine) as db:
            group = Conversation(teacher_id=11, student_id=12)
            personal = PersonalConversation(participant_id=12, admin_id=1)
            db.add_all([group, personal])
            db.flush()
            db.add_all([
                Message(conversation_id=group.id, sender_id=12, sender_role="student", text="Group history"),
                PersonalMessage(conversation_id=personal.id, sender_id=12, sender_role="student", text="Private history"),
            ])
            db.commit()

        active = {user["id"]: user for user in admin("GET", "").json()}
        assert not active[12]["can_delete"] and not active[11]["can_delete"]
        assert active[14]["can_delete"]
        assert admin("DELETE", "/12?permanent=true").status_code == 409
        assert client.post("/api/admin/users/12/archive", headers={"x-actor": "11"}).status_code == 401
        assert admin("POST", "/12/archive").status_code == 200
        assert admin("POST", "/12/archive").status_code == 200
        assert not admin("GET", "?archived=true").json()[0]["can_delete"]
        assert admin("DELETE", "/12?permanent=true").status_code == 409
        replacement = admin("POST", "", {"full_name": "Student A", "role": "student"})
        assert replacement.status_code == 201
        restored = admin("POST", "/12/restore")
        assert restored.status_code == 200, restored.text
        assert restored.json()["id"] == 12 and restored.json()["issued_access_code"]
        assert restored.json()["web_username"] != replacement.json()["web_username"]
        assert admin("GET", "?archived=true").json() == []
        with Session(school.state.engine) as db:
            assert db.query(Message).one().text == "Group history"
            assert db.query(PersonalMessage).one().text == "Private history"
            assert db.query(Conversation).one().status == "closed"
            assert not db.query(Assignment).filter_by(student_id=12).one().active


def test_admin_can_cancel_booking(school, lesson_time):
    slot = open_lesson(school, lesson_time)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).status_code == 200
    assert send(school, "PATCH", 12, f"/slots/{slot}", {"action": "book", "revision": 1}).status_code == 200
    assert send(school, "PATCH", 1, f"/slots/{slot}",
                {"action": "cancel_and_close", "revision": 2}).status_code == 200
    assert send(school, "GET", 12).json()["counters"]["available"] == 1


def test_admin_can_move_and_cancel_before_start_without_notice_limit(school, lesson_time, monkeypatch):
    slot = open_lesson(school, lesson_time)
    path = f"/slots/{slot}"
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).is_success
    assert send(school, "PUT", 1, "/settings", {"change_notice_hours": 72}).is_success
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() - 60)
    later = lesson_time + timedelta(hours=2)
    assert send(school, "PATCH", 1, path, {"action": "move", "revision": 2,
                "starts_at": later.isoformat()}).is_success
    assert send(school, "GET", 12).json()["counters"]["active"] == 1
    for offset in (0, 60 * 60):
        monkeypatch.setattr(schedule, "time", lambda offset=offset: later.timestamp() + offset)
        assert send(school, "PATCH", 1, path, {"action": "move", "revision": 3,
                    "starts_at": (later + timedelta(days=1)).isoformat()}).status_code == 409
        assert send(school, "PATCH", 1, path, {"action": "cancel_and_close", "revision": 3}).status_code == 409
    monkeypatch.setattr(schedule, "time", lambda: later.timestamp() - 1)
    assert send(school, "PATCH", 1, path, {"action": "cancel_and_close", "revision": 3}).is_success
    assert send(school, "GET", 12).json()["counters"] == {
        "purchased": 1, "available": 1, "active": 0, "past": 0,
    }


@pytest.mark.parametrize("elapsed", [0, 1, schedule.DURATION, schedule.DURATION + 1])
def test_started_and_finished_lessons_cannot_be_changed(school, lesson_time, monkeypatch, elapsed):
    slot = open_lesson(school, lesson_time)
    path = f"/slots/{slot}"
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).is_success
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() + elapsed)

    for actor, action in ((12, "cancel"), (11, "cancel_and_close"), (1, "cancel_and_close"),
                          (11, "move"), (1, "move")):
        payload = {"action": action, "revision": 2}
        if action == "move":
            payload["starts_at"] = (lesson_time + timedelta(days=1)).isoformat()
        assert send(school, "PATCH", actor, path, payload).status_code == 409
    assert send(school, "PATCH", 12, path, {"action": "move", "revision": 2,
                "starts_at": (lesson_time + timedelta(days=1)).isoformat()}).status_code == 403
    with Session(school.state.engine) as db:
        unchanged = db.get(LessonSlot, slot)
        assert (unchanged.status, unchanged.student_id, unchanged.revision) == ("booked", 12, 2)


def test_unassign_races_booking(school, lesson_time):
    slot = open_lesson(school, lesson_time)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).status_code == 200
    barrier = Barrier(2)

    def unassign():
        with TestClient(school) as client:
            barrier.wait(timeout=10)
            return client.delete("/api/admin/assignments/12", headers={"x-actor": "1"}).status_code

    def book():
        barrier.wait(timeout=10)
        return send(school, "PATCH", 12, f"/slots/{slot}", {"action": "book", "revision": 1}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        unassignment = pool.submit(unassign)
        booking = pool.submit(book)
        result = (unassignment.result(), booking.result())
    assert result in {(409, 200), (200, 404)}
    assert send(school, "GET", 12).json()["counters"]["available"] == int(result[0] == 200)


def test_counter_deadline_is_independent_of_visible_days(school, lesson_time, monkeypatch):
    slot = open_lesson(school, lesson_time)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).status_code == 200
    assert send(school, "PATCH", 12, f"/slots/{slot}", {"action": "book", "revision": 1}).status_code == 200
    end = int(lesson_time.timestamp()) + 3000
    for actor in (11, 12):
        data = send(school, "GET", actor, "?include_slots=false").json()
        assert data["slots"] == []
        assert abs(data["server_now"] - datetime.now(UTC).timestamp()) < 5
        assert data["next_counter_change_at"] == end
    monkeypatch.setattr("app.modules.schedule.time", lambda: end)
    data = send(school, "GET", 12, "?include_slots=false").json()
    assert data["server_now"] == end
    assert data["next_counter_change_at"] is None


def test_one_schedule_read_per_participant(school):
    statements = []

    def record_read(conn, cursor, statement, params, context, many):
        statements.append(statement)

    event.listen(school.state.engine, "before_cursor_execute", record_read)
    try:
        for actor, suffix in [(1, "?participant_id=11"), (11, ""), (12, ""), (1, "?participant_id=12&include_slots=false")]:
            statements.clear()
            assert send(school, "GET", actor, suffix).is_success
            assert len(statements) == 1
    finally:
        event.remove(school.state.engine, "before_cursor_execute", record_read)


def test_open_slots_are_bookable_outside_calendar_window(school, lesson_time, monkeypatch):
    far = lesson_time + timedelta(days=60)
    first = open_lesson(school, far)
    other = open_lesson(school, far, teacher=14)
    start = int(far.timestamp())
    for actor, participant in ((1, 11), (11, None), (1, 12), (12, None)):
        query = "?include_slots=false"
        if participant:
            query += f"&participant_id={participant}"
        data = send(school, "GET", actor, query).json()
        assert data["slots"] == []
        assert [slot["id"] for slot in data["open_slots"]] == [first]
        slot = data["open_slots"][0]
        assert slot["teacher_id"] == 11 and slot["teacher_name"]
        assert slot["revision"] == 1 and slot["can_change"]
        assert int(datetime.fromisoformat(slot["starts_at"]).timestamp()) == start
        assert data["next_counter_change_at"] == start
    assert [slot["id"] for slot in send(school, "GET", 14).json()["open_slots"]] == [other]
    assert send(school, "POST", 1, "/students/12/grants",
                {"id": str(uuid4()), "quantity": 3}).is_success
    assert send(school, "PATCH", 12, f"/slots/{first}", {"action": "book", "revision": 1}).is_success
    assert send(school, "GET", 12).json()["open_slots"] == []
    second = open_lesson(school, far + timedelta(hours=1))
    assert send(school, "PATCH", 11, f"/slots/{second}",
                {"action": "book", "revision": 1, "student_id": 12}).is_success
    third = open_lesson(school, far + timedelta(hours=2))
    assert send(school, "PATCH", 1, f"/slots/{third}",
                {"action": "book", "revision": 1, "student_id": 12}).is_success
    assert send(school, "GET", 11).json()["open_slots"] == []
    fourth = open_lesson(school, far + timedelta(hours=3))
    assert send(school, "GET", 12).json()["open_slots"][0]["id"] == fourth
    assert send(school, "PATCH", 12, f"/slots/{fourth}", {"action": "book", "revision": 1}).status_code == 409
    monkeypatch.setattr(schedule, "time", lambda: start + 3 * 3600)
    assert send(school, "GET", 12).json()["open_slots"] == []


def test_teacher_student_counters(school, lesson_time, monkeypatch):
    first = open_lesson(school, lesson_time)
    second = open_lesson(school, lesson_time + timedelta(days=1))
    details = send(school, "GET", 1, "?participant_id=11&include_slots=false").json()
    assert details["slots"] == []
    assert details["counters"]["open"] == 2
    assert details["counter_details"]["open"] == [int(lesson_time.timestamp()) + delta for delta in (0, 86400)]
    assert send(school, "GET", 14).json()["counter_details"]["open"] == []
    for student, quantity in ((12, 3), (13, 2)):
        assert send(school, "POST", 1, f"/students/{student}/grants",
                    {"id": str(uuid4()), "quantity": quantity}).is_success
    for slot in (first, second):
        assert send(school, "PATCH", 12, f"/slots/{slot}", {"action": "book", "revision": 1}).is_success
    now = int(lesson_time.timestamp()) + 3000
    monkeypatch.setattr("app.modules.schedule.time", lambda: now)
    data = send(school, "GET", 11, "/student-past").json()
    assert data["past"] == {"12": 1, "13": 0}
    assert data["active"] == {"12": 1, "13": 0}
    assert data["queue"] == {"12": 1, "13": 2}
    assert data["next_counter_change_at"] == now + 86400
    other = send(school, "GET", 14, "/student-past").json()
    assert all(other[metric] == {} for metric in ("past", "active", "queue"))
    assert send(school, "GET", 12, "/student-past").status_code == 403
    monkeypatch.setattr(schedule, "time", lambda: now + 86400)
    # The breakdown covers both lessons even when the displayed dates exclude them.
    start = (lesson_time + timedelta(days=60)).strftime("%Y-%m-%dT00:00:00Z")
    end = (lesson_time + timedelta(days=61)).strftime("%Y-%m-%dT00:00:00Z")
    summary = send(school, "GET", 11, f"?start={start}&end={end}").json()
    assert summary["slots"] == []
    assert summary["counter_details"]["open"] == []
    assert summary["counters"]["past"] == 2
    assert summary["counter_details"]["past"] == [{"name": "Student A", "count": 2}]
    assert send(school, "GET", 14).json()["counter_details"]["past"] == []
    assert send(school, "GET", 12).json()["counter_details"] == {}


def test_archived_at_column_uses_timezone_aware_postgres_type(school):
    engine = school.state.engine
    if engine.dialect.name == "postgresql":
        from app.migrations import upgrade_archived_at_timezone

        with engine.begin() as connection:
            connection.execute(text(
                "ALTER TABLE users ALTER COLUMN archived_at TYPE TIMESTAMP USING archived_at AT TIME ZONE 'UTC'"
            ))
            upgrade_archived_at_timezone(connection)
        archived_at = next(column for column in inspect(engine).get_columns("users")
                           if column["name"] == "archived_at")
        assert archived_at["type"].timezone is True


def test_directory_event_is_admin_only(school):
    cursor = current_event_id()
    with TestClient(school) as client:
        response = client.patch("/api/admin/users/12", headers={"x-actor": "1"}, json={"full_name": "New Name"})
    assert response.status_code == 200
    [(_, payload)] = replay_ram_updates({"role": "admin", "admin_id": 1}, cursor)
    assert json.loads(payload)["directory_changed"] is True
    assert not replay_ram_updates({"role": "student", "user_id": 12}, cursor)


@pytest.mark.parametrize("actor, action", [(12, "cancel"), (11, "cancel_and_close"), (11, "move")])
def test_five_hour_booking_change_limit(school, lesson_time, monkeypatch, actor, action):
    slot = open_lesson(school, lesson_time)
    path = f"/slots/{slot}"
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).status_code == 200
    assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).status_code == 200
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() - 5 * 3600 + 1)
    denied = send(school, "PATCH", actor, path, {"action": action, "revision": 2})
    assert denied.status_code == 409
    assert denied.json()["detail"] == {"code": "change_notice", "message": schedule.change_notice_message(5)}
    assert send(school, "PATCH", 1, path, {"action": "cancel_and_close", "revision": 2}).status_code == 200


def test_move_booking_at_five_hours_keeps_credit_and_checks_destination(school, lesson_time, monkeypatch):
    source = open_lesson(school, lesson_time)
    path = f"/slots/{source}"
    later = lesson_time + timedelta(hours=2)
    destination_id = open_lesson(school, later)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).is_success
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() - 5 * 3600)
    move = {"action": "move", "revision": 2, "starts_at": later.isoformat()}
    assert send(school, "PATCH", 13, path, move).status_code == 403
    assert send(school, "PATCH", 12, path, move).status_code == 403
    assert send(school, "PATCH", 14, path, move).status_code == 404
    assert send(school, "PATCH", 11, path, {**move, "target_revision": 2}).status_code == 409
    arbitrary = {**move, "starts_at": (later + timedelta(hours=2)).isoformat()}
    assert send(school, "PATCH", 12, path, arbitrary).status_code == 403
    assert send(school, "PATCH", 11, path, {**move, "starts_at": (later + timedelta(minutes=5)).isoformat()}).status_code == 409
    assert send(school, "PATCH", 11, path, {**move, "target_id": destination_id, "target_revision": 1}).is_success
    assert send(school, "PATCH", 11, path, move).status_code in (404, 409)
    data = send(school, "GET", 12).json()
    assert data["counters"] == {"active": 1, "available": 0, "past": 0, "purchased": 1}
    slots = {row["id"]: row for row in data["slots"]}
    assert slots[destination_id]["status"] == "booked" and slots[destination_id]["revision"] == 2
    assert source not in slots
    assert send(school, "PATCH", 11, f"/slots/{destination_id}", arbitrary).is_success
    assert send(school, "GET", 12).json()["counters"] == data["counters"]


def test_student_can_cancel_only_own_booking_at_five_hours(school, lesson_time, monkeypatch):
    slot = open_lesson(school, lesson_time)
    path = f"/slots/{slot}"
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).is_success
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() - 5 * 3600)
    assert send(school, "PATCH", 13, path, {"action": "cancel", "revision": 2}).status_code == 404
    assert send(school, "PATCH", 12, path, {"action": "move", "revision": 2,
                "starts_at": (lesson_time + timedelta(hours=1)).isoformat()}).status_code == 403
    assert send(school, "PATCH", 12, path, {"action": "cancel", "revision": 2}).is_success
    assert send(school, "GET", 12).json()["counters"]["available"] == 1


def test_move_rejects_student_conflict_with_other_teacher(school, lesson_time):
    with Session(school.state.engine) as db:
        db.add(Assignment(teacher_id=14, student_id=12))
        db.commit()
    later = lesson_time + timedelta(hours=2)
    source = open_lesson(school, lesson_time)
    other = open_lesson(school, later, teacher=14)
    open_lesson(school, later)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 2}).is_success
    for slot in (source, other):
        assert send(school, "PATCH", 12, f"/slots/{slot}", {"action": "book", "revision": 1}).is_success
    for actor in (11, 12):
        move = {"action": "move", "revision": 2, "starts_at": later.isoformat()}
        assert send(school, "PATCH", actor, f"/slots/{source}", move).status_code == (409 if actor == 11 else 403)
    assert send(school, "GET", 12).json()["counters"]["active"] == 2


def test_push_preferences_are_portable(school):
    from app.modules.notifications.preferences import router

    school.include_router(router)
    with TestClient(school) as client:
        teacher = {"x-actor": "11"}
        student = {"x-actor": "12"}
        admin = {"x-actor": "1"}
        endpoint = "/api/push/preferences"
        assert client.get(endpoint, headers=teacher).json()["categories"]["reminder"] == {
            "enabled": False, "minutes": 60}
        for minutes in (10, 60):
            assert client.put(endpoint + "/reminder", headers=teacher,
                json={"enabled": True, "minutes": minutes}).status_code == 200
        assert client.get(endpoint, headers=teacher).json()["categories"]["reminder"] == {
            "enabled": True, "minutes": 60}
        assert client.get(endpoint, headers=student).json()["categories"]["reminder"] == {
            "enabled": True, "minutes": 60}
        assert client.put(endpoint + "/booking", headers=admin, json={
            "enabled": True, "participant_ids": [11, 12]}).status_code == 200
        assert client.get(endpoint, headers=admin).json()["categories"]["booking"] == {
            "enabled": True, "participant_ids": [11, 12]}


def test_schedule_push_events_are_portable(school, tmp_path, monkeypatch, lesson_time):
    from app.core import runtime_database
    from app.models import PushJob, PushSubscription
    from app.modules.notifications import vapid
    from app.modules.notifications.preferences import router
    from sqlalchemy.orm import sessionmaker

    school.include_router(router)
    runtime = create_engine("sqlite:///" + str(tmp_path / "push-runtime.db"))
    runtime_database.RuntimeBase.metadata.create_all(runtime)
    sessions = sessionmaker(bind=runtime, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(runtime_database, "RuntimeSessionLocal", sessions)
    monkeypatch.setattr(vapid, "VAPID_PRIVATE_KEY", "fake-private-key")
    try:
        with sessions() as db:
            for role, uid in (("admin", 1), ("teacher", 11), ("student", 12)):
                db.add(PushSubscription(role=role, user_id=uid, endpoint=f"https://web.push.apple.com/{uid}",
                    auth="a"*16, p256dh="k"*30, session_hash=uuid4().hex, revision=uuid4().hex))
            db.commit()
        with TestClient(school) as client:
            for actor in ("1", "11"):
                assert client.put("/api/push/preferences/booking", headers={"x-actor": actor},
                    json={"enabled": True}).status_code == 200
        assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 3}).status_code == 200
        slot = open_lesson(school, lesson_time)
        assert send(school, "PATCH", 12, f"/slots/{slot}", {"action": "book", "revision": 1}).status_code == 200
        with sessions() as db:
            results = {(job.recipient_role, json.loads(job.payload)["category"]) for job in db.query(PushJob)}
        assert results == {("student", "balance"), ("teacher", "booking"), ("admin", "booking")}
    finally:
        runtime.dispose()


def shared_notice_policy(hours, teacher_limit=5, student_limit=5):
    return {
        "lesson_push_enabled": True,
        "lesson_recipients": "both",
        "lesson_recipient_ids": None,
        "change_notice_hours": hours,
        "teacher_change_notice_hours": hours,
        "student_change_notice_hours": hours,
        "teacher_move_limit": teacher_limit,
        "student_move_limit": student_limit,
    }


def test_global_schedule_settings_are_admin_only(school):
    assert send(school, "GET", 1, "/settings").json() == shared_notice_policy(5)
    for actor in (11, 12):
        assert send(school, "GET", actor, "/settings").status_code in (401, 403)
        assert send(school, "PUT", actor, "/settings", {"change_notice_hours": 0}).status_code in (401, 403)
    for invalid in (-1, 25, 47, 49, 73, 1.5, True, "5", None):
        assert send(school, "PUT", 1, "/settings", {"change_notice_hours": invalid}).status_code == 422

    for hours in (*range(25), 48, 72):
        cursor = current_event_id()
        assert send(school, "PUT", 1, "/settings", {"change_notice_hours": hours}).json() == shared_notice_policy(hours)
        assert send(school, "GET", 1, "/settings").json() == shared_notice_policy(hours)
        for role, actor in (("admin", None), ("teacher", 11), ("teacher", 14), ("student", 12)):
            [(_, payload)] = replay_ram_updates({"role": role, "user_id": actor}, cursor)
            assert json.loads(payload)["schedule_changed"] is True
        assert send(school, "GET", 11).json()["change_notice_hours"] == hours
        assert send(school, "GET", 11).json()["change_notice_message"] == (schedule.change_notice_message(hours) if hours else None)
        assert send(school, "GET", 12).json()["change_notice_hours"] == hours


@pytest.mark.parametrize("actor, action", [(12, "cancel"), (11, "cancel_and_close"), (11, "move")])
@pytest.mark.parametrize("hours", [1, 24, 48, 72, 0])
def test_configured_notice_on_booked_lesson(school, lesson_time, monkeypatch, actor, action, hours):
    slot = open_lesson(school, lesson_time)
    path = f"/slots/{slot}"
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).is_success
    assert send(school, "PUT", 1, "/settings", {"change_notice_hours": hours}).is_success
    payload = {"action": action, "revision": 2, "starts_at": (lesson_time + timedelta(days=1)).isoformat()}
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() - max(1, hours * 3600 - 1))
    if hours:
        response = send(school, "PATCH", actor, path, payload)
        assert response.status_code == 409
        assert response.json()["detail"] == {"code": "change_notice", "message": schedule.change_notice_message(hours)}
        monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() - hours * 3600)
    assert send(school, "PATCH", actor, path, payload).is_success


def test_admin_creates_moves_and_closes_teacher_slot(school, lesson_time):
    slot_id = str(uuid4())
    create = {"id": slot_id, "starts_at": lesson_time.isoformat(), "teacher_id": 14}
    assert send(school, "POST", 1, "/slots", {"id": str(uuid4()), "starts_at": lesson_time.isoformat()}).status_code == 422
    assert send(school, "POST", 1, "/slots", {**create, "teacher_id": 12}).status_code == 404
    assert send(school, "POST", 12, "/slots", create).status_code == 403
    assert send(school, "POST", 1, "/slots", create).is_success
    assert send(school, "POST", 1, "/slots", create).is_success
    assert [slot["id"] for slot in send(school, "GET", 1, "?participant_id=14").json()["slots"]] == [slot_id]
    path = f"/slots/{slot_id}"
    later = lesson_time + timedelta(hours=2)
    move = {"action": "move", "revision": 1, "starts_at": later.isoformat()}
    assert send(school, "PATCH", 1, path, move).is_success
    assert send(school, "PATCH", 1, path, {"action": "close", "revision": 1}).status_code == 409
    slot, = send(school, "GET", 14).json()["slots"]
    assert slot["id"] == slot_id and slot["status"] == "open" and slot["revision"] == 2
    assert datetime.fromisoformat(slot["starts_at"]) == later
    assert send(school, "PATCH", 1, path, {"action": "close", "revision": 2}).is_success
    assert send(school, "PATCH", 1, path, {**move, "revision": 3}).status_code == 409
    assert send(school, "GET", 1, "?participant_id=14").json()["slots"] == []


def test_admin_books_selected_student_only_into_own_teacher_slots(school, lesson_time):
    teacher_slot = open_lesson(school, lesson_time)
    other_slot = open_lesson(school, lesson_time, teacher=14)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 2}).is_success
    assert send(school, "PATCH", 1, f"/slots/{teacher_slot}", {"action": "book", "revision": 1}).status_code == 422
    assert send(school, "PATCH", 11, f"/slots/{other_slot}",
                {"action": "book", "revision": 1, "student_id": 12}).status_code == 404
    assert send(school, "PATCH", 1, f"/slots/{other_slot}",
                {"action": "book", "revision": 1, "student_id": 12}).status_code == 404
    assert send(school, "PATCH", 1, f"/slots/{teacher_slot}",
                {"action": "book", "revision": 1, "student_id": 13}).status_code == 409
    assert send(school, "PATCH", 1, f"/slots/{teacher_slot}",
                {"action": "book", "revision": 1, "student_id": 12}).is_success
    assert send(school, "GET", 12).json()["counters"]["available"] == 1
    assert send(school, "PATCH", 1, f"/slots/{teacher_slot}",
                {"action": "book", "revision": 1, "student_id": 12}).status_code == 409
    second_slot = open_lesson(school, lesson_time + timedelta(hours=1))
    assert send(school, "PATCH", 1, f"/slots/{second_slot}",
                {"action": "book", "revision": 1, "student_id": 12}).is_success
    assert send(school, "GET", 12).json()["counters"]["available"] == 0
    third_slot = open_lesson(school, lesson_time + timedelta(hours=2))
    assert send(school, "PATCH", 1, f"/slots/{third_slot}",
                {"action": "book", "revision": 1, "student_id": 12}).status_code == 409


def test_admin_deletes_open_and_booked_slots_without_touching_other_actions(school, lesson_time):
    booked = open_lesson(school, lesson_time)
    free = open_lesson(school, lesson_time + timedelta(hours=1))
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 1, f"/slots/{booked}", {"action": "book", "revision": 1, "student_id": 12}).is_success
    assert send(school, "PATCH", 1, f"/slots/{booked}", {"action": "close", "revision": 2}).status_code == 409
    assert send(school, "PATCH", 1, f"/slots/{booked}", {"action": "cancel", "revision": 2}).status_code == 403
    assert send(school, "PATCH", 1, f"/slots/{booked}", {"action": "cancel_and_close", "revision": 2}).is_success
    assert send(school, "GET", 12).json()["counters"]["available"] == 1
    assert send(school, "PATCH", 1, f"/slots/{free}", {"action": "close", "revision": 1}).is_success
    assert send(school, "PATCH", 1, f"/slots/{free}", {"action": "book", "revision": 2, "student_id": 12}).status_code == 409
    assert send(school, "GET", 11).json()["slots"] == []


def test_teacher_books_only_assigned_students_in_own_slots(school, lesson_time):
    own = "/slots/" + open_lesson(school, lesson_time)
    other = "/slots/" + open_lesson(school, lesson_time, teacher=14)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "GET", 11).json()["counter_details"]["queue"] == [
        {"id": 12, "name": "Student A", "count": 1}]
    payload = {"action": "book", "revision": 1}
    assert send(school, "PATCH", 11, own, payload).status_code == 422
    assert send(school, "PATCH", 11, own, {**payload, "student_id": 13}).status_code == 409
    payload["student_id"] = 12
    assert send(school, "PATCH", 14, other, payload).status_code == 404
    assert send(school, "PATCH", 11, own, payload).is_success
    assert send(school, "PATCH", 11, own, payload).status_code == 409
    assert send(school, "GET", 12).json()["counters"]["available"] == 0
    assert not send(school, "GET", 11).json()["counter_details"]["queue"]


def test_admin_refunds_finished_lesson_once(school, lesson_time, monkeypatch):
    slot = open_lesson(school, lesson_time)
    path = f"/slots/{slot}"
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).is_success
    refund = {"action": "cancel_past", "revision": 2}
    assert send(school, "PATCH", 1, path, refund).status_code == 409
    end = lesson_time.timestamp() + schedule.DURATION
    monkeypatch.setattr(schedule, "time", lambda: end - 1)
    assert send(school, "PATCH", 1, path, refund).status_code == 409
    monkeypatch.setattr(schedule, "time", lambda: end)
    for actor in (11, 12):
        assert send(school, "PATCH", actor, path, refund).status_code == 403
    assert send(school, "PATCH", 1, path, {**refund, "revision": 1}).status_code == 409
    assert send(school, "GET", 12).json()["counters"] == {
        "purchased": 1, "available": 0, "active": 0, "past": 1,
    }
    for actor, query in [(11, ""), (1, "?participant_id=11&include_slots=false")]:
        result = send(school, "GET", actor, query).json()
        assert result["counters"]["past"] == 1
        assert result["counter_details"]["past"] == [{"name": "Student A", "count": 1}]
        assert result["counter_details"]["active"] == []
    assert send(school, "PATCH", 1, path, refund).is_success
    for revision in (2, 3):
        assert send(school, "PATCH", 1, path, {**refund, "revision": revision}).status_code == 409
    student = send(school, "GET", 1, "?participant_id=12").json()
    assert student["slots"] == []
    assert student["counters"] == {"purchased": 1, "available": 1, "active": 0, "past": 0}
    teacher = send(school, "GET", 11).json()
    assert teacher["slots"] == []
    assert teacher["counter_details"]["past"] == []
    assert teacher["counters"] == {"open": 0, "past": 0, "active": 0, "queue": 1}
    totals = send(school, "GET", 11, "/student-past").json()
    assert (totals["queue"]["12"], totals["past"]["12"], totals["active"]["12"]) == (1, 0, 0)


@pytest.mark.parametrize("archived", [False, True])
def test_explicit_purge_removes_participant_history(school, archived, monkeypatch, tmp_path):
    from app.modules.personal_chat import operations

    monkeypatch.setattr(operations, "MEDIA_DIR", tmp_path)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 2}).is_success
    start = int((datetime.now(UTC) - timedelta(days=2)).timestamp())
    slot_id = str(uuid4())
    with Session(school.state.engine) as db:
        group = Conversation(teacher_id=11, student_id=12)
        personal = PersonalConversation(participant_id=12, admin_id=1)
        db.add_all([group, personal, LessonSlot(id=slot_id, teacher_id=11, student_id=12,
            starts_at=start, ends_at=start + schedule.DURATION, status="booked")])
        db.flush()
        db.add_all([
            Message(conversation_id=group.id, sender_id=12, sender_role="student", text="Group history"),
            PersonalMessage(conversation_id=personal.id, sender_id=12, sender_role="student", text="Private history"),
        ])
        db.commit()

    endpoint = "/api/admin/users/12"
    with TestClient(school) as client:
        admin = {"x-actor": "1"}
        if archived:
            assert client.post(endpoint + "/archive", headers=admin).is_success
        assert client.delete(endpoint + "?permanent=true", headers=admin).status_code == 409
        assert client.delete(endpoint + "?permanent=true&purge_history=true", headers={"x-actor": "11"}).status_code == 401
        assert client.delete(endpoint + "?permanent=true&purge_history=true", headers=admin).is_success
        assert client.delete(endpoint + "?permanent=true&purge_history=true", headers=admin).status_code == 404

    with Session(school.state.engine) as db:
        assert db.get(User, 12) is None
        assert db.get(User, 11) is not None
        assert db.get(User, 13) is not None
        assert db.get(LessonSlot, slot_id) is None
        assert db.query(LessonGrant).filter_by(student_id=12).count() == 0
        assert db.query(Assignment).filter_by(student_id=12).count() == 0
        assert db.query(Assignment).filter_by(student_id=13).count() == 1
        assert db.query(Message).count() == 0
        assert db.query(PersonalMessage).count() == 0
        assert db.query(Conversation).filter_by(student_id=12).count() == 0
        assert db.query(PersonalConversation).filter_by(participant_id=12).count() == 0


def test_purge_teacher_recalculates_student_balance(school, lesson_time, monkeypatch):
    slot = open_lesson(school, lesson_time)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 2}).is_success
    assert send(school, "PATCH", 12, f"/slots/{slot}", {"action": "book", "revision": 1}).is_success
    monkeypatch.setattr(schedule, "time", lambda: lesson_time.timestamp() + schedule.DURATION + 1)
    assert send(school, "GET", 12).json()["counters"] == {
        "purchased": 2, "available": 1, "active": 0, "past": 1,
    }
    with TestClient(school) as client:
        assert client.delete("/api/admin/users/11?permanent=true&purge_history=true",
                             headers={"x-actor": "1"}).is_success
    assert send(school, "GET", 12).json()["counters"] == {
        "purchased": 2, "available": 2, "active": 0, "past": 0,
    }


def test_personal_move_limits(school, lesson_time, monkeypatch):
    policy = {"change_notice_hours": 0, "student_move_limit": 1, "teacher_move_limit": 2}
    for invalid in [6, 31, 91, True, -1]:
        assert send(school, "PUT", 1, "/settings", {**policy, "teacher_move_limit": invalid}).status_code == 422
    for limit in [0, 60, 90, 2]:
        assert send(school, "PUT", 1, "/settings", {**policy, "teacher_move_limit": limit}).is_success
    assert send(school, "GET", 1, "/settings").json() == shared_notice_policy(0, teacher_limit=2, student_limit=1)
    source = open_lesson(school, lesson_time)
    later = lesson_time + timedelta(hours=2)
    dest = open_lesson(school, later)
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 1}).is_success
    assert send(school, "PATCH", 12, "/slots/" + source, {"action": "book", "revision": 1}).is_success
    move = {"action": "move", "revision": 2, "starts_at": later.isoformat(), "target_id": dest, "target_revision": 1}
    assert send(school, "PATCH", 13, "/slots/" + source, move).status_code == 404
    assert send(school, "PATCH", 12, "/slots/" + source, {**move, "target_revision": 3}).status_code == 409
    free = send(school, "PATCH", 12, "/slots/" + source, move).json()["move_quota"]
    assert free["remaining"] == 1
    clock = schedule.time()
    monkeypatch.setattr(schedule, "time", lambda: clock + 301)
    reverse = {**move, "target_id": source, "starts_at": lesson_time.isoformat(), "target_revision": 3}
    quota = send(school, "PATCH", 12, "/slots/" + dest, reverse).json()["move_quota"]
    assert quota["remaining"] == 0
    back = {**move, "revision": 4, "target_revision": 3}
    assert send(school, "PATCH", 12, "/slots/" + source, back).json()["detail"]["code"] == "move_limit"
    assert send(school, "PATCH", 11, "/slots/" + source, back).json()["move_quota"]["remaining"] == 1
    assert send(school, "GET", 12).json()["move_quota"] == quota
    monkeypatch.setattr(schedule, "time", lambda: quota["resets_at"] + 30 * 86400)
    renewed = send(school, "GET", 12).json()["move_quota"]
    assert renewed["remaining"] == 1 and renewed["resets_at"] == quota["resets_at"] + 60 * 86400


def test_move_limit_race(school, lesson_time):
    assert send(school, "PUT", 1, "/settings", {"change_notice_hours": 0, "teacher_move_limit": 1}).is_success
    assert send(school, "POST", 1, "/students/12/grants", {"id": str(uuid4()), "quantity": 2}).is_success
    paths = []
    for index in range(2):
        path = "/slots/" + open_lesson(school, lesson_time + timedelta(hours=index))
        assert send(school, "PATCH", 12, path, {"action": "book", "revision": 1}).is_success
        paths.append(path)
    gate = Barrier(2)

    def transfer(index):
        gate.wait()
        return send(school, "PATCH", 11, paths[index], {"revision": 2, "action": "move",
                    "starts_at": (lesson_time + timedelta(hours=4 + index)).isoformat()}).status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(transfer, range(2))) == [200, 409]


def test_upgrade_move_counters_on_existing_school(school):
    with school.state.engine.begin() as conn:
        conn.execute(text("INSERT INTO schedule_settings (id, change_notice_hours) VALUES (1, 24)"))
        conn.execute(text("DELETE FROM schema_migrations WHERE version IN "
                          "('2026-12-30-move-limits', '2026-12-30-role-change-notice', '2026-12-31-school-lesson-recipients')"))
        for table, field in (("schedule_settings", "lesson_recipients"),
                             ("schedule_settings", "student_move_limit"), ("schedule_settings", "teacher_move_limit"),
                             ("schedule_settings", "student_change_notice_hours"),
                             ("schedule_settings", "teacher_change_notice_hours"),
                             ("users", "moves_used"), ("users", "move_period")):
            conn.exec_driver_sql(f"ALTER TABLE {table} DROP COLUMN {field}")
        upgrade_schema(conn)
        upgrade_schema(conn)
    assert send(school, "GET", 1, "/settings").json() == shared_notice_policy(24)
    assert send(school, "GET", 12).json()["move_quota"]["remaining"] == 5


@pytest.mark.parametrize("choices,expected", [(("teacher",), "teacher"), (("student", "teacher"), "both")])
def test_upgrade_lesson_recipients(school, choices, expected):
    with school.state.engine.begin() as conn:
        conn.execute(text("DELETE FROM schema_migrations WHERE version = '2026-12-31-school-lesson-recipients'"))
        conn.exec_driver_sql("ALTER TABLE schedule_settings DROP COLUMN lesson_recipients")
        conn.execute(Admin.__table__.insert().values(id=2, config_key="2", name="Second", username="second",
                                                    login_key="second", password_hash=uuid4().hex))
        for uid, choice in enumerate(choices, 1):
            conn.execute(text("INSERT INTO view_preferences (account_key, admin_id, name, value) "
                              "VALUES (:key, :uid, 'push.category.lesson_recipients', :value)"),
                         {"key": f"admin:{uid}", "uid": uid, "value": json.dumps({"recipients": choice})})
        upgrade_schema(conn)
        upgrade_schema(conn)
    assert send(school, "GET", 1, "/settings").json()["lesson_recipients"] == expected
    assert send(school, "PUT", 1, "/settings", {"student_move_limit": 3}).json()["lesson_recipients"] == expected

def test_upgrade_lesson_recipient_ids(school):
    with school.state.engine.begin() as conn:
        conn.execute(text("INSERT INTO schedule_settings (id, lesson_recipients) VALUES (1, 'teacher')"))
        conn.execute(text("DELETE FROM schema_migrations WHERE version = '2026-12-31-school-lesson-recipient-ids'"))
        conn.exec_driver_sql("ALTER TABLE schedule_settings DROP COLUMN lesson_recipient_ids")
        upgrade_schema(conn)
        upgrade_schema(conn)
    assert send(school, "GET", 1, "/settings").json()["lesson_recipients"] == "teacher"
    assert send(school, "GET", 1, "/settings").json()["lesson_recipient_ids"] is None
