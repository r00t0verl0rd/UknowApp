"""Migration tests use only disposable SQLite files and an explicit CI PostgreSQL server."""
import hashlib
import os
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from app import models
from app.migrations import upgrade_schema
from app.migrations.runtime_split import migrate_transport_state
from app.migrations.sqlite_to_postgres import migrate, snapshot
from app.modules.view_preferences import owner
from sqlalchemy import create_engine, select, text
from sqlalchemy.engine import make_url

STAMP = datetime(2026, 1, 2, 3, 4, 5, 123456, tzinfo=UTC)
HIGH = 1_000_000_500


@pytest.fixture
def source(tmp_path):
    path = tmp_path / "source.db"
    engine = create_engine("sqlite:///" + str(path))
    runtime = create_engine("sqlite:///" + str(tmp_path / "runtime.db"))
    models.RuntimeBase.metadata.create_all(runtime)
    with engine.begin() as conn:
        conn.exec_driver_sql("PRAGMA foreign_keys=ON")
        conn.exec_driver_sql("BEGIN IMMEDIATE")
        upgrade_schema(conn)
        migrate_transport_state(conn, runtime)
        conn.execute(models.Admin.__table__.insert().values(
            id=3, config_key="1", name="Настя", username="admin-one",
            login_key="admin-one", password_hash="fixture-only-hash",  # pragma: allowlist secret
            is_active=True, created_at=STAMP, updated_at=STAMP))
        conn.execute(models.User.__table__.insert(), [
            {"id": 11, "full_name": "Учитель", "role": "teacher", "created_at": STAMP},
            {"id": 12, "full_name": "Student", "role": "student", "created_at": STAMP},
        ])
        conn.execute(models.User.__table__.update().where(models.User.id == 12).values(moves_used=3, move_period=7))
        conn.execute(models.ScheduleSettings.__table__.insert().values(
            id=1, change_notice_hours=48, student_move_limit=60, teacher_move_limit=0))
        conn.execute(models.LessonGrant.__table__.insert().values(
            id="00000000-0000-4000-8000-000000000001", student_id=12, admin_id=3,
            quantity=5, created_at=STAMP))
        conn.execute(models.LessonCorrection.__table__.insert().values(
            id="00000000-0000-4000-8000-000000000003", student_id=12, admin_id=3,
            quantity=-1, created_at=STAMP))
        start = int(STAMP.timestamp())
        conn.execute(models.LessonSlot.__table__.insert().values(
            id="00000000-0000-4000-8000-000000000002", teacher_id=11, student_id=12,
            starts_at=start, ends_at=start + 3000, status="booked", revision=2))
        conn.execute(models.Assignment.__table__.insert().values(id=21, teacher_id=11, student_id=12))
        conn.execute(models.Conversation.__table__.insert().values(
            id=31, assignment_id=21, teacher_id=11, student_id=12))
        conn.execute(models.Message.__table__.insert().values(
            id=HIGH-10, conversation_id=31, sender_id=12, sender_role="student",
            text="Hello 🌍", metadata_json='{"media":{"local_path":"example.jpg"}}', created_at=STAMP))
        conn.execute(models.PersonalConversation.__table__.insert().values(
            id=HIGH-30, participant_id=11, admin_id=3))
        conn.execute(models.PersonalMessage.__table__.insert().values(
            id=HIGH-20, conversation_id=HIGH-30, sender_id=11, sender_role="teacher",
            text="Personal", created_at=STAMP))
        conn.execute(models.MessageIdCounter.__table__.insert(), [
            {"table_name": "messages", "last_id": HIGH},
            {"table_name": "personal_messages", "last_id": HIGH+1},
        ])
        conn.execute(models.PersonalChatCounter.__table__.insert().values(id=1, last_id=HIGH+2))
        conn.execute(models.MessengerAccount.__table__.insert().values(
            id=41, user_id=11, platform="telegram", external_user_id="123"))
        conn.execute(models.BotEventReceipt.__table__.insert().values(
            platform="telegram", event_id="event-1", created_at=STAMP))
        conn.execute(models.ViewPreference.__table__.insert(), [
            {"account_key": owner({"role": "admin", "admin_id": 3})[0], "name": "value:navigation.page", "admin_id": 3,
             "user_id": None, "value": '"schedule"'},
            {"account_key": owner({"role": "teacher", "user_id": 11})[0], "name": "state", "admin_id": None,
             "user_id": 11, "value": "{}"},
        ])
        conn.exec_driver_sql("CREATE TABLE alembic_version (version_num VARCHAR(32) PRIMARY KEY)")
        conn.exec_driver_sql("INSERT INTO alembic_version VALUES ('legacy')")
    engine.dispose()
    runtime.dispose()
    return path


def test_sqlite_lesson_push_boolean_upgrade(source):
    engine = create_engine("sqlite:///" + str(source))
    with engine.begin() as conn:
        flag = "SELECT lesson_push_enabled FROM schedule_settings WHERE id = 1"
        assert conn.exec_driver_sql(flag).scalar_one() == 1
        # Exercise the database default independently of the ORM insert default.
        conn.exec_driver_sql("DELETE FROM schedule_settings WHERE id = 1")
        conn.exec_driver_sql("INSERT INTO schedule_settings (id) VALUES (1)")
        assert conn.exec_driver_sql(flag).scalar_one() == 1
        conn.exec_driver_sql("UPDATE schedule_settings SET lesson_push_enabled = 'true' WHERE id = 1")
        conn.exec_driver_sql("DELETE FROM schema_migrations WHERE version = '2026-12-31-normalize-lesson-push-default'")
        upgrade_schema(conn)
        assert conn.exec_driver_sql(flag).scalar_one() == 1
        conn.exec_driver_sql("UPDATE schedule_settings SET lesson_push_enabled = 0 WHERE id = 1")
        upgrade_schema(conn)
        assert conn.exec_driver_sql(flag).scalar_one() == 0
    engine.dispose()


@pytest.fixture
def target():
    url = os.getenv("UKNOWAPP_TRANSFER_TEST_URL")
    if not url:
        pytest.skip("Requires explicit disposable PostgreSQL CI server")
    admin_url = make_url(url)
    name = "uknow_transfer_" + uuid4().hex
    admin = create_engine(admin_url, isolation_level="AUTOCOMMIT")
    # Random database created solely by this test; never drop the supplied database.
    with admin.connect() as conn:
        conn.exec_driver_sql('CREATE DATABASE "' + name + '"')  # nosec B608
    try:
        yield admin_url.set(database=name)
    finally:
        with admin.connect() as conn:
            conn.exec_driver_sql('DROP DATABASE "' + name + '"')  # nosec B608
        admin.dispose()


def test_snapshot_is_exclusive_and_source_unchanged(source, tmp_path):
    digest = hashlib.sha256(source.read_bytes()).digest()
    backup = tmp_path / "backup.db"
    snapshot(source, backup)
    assert backup.is_file()
    with pytest.raises(FileExistsError):
        snapshot(source, backup)
    assert hashlib.sha256(source.read_bytes()).digest() == digest


def test_transfer_preserves_rows_and_high_water_marks(source, target, tmp_path):
    before = hashlib.sha256(source.read_bytes()).digest()
    backup = tmp_path / "backup.db"
    snapshot(source, backup)
    report = migrate(backup, target)
    assert report["users"] == 2 and report["messages"] == 1
    assert report["admins"] == 1
    assert report["view_preferences"] == 2
    assert report["schedule_settings"] == 1
    assert report["lesson_grants"] == report["lesson_slots"] == report["lesson_corrections"] == 1
    assert report["alembic_version"] == 1
    assert migrate(source, target, verify_only=True) == report
    assert hashlib.sha256(source.read_bytes()).digest() == before
    with pytest.raises(RuntimeError, match="not empty"):
        migrate(source, target)
    engine = create_engine(target)
    try:
        with engine.begin() as conn:
            assert conn.scalar(select(models.ScheduleSettings.change_notice_hours)) == 48
            assert conn.execute(select(models.ScheduleSettings.student_move_limit,
                                       models.ScheduleSettings.teacher_move_limit)).one() == (60, 0)
            assert conn.execute(select(models.User.moves_used, models.User.move_period)
                                .where(models.User.id == 12)).one() == (3, 7)
            assert conn.scalar(select(models.Conversation.message_count)) == 1
            admin = conn.execute(select(models.Admin.name, models.Admin.config_key)).one()
            assert admin.name == "Настя" and admin.config_key == "1"
            assert conn.scalar(select(models.PersonalConversation.admin_id)) == 3
            new_id = conn.scalar(models.Message.__table__.insert().values(
                conversation_id=31, sender_id=12, sender_role="student",
                text="After cutover").returning(models.Message.id))
            assert new_id > HIGH
            assert conn.scalar(select(models.Conversation.message_count)) == 2
            new_personal_id = conn.scalar(models.PersonalMessage.__table__.insert().values(
                conversation_id=HIGH-30, sender_id=11, sender_role="teacher",
                text="After cutover").returning(models.PersonalMessage.id))
            assert new_personal_id > HIGH+1
            assert conn.scalar(select(models.PersonalConversation.admin_unread_count)) == 2
        with pytest.raises(RuntimeError, match="mismatch"):
            migrate(source, target, verify_only=True)
    finally:
        engine.dispose()


def test_unknown_source_table_fails_without_target_changes(source, target):
    engine = create_engine("sqlite:///" + str(source))
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE unregistered_data (id INTEGER PRIMARY KEY)"))
    engine.dispose()
    with pytest.raises(RuntimeError, match="Unexpected/missing source tables"):
        migrate(source, target)
    engine = create_engine(target)
    try:
        with engine.connect() as conn:
            from sqlalchemy import inspect
            assert not inspect(conn).get_table_names()
    finally:
        engine.dispose()


def test_failed_insert_rolls_back_target_schema(source, target):
    # SQLite accepts overlength VARCHAR; PostgreSQL must refuse, not truncate.
    engine = create_engine("sqlite:///" + str(source))
    with engine.begin() as conn:
        conn.execute(models.User.__table__.update().where(models.User.id == 11)
                     .values(full_name="x" * 161))
    engine.dispose()
    from sqlalchemy.exc import DataError
    with pytest.raises(DataError):
        migrate(source, target)
    engine = create_engine(target)
    try:
        with engine.connect() as conn:
            from sqlalchemy import inspect
            assert not inspect(conn).get_table_names()
    finally:
        engine.dispose()
