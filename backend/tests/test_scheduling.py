import os
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from app.migrations import upgrade_schema
from app.models import Administrator, Assignment, Lesson, LessonPack, User
from app.modules.auth.admins import sync
from app.modules.scheduling import routes
from app.modules.scheduling.routes import Command, calendar, change
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker


@pytest.fixture
def sessions(tmp_path):
    url = os.getenv("UKNOWAPP_SCHEDULE_TEST_URL")
    if url:
        from sqlalchemy.engine import make_url

        admin = create_engine(url, isolation_level="AUTOCOMMIT")
        name = "schedule_" + uuid4().hex
        with admin.connect() as c:
            c.exec_driver_sql("CREATE DATABASE " + name)
        url = make_url(url).set(database=name)
    local = create_engine(url or "sqlite:///" + str(tmp_path / "schedule.db"))
    try:
        with local.begin() as c:
            upgrade_schema(c)
        yield sessionmaker(local, expire_on_commit=False, autoflush=False)
    finally:
        local.dispose()
        if url:
            with admin.connect() as c:
                c.exec_driver_sql("DROP DATABASE " + name)
            admin.dispose()


def test_identity_and_numbering(sessions):
    env = {f"ADMIN_{i}": f'["user{i}","Name {i}","Long-random-password-{i}"]' for i in [31, 4, 10]}
    with sessions.begin() as db:
        db.add(User(role="student", full_name="Student"))
        db.flush()

    def apply(_):
        with sessions.begin() as db:
            sync(db, env)

    with ThreadPoolExecutor(2) as pool:
        list(pool.map(apply, range(2)))
    with sessions.begin() as db:
        rows = db.execute(
            select(User.web_username, Administrator.admin_number, User.id)
            .join(Administrator)
            .order_by(Administrator.admin_number)
        ).all()
        assert rows == [("user4", 1, 2), ("user10", 2, 3), ("user31", 3, 4)]
        removed = env.pop("ADMIN_10")
        sync(db, env)
        assert not db.get(Administrator, 3).active
        env["ADMIN_55"] = removed
        sync(db, env)
        assert db.get(Administrator, 3).active and db.get(Administrator, 3).admin_number == 2


def test_atomic_calendar(sessions, monkeypatch):
    now = 1800000000
    monkeypatch.setattr(routes, "time", type("Clock", (), {"time": lambda: now}))
    with sessions.begin() as db:
        db.add_all(
            [
                User(id=i, role=r, full_name=r)
                for i, r in enumerate(["admin", "teacher", "student"], 1)
            ]
        )
        db.flush()
        db.add(Assignment(teacher_id=2, student_id=3))

    def run(action, role="admin", **kw):
        with sessions() as db:
            return change(
                Command(token=uuid4(), action=action, teacher=2, student=3, **kw),
                db,
                {"role": role, "user_id": {"admin": 1, "teacher": 2, "student": 3}[role]},
            )

    x = now + 180 * 60
    run("grant", moves=1)
    run("grant", minutes=30)
    run("work", "teacher", start=x, minutes=300)
    run("break", "teacher", start=x + 3000, minutes=10)

    def race(action, **kw):
        def attempt(_):
            try:
                return run(action, **kw)["ok"]
            except HTTPException:
                return False

        with ThreadPoolExecutor(2) as pool:
            assert sorted(pool.map(attempt, range(2))) == [False, True]

    race("book", start=x)
    with pytest.raises(HTTPException):
        run("move", "student", id=1, start=x + 3000)
    run("move", "student", id=1, start=x + 3600)
    run("move", "student", id=1, start=x + 3600)
    with pytest.raises(HTTPException):
        run("move", "student", id=1, start=x + 7200)
    run("move", "teacher", id=1, start=x + 7200)
    with sessions() as db:
        assert db.get(LessonPack, 1).moves == 0
        assert db.get(LessonPack, 2).available == 1
        assert db.get(Lesson, 1).version == 3
        assert (
            len(calendar(db, {"role": "student", "user_id": 3}, now, now + 86400, 2, 3)["lessons"])
            == 1
        )
    now = x + 11000
    race("complete", id=1)
    with sessions() as db:
        p = db.get(LessonPack, 1)
        assert (p.available, p.reserved, p.used) == (0, 0, 1)


def test_private_admin_pair_and_receipts(api):
    make, _users, sessions = api
    with sessions.begin() as db:
        sync(
            db,
            {
                "ADMIN_USERNAME": "test-admin",
                "ADMIN_PASSWORD": "a-long-test-password-123",  # pragma: allowlist secret - isolated API fixture
                "ADMIN_7": '["second","Second","Second-long-credential"]',
                "ADMIN_32": '["third","Third","Third-long-credential"]',
            },
        )

    def login(name, pw):
        c = make()
        assert c.post("/api/auth/login", json={"username": name, "password": pw}).status_code == 200
        return c, c.get("/api/panel/me").json()["id"]

    a, i = login("test-admin", "a-long-test-password-123")
    b, j = login("second", "Second-long-credential")
    c, _k = login("third", "Third-long-credential")
    path = "/api/panel/personal-conversations"
    chat = a.post(path, json={"user_id": j}).json()["id"]
    assert b.post(path, json={"user_id": i}).json()["id"] == chat
    url = f"{path}/{chat}/messages"
    for text in ["first", "second"]:
        assert a.post(url, json={"text": text}).json()["sender_id"] == i
    assert c.get(path).json() == [] and c.get(url).status_code == 404
    assert b.get(path).json()[0]["unread_count"] == 2
    rows = b.get(url + "?mark_read=false").json()
    assert not rows[0]["own"]
    assert (
        b.post(f"{path}/{chat}/read", json={"message_ids": [rows[1]["id"]]}).json()["unread_count"]
        == 1
    )
    assert b.get(path).json()[0]["title"] == "Администратор"
    assert a.get(path).json()[0]["unread_count"] == 0
    assert b.get("/api/scheduling/people?q=%23A2").json()["admins"] == [
        {"id": j, "name": "Second", "number": 2, "active": True}
    ]
    assert "Second #A2" in b.get("/api/admin/users/view?q=%23A2").text
    with sessions.begin() as db:
        sync(
            db,
            {
                "ADMIN_USERNAME": "test-admin",
                "ADMIN_PASSWORD": "a-long-test-password-123",  # pragma: allowlist secret - isolated API fixture
                "ADMIN_1": '["second","Second","New-long-credential"]',
            },
        )
    assert a.get("/api/panel/me").status_code == 200
    assert b.get("/api/panel/me").status_code == 401
    assert c.get("/api/panel/me").status_code == 401


def test_series_refill_cancel_and_notifications(sessions, monkeypatch):
    from app.models import ConnectorDelivery, LessonEvent, MessengerAccount
    from app.modules.communication.outbox import job_payload
    from app.modules.scheduling import routes, worker
    from app.modules.scheduling.calendar import DAY

    now = 1800000000
    monkeypatch.setattr(routes, "time", type("Clock", (), {"time": lambda: now}))
    from app.modules.scheduling import delivery

    monkeypatch.setattr(delivery, "time", routes.time)
    monkeypatch.setattr(worker, "SessionLocal", sessions)
    sent = []
    monkeypatch.setattr(
        worker, "schedule_push", lambda db, targets, title, body, **kw: sent.append(body)
    )
    monkeypatch.setenv("BOTS_PLATFORMS", "telegram,max")
    with sessions.begin() as db:
        db.add_all(
            [
                User(id=i, role=r, full_name=r)
                for i, r in enumerate(["admin", "teacher", "student"], 1)
            ]
        )
        db.flush()
        db.add(Assignment(teacher_id=2, student_id=3))
        db.add(
            MessengerAccount(
                user_id=3, platform="telegram", external_user_id="123", status="linked"
            )
        )

    def run(action, **kw):
        with sessions() as db:
            return change(
                Command(token=uuid4(), action=action, teacher=2, student=3, **kw),
                db,
                {"role": "admin", "user_id": 1},
            )

    x = now + 3600
    run("policy", settings={"telegram": True, "notice": 30})
    run("work", start=x, minutes=120, weekly=True)
    run("series", start=x)
    run("grant", count=2)
    with sessions() as db:
        assert list(db.scalars(select(Lesson.start).order_by(Lesson.id))) == [x, x + 7 * DAY]
    run("move", id=1, start=x + 3600)
    worker.tick(x - 100)
    assert not any("Скоро" in body for body in sent)
    worker.tick(x + 1900)
    worker.tick(x + 1900)
    assert sum("Скоро" in body for body in sent) == 1
    with sessions() as db:
        e = db.scalar(select(LessonEvent).where(LessonEvent.request.like("reminder:%")))
        job = db.get(ConnectorDelivery, f"schedule:{e.id}:telegram:3")
        assert "Скоро" in job_payload(db, job)["text"]
    run("cancel", id=1, reason="Болезнь преподавателя")
    with sessions() as db:
        assert job_payload(db, job) is None
        assert db.get(LessonPack, 1).available == 1
    worker.tick(now, True)
    with sessions() as db:
        assert db.get(Lesson, 3).start == x + 14 * DAY


def test_dst_local_weeks():
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from app.models import CalendarRule
    from app.modules.scheduling.calendar import DAY, occurrences

    zone = "Europe/Berlin"
    x = int(datetime(2027, 3, 21, 10, tzinfo=ZoneInfo(zone)).timestamp())
    rule = CalendarRule(start=x, minutes=50, zone=zone, weekly=True, exceptions="[]")
    slots = list(occurrences(rule, x, x + 10 * DAY))
    assert slots[1][0] - slots[0][0] == 7 * DAY - 3600


def test_observers_have_independent_selective_receipts(api):
    from app.models import Message

    make, users, sessions = api
    first = make()
    credentials = {
        "username": "test-admin",
        "password": "a-long-test-password-123",  # pragma: allowlist secret - fixture
    }
    assert first.post("/api/auth/login", json=credentials).status_code == 200
    pair = {"teacher_id": users["teacher-one"], "student_id": users["student-one"]}
    cid = first.post("/api/admin/assignments", json=pair).json()["id"]
    collection = "/api/panel/conversations"
    path = f"{collection}/{cid}"

    def incoming(text):
        with sessions.begin() as db:
            row = Message(
                conversation_id=cid, sender_id=pair["teacher_id"], sender_role="teacher", text=text
            )
            db.add(row)
            db.flush()
            return row.id

    old = incoming("History")
    with sessions.begin() as db:
        sync(
            db,
            {
                "ADMIN_USERNAME": credentials["username"],
                "ADMIN_PASSWORD": credentials["password"],
                "ADMIN_7": '["second","Second","Second-long-credential"]',
            },
        )
    second = make()
    assert (
        second.post(
            "/api/auth/login", json={"username": "second", "password": "Second-long-credential"}  # pragma: allowlist secret - fixture
        ).status_code
        == 200
    )
    assert second.get(collection).json()[0]["admin_unread_count"] == 0
    early = incoming("Early")
    late = incoming("Late")
    for _ in range(2):
        receipt = second.post(path + "/read", json={"message_ids": [late]}).json()
        assert receipt["admin_unread_count"] == 1
    assert first.get(collection).json()[0]["admin_unread_count"] == 3
    assert (
        first.post(path + "/read", json={"message_ids": [old, early]}).json()["admin_unread_count"]
        == 1
    )
    snapshot = second.get(path + "/messages?first_unread=true").json()
    assert snapshot["anchor_id"] == early
    assert [r["id"] for r in snapshot["messages"] if not r["admin_read_at"]] == [early]


def test_slot_index_preserves_half_open_windows():
    from app.modules.scheduling.calendar import slot_checker

    work = [(60, 90), (10, 60), (15, 20)]
    busy = [(45, 50), (25, 35), (26, 28)]
    free = slot_checker(work, busy)
    for start in range(100):
        for end in range(start + 1, 101):
            expected = any(a <= start and end <= b for a, b in work) and not any(
                start < b and end > a for a, b in busy
            )
            assert free(start, end) == expected


def test_idle_schedule_poll_uses_one_query(sessions, monkeypatch):
    from app.modules.scheduling import worker
    from sqlalchemy import event

    monkeypatch.setattr(worker, "SessionLocal", sessions)
    queries = []
    engine = sessions.kw["bind"]

    def record(conn, cursor, statement, parameters, context, executemany):
        queries.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        worker.tick(100)
    finally:
        event.remove(engine, "before_cursor_execute", record)
    assert len(queries) == 1


def test_edit_one_off_window_is_atomic(sessions, monkeypatch):
    from app.models import CalendarRule

    now = 1800000000
    monkeypatch.setattr(routes, "time", type("Clock", (), {"time": lambda: now}))
    with sessions.begin() as db:
        db.add_all([User(id=i, role=r, full_name=r)
                    for i, r in enumerate(["admin", "teacher", "student"], 1)])
        db.flush()
        db.add(Assignment(teacher_id=2, student_id=3))

    def run(action, role="teacher", **kw):
        with sessions() as db:
            return change(
                Command(token=uuid4(), action=action, teacher=2, student=3, **kw),
                db, {"role": role, "user_id": {"admin": 1, "teacher": 2, "student": 3}[role]},
            )

    x = now + 3600
    run("grant", "admin")
    run("work", start=x, minutes=180)
    run("break", start=x + 7200, minutes=15)
    run("book", "student", start=x)
    with pytest.raises(HTTPException):
        run("edit_window", id=1, start=x + 3600, minutes=120)
    with pytest.raises(HTTPException):
        run("edit_window", id=2, start=x + 600, minutes=15)
    with pytest.raises(HTTPException):
        run("edit_window", "student", id=1, start=x, minutes=180)
    with sessions() as db:
        assert (db.get(CalendarRule, 1).start, db.get(CalendarRule, 1).minutes) == (x, 180)
        assert db.get(CalendarRule, 2).start == x + 7200
    run("edit_window", id=1, start=x, minutes=120)
    run("edit_window", id=2, start=x + 3600, minutes=10)
    run("work", start=x, minutes=60, weekly=True)
    with pytest.raises(HTTPException):
        run("edit_window", id=3, start=x + 3600, minutes=60)
    with sessions() as db:
        assert db.get(CalendarRule, 1).minutes == 120
        assert (db.get(CalendarRule, 2).start, db.get(CalendarRule, 2).minutes) == (x + 3600, 10)
