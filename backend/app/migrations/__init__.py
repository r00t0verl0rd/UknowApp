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

from .admin_pairs import upgrade as upgrade_pairs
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

# Не меняйте старые ID миграций; новые добавляйте в конец.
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
    ("2026-12-01-administrators", lambda conn: Base.metadata.tables["administrators"].create(conn, checkfirst=True)),
    ("2026-12-02-scheduling", lambda conn: Base.metadata.create_all(conn, checkfirst=True)),
    ("2026-12-03-admin-pairs", upgrade_pairs),
    ("2026-12-04-admin-inbox", lambda conn: Base.metadata.tables["admin_inbox"].create(conn,checkfirst=True)),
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
    # Одна транзакция объединяет DDL и отметки миграций.
    # Advisory lock не допускает одновременный запуск Core в PostgreSQL.
    with engine.begin() as connection:
        if connection.dialect.name == "sqlite":
            connection.exec_driver_sql("BEGIN IMMEDIATE")
        elif connection.dialect.name == "postgresql":
            connection.execute(text("SELECT pg_advisory_xact_lock(672612026)"))
        upgrade_schema(connection)
    cleanup_expired_records()
