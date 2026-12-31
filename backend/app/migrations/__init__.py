"""Automatic, transactional schema upgrades on every startup (including restore)."""
import logging
from datetime import UTC, datetime

from sqlalchemy import inspect, text

from app.core.database import Base, engine
from app.infrastructure.storage.conversation_counters import (
    upgrade_admin_observer_receipts,
    upgrade_conversation_counters,
    upgrade_physical_receipts,
    upgrade_sqlite_read_cursor_indexes,
)
from app.infrastructure.storage.personal_counters import (
    upgrade_personal_counters,
    upgrade_personal_unread_indexes,
)

from .admin_accounts import upgrade_admin_accounts, upgrade_admin_message_keys
from .delivery_recovery import upgrade_delivery_recovery
from .delivery_routes import upgrade_delivery_routes
from .login_keys import migrate_login_keys
from .maintenance import cleanup_expired_records
from .messenger_binding_source import upgrade_messenger_binding_source
from .performance_indexes import upgrade_performance_indexes
from .provider_channels import migrate_provider_channels, retire_legacy_schema
from .push_devices import upgrade_push_devices
from .remove_boards import remove_board_tables
from .volatile_events import retire_realtime_events

logger = logging.getLogger(__name__)


def upgrade_lesson_schedule(connection):
    from app.models import LessonGrant, LessonSlot

    for model in (LessonGrant, LessonSlot):
        model.__table__.create(connection, checkfirst=True)


def upgrade_schedule_accounting(connection):
    if "archived_at" not in {col["name"] for col in inspect(connection).get_columns("users")}:
        timestamp = "TIMESTAMP WITH TIME ZONE" if connection.dialect.name == "postgresql" else "TIMESTAMP"
        connection.execute(text(f"ALTER TABLE users ADD COLUMN archived_at {timestamp}"))


def upgrade_archived_at_timezone(connection):
    if connection.dialect.name != "postgresql":
        return
    archived_at = next(col for col in inspect(connection).get_columns("users") if col["name"] == "archived_at")
    if not getattr(archived_at["type"], "timezone", False):
        # Older migration versions wrote naive values from UTC application time.
        connection.execute(text(
            "ALTER TABLE users ALTER COLUMN archived_at TYPE TIMESTAMP WITH TIME ZONE "
            "USING archived_at AT TIME ZONE 'UTC'"
        ))


def remove_lesson_correction_reason(connection):
    columns = {col["name"] for col in inspect(connection).get_columns("lesson_corrections")}
    if "reason" in columns:
        connection.execute(text("ALTER TABLE lesson_corrections DROP COLUMN reason"))


def create_view_preferences(connection):
    from app.models import ViewPreference
    ViewPreference.__table__.create(connection, checkfirst=True)


def create_lesson_slot_status_start_index(connection):
    from app.models import LessonSlot
    index = next(index for index in LessonSlot.__table__.indexes if index.name == "ix_lesson_slots_status_start")
    index.create(connection, checkfirst=True)


def create_schedule_settings(connection):
    from app.models import ScheduleSettings
    ScheduleSettings.__table__.create(connection, checkfirst=True)


def add_move_limits(connection):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    from app.models import ScheduleSettings, User

    operations = Operations(MigrationContext.configure(connection))
    for model, names in ((User, ("moves_used", "move_period")),
                         (ScheduleSettings, ("teacher_move_limit", "student_move_limit"))):
        table = model.__table__
        existing = {column["name"] for column in inspect(connection).get_columns(table.name)}
        for name in names:
            if name not in existing:
                operations.add_column(table.name, table.c[name])


def add_role_change_notice(connection):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    from app.models import ScheduleSettings

    table = ScheduleSettings.__table__
    operations = Operations(MigrationContext.configure(connection))
    existing = {column["name"] for column in inspect(connection).get_columns(table.name)}
    for name in ("teacher_change_notice_hours", "student_change_notice_hours"):
        if name not in existing:
            operations.add_column(table.name, table.c[name])
            connection.execute(table.update().values({name: table.c.change_notice_hours}))


def add_school_lesson_recipients(connection):
    import json

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    from app.models import ScheduleSettings, ViewPreference

    table = ScheduleSettings.__table__
    if "lesson_recipients" in {col["name"] for col in inspect(connection).get_columns(table.name)}:
        return
    Operations(MigrationContext.configure(connection)).add_column(table.name, table.c.lesson_recipients)
    prefs = ViewPreference.__table__
    legacy = prefs.c.name == "push.category.lesson_recipients"
    choices = set()
    for raw in connection.scalars(prefs.select().with_only_columns(prefs.c.value).where(legacy)):
        try:
            choice = json.loads(raw)["recipients"]
        except (ValueError, KeyError, TypeError):
            continue
        if choice in ("student", "teacher", "both"):
            choices.add(choice)
    # Preserve a shared explicit choice. Conflicts use the school default.
    if len(choices) == 1:
        choice = choices.pop()
        if connection.scalar(table.select().with_only_columns(table.c.id)) is None:
            connection.execute(table.insert().values(id=1, lesson_recipients=choice))
        else:
            connection.execute(table.update().values(lesson_recipients=choice))
    connection.execute(prefs.delete().where(legacy))


def add_school_lesson_push_enabled(connection):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    from app.models import ScheduleSettings

    table = ScheduleSettings.__table__
    if "lesson_push_enabled" not in {col["name"] for col in inspect(connection).get_columns(table.name)}:
        Operations(MigrationContext.configure(connection)).add_column(table.name, table.c.lesson_push_enabled)


def normalize_lesson_push_default(connection):
    # Older SQLite tables used the quoted string 'true' as the column default.
    # Preserve explicit opt-outs and leave unknown values for strict validation.
    if connection.dialect.name == "sqlite":
        connection.execute(text(
            "UPDATE schedule_settings SET lesson_push_enabled = 1 "
            "WHERE lesson_push_enabled = 'true'"
        ))


def add_school_lesson_recipient_ids(connection):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    from app.models import ScheduleSettings

    table = ScheduleSettings.__table__
    if "lesson_recipient_ids" not in {col["name"] for col in inspect(connection).get_columns(table.name)}:
        Operations(MigrationContext.configure(connection)).add_column(table.name, table.c.lesson_recipient_ids)


def migrate_teacher_student_notes(connection):
    import json

    from app.models import TeacherStudentNote, User, ViewPreference

    notes = TeacherStudentNote.__table__
    prefs = ViewPreference.__table__
    users = User.__table__
    notes.create(connection, checkfirst=True)
    roles = dict(connection.execute(users.select().with_only_columns(users.c.id, users.c.role)).all())
    prefix = "value:student.note."
    rows = connection.execute(prefs.select().where(prefs.c.name.startswith(prefix))).mappings().all()
    for row in rows:
        teacher_id = row["user_id"]
        suffix = row["name"][len(prefix):]
        if not suffix.isdecimal() or roles.get(teacher_id) != "teacher":
            continue
        student_id = int(suffix)
        if roles.get(student_id) != "student" or row["account_key"] != f"teacher:{teacher_id}":
            continue
        value = json.loads(row["value"])
        if not isinstance(value, str):
            continue
        existing = connection.execute(notes.select().where(
            notes.c.teacher_id == teacher_id, notes.c.student_id == student_id,
        )).first()
        if existing is None:
            connection.execute(notes.insert().values(teacher_id=teacher_id, student_id=student_id, note=value))
        connection.execute(prefs.delete().where(
            prefs.c.account_key == row["account_key"], prefs.c.name == row["name"],
        ))


# Не меняйте старые ID миграций; новые добавляйте в конец.
def add_booking_grace(connection):
    columns = {col["name"] for col in inspect(connection).get_columns("lesson_slots")}
    for name, kind in (("booking_grace_until", "BIGINT"), ("booking_grace_actor", "INTEGER")):
        if name not in columns:
            connection.execute(text(f"ALTER TABLE lesson_slots ADD COLUMN {name} {kind}"))


MIGRATIONS = (
    ("2026-11-22-login-lookup", migrate_login_keys),
    ("2026-11-22-remove-interactive-boards", remove_board_tables),
    ("2026-11-26-delivery-routes", upgrade_delivery_routes),
    ("2026-11-26-delivery-recovery", upgrade_delivery_recovery),
    ("2026-11-26-conversation-counters", upgrade_conversation_counters),
    ("2026-11-26-provider-channels", migrate_provider_channels),
    ("2026-11-26-retire-legacy-provider", retire_legacy_schema),
    ("2026-11-26-push-devices", upgrade_push_devices),
    ("2026-11-26-performance-indexes", upgrade_performance_indexes),
    ("2026-11-26-volatile-events", retire_realtime_events),
    ("2026-11-26-physical-receipts", upgrade_physical_receipts),
    ("2026-11-26-admin-observer-receipts", upgrade_admin_observer_receipts),
    ("2026-11-26-personal-counters", upgrade_personal_counters),
    ("2026-11-26-personal-unread-indexes", upgrade_personal_unread_indexes),
    ("2026-11-27-sqlite-read-cursor-indexes", upgrade_sqlite_read_cursor_indexes),
    ("2026-11-30-messenger-binding-source", upgrade_messenger_binding_source),
    ("2026-12-24-multi-admin-accounts", upgrade_admin_accounts),
    ("2026-12-25-admin-message-keys", upgrade_admin_message_keys),
    ("2026-12-25-lesson-schedule", upgrade_lesson_schedule),
    ("2026-12-25-schedule-accounting", upgrade_schedule_accounting),
    ("2026-12-26-archived-at-timezone", upgrade_archived_at_timezone),
    ("2026-12-26-remove-lesson-correction-reason", remove_lesson_correction_reason),
    ("2026-12-26-view-preferences", create_view_preferences),
    ("2026-12-26-lesson-slot-status-start-index", create_lesson_slot_status_start_index),
    ("2026-12-28-schedule-settings", create_schedule_settings),
    ("2026-12-30-move-limits", add_move_limits),
    ("2026-12-30-role-change-notice", add_role_change_notice),
    ("2026-12-30-teacher-student-notes", migrate_teacher_student_notes),
    ("2026-12-31-school-lesson-recipients", add_school_lesson_recipients),
    ("2026-12-31-school-lesson-recipient-ids", add_school_lesson_recipient_ids),
    ("2026-12-31-school-lesson-push-enabled", add_school_lesson_push_enabled),
    ("2026-12-31-booking-grace", add_booking_grace),
    ("2026-12-31-normalize-lesson-push-default", normalize_lesson_push_default),
)


def validate_schema(connection):
    inspector = inspect(connection)
    for table in Base.metadata.sorted_tables:
        if not inspector.has_table(table.name):
            raise RuntimeError(f"Missing required table: {table.name}")
        columns = {c["name"] for c in inspector.get_columns(table.name)}
        missing = set(table.columns.keys()) - columns
        if missing:
            raise RuntimeError(f"Unsupported schema: {table.name} missing {', '.join(sorted(missing))}")
        connection.execute(table.select().limit(0)).close()


def upgrade_schema(connection):
    """Run on a caller-owned transaction. No nested commits or external I/O."""
    from app import models  # noqa: F401

    existing = set(inspect(connection).get_table_names())
    # Не создаём пустую школу поверх неполной рабочей схемы.
    required = {"users", "messages", "conversations", "assignments"}
    if existing & required and not required <= existing:
        raise RuntimeError("Incomplete UknowApp database: missing core tables")
    Base.metadata.create_all(bind=connection)
    # Historical migrations can read User ORM rows before the migration loop ends.
    upgrade_schedule_accounting(connection)
    # Older delivery migrations load Message ORM records before the new migration
    # at the end of the chain. Add this nullable field first, then the
    # versioned admin migration handles the remaining schema changes.
    if "sender_admin_id" not in {col["name"] for col in inspect(connection).get_columns("messages")}:
        connection.execute(text("ALTER TABLE messages ADD COLUMN sender_admin_id INTEGER REFERENCES admins(id)"))
    connection.execute(text(
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        "version VARCHAR(100) PRIMARY KEY, applied_at TIMESTAMP NOT NULL)"
    ))
    applied = set(connection.scalars(text("SELECT version FROM schema_migrations")))
    for version, migrate in MIGRATIONS:
        if version in applied:
            continue
        logger.info("Applying database migration %s", version)
        migrate(connection)
        applied_at = datetime.now(UTC)
        connection.execute(text(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (:version, :now)"
        ), {"version": version, "now": applied_at.isoformat(" ") if connection.dialect.name == "sqlite" else applied_at})
    validate_schema(connection)


def initialize_database():
    # SQLite requires foreign_keys=OFF outside any transaction when rebuilding a
    # referenced table to remove its historical UNIQUE(participant_id).
    if engine.dialect.name == "sqlite":
        with engine.connect() as connection:
            connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
            connection.commit()
            try:
                with connection.begin():
                    connection.exec_driver_sql("BEGIN IMMEDIATE")
                    upgrade_schema(connection)
                    violations = connection.exec_driver_sql("PRAGMA foreign_key_check").fetchall()
                    if violations:
                        raise RuntimeError(f"Foreign key violations during migration: {violations[:5]}")
            finally:
                connection.exec_driver_sql("PRAGMA foreign_keys=ON")
                connection.commit()
            violations = connection.exec_driver_sql("PRAGMA foreign_key_check").fetchall()
            if violations:
                raise RuntimeError(f"Foreign key violations after migration: {violations[:5]}")
    else:
        with engine.begin() as connection:
            connection.execute(text("SELECT pg_advisory_xact_lock(672612026)"))
            upgrade_schema(connection)
    from app.modules.auth.admin_accounts import sync_admin_accounts
    sync_admin_accounts(engine)
    cleanup_expired_records()
