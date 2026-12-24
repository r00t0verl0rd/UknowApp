"""Upgrade multi-administrator identities and private conversation ownership."""
from sqlalchemy import inspect, text

from app.infrastructure.storage.personal_counters import install_personal_triggers


def _column(connection, table, column, definition):
    if column not in {c["name"] for c in inspect(connection).get_columns(table)}:
        connection.execute(text(f"ALTER TABLE {table} ADD COLUMN {column} {definition}"))


def upgrade_admin_accounts(connection):
    dialect = connection.dialect.name
    if dialect not in {"sqlite", "postgresql"}:
        raise RuntimeError("Unsupported database dialect")
    fk = "INTEGER REFERENCES admins(id)"
    _column(connection, "panel_sessions", "admin_id", fk)
    _column(connection, "personal_messages", "sender_admin_id", fk)
    _column(connection, "messages", "sender_admin_id", fk)
    inspector = inspect(connection)
    unique = inspector.get_unique_constraints("personal_conversations")
    old_unique = [u for u in unique if u.get("column_names") == ["participant_id"]]
    old_indexes = [i for i in inspector.get_indexes("personal_conversations")
                   if i.get("unique") and i.get("column_names") == ["participant_id"]]
    if dialect == "sqlite" and (old_unique or old_indexes):
        # initialize_database disables FK enforcement for this one transactional
        # table rebuild, restoring it and verifying every FK immediately afterwards.
        connection.exec_driver_sql("""
            CREATE TABLE personal_conversations_new (
              id INTEGER PRIMARY KEY,
              participant_id INTEGER NOT NULL REFERENCES users(id),
              admin_id INTEGER REFERENCES admins(id),
              created_at DATETIME NOT NULL,
              admin_unread_count BIGINT NOT NULL DEFAULT 0,
              participant_unread_count BIGINT NOT NULL DEFAULT 0,
              last_message_at DATETIME
            )
        """)
        connection.exec_driver_sql("""
            INSERT INTO personal_conversations_new
            (id, participant_id, created_at, admin_unread_count,
             participant_unread_count, last_message_at)
            SELECT id, participant_id, created_at, admin_unread_count,
                   participant_unread_count, last_message_at
            FROM personal_conversations
        """)
        # Drop SQLite triggers before the old table disappears; otherwise
        # ALTER TABLE RENAME fails while compiling trigger references.
        for trigger in ("insert", "delete", "update", "move"):
            connection.exec_driver_sql(f"DROP TRIGGER IF EXISTS uknow_personal_stats_{trigger}")
        connection.exec_driver_sql("DROP TABLE personal_conversations")
        connection.exec_driver_sql("ALTER TABLE personal_conversations_new RENAME TO personal_conversations")
        install_personal_triggers(connection)
    else:
        _column(connection, "personal_conversations", "admin_id", fk)
        if dialect == "postgresql":
            for constraint in old_unique:
                name = constraint["name"]
                connection.exec_driver_sql(
                    "ALTER TABLE personal_conversations DROP CONSTRAINT " +
                    connection.dialect.identifier_preparer.quote(name))
            for index in old_indexes:
                connection.exec_driver_sql(
                    "DROP INDEX IF EXISTS " +
                    connection.dialect.identifier_preparer.quote(index["name"]))
    for table, field in (
        ("panel_sessions", "admin_id"),
        ("personal_messages", "sender_admin_id"),
        ("messages", "sender_admin_id"),
        ("personal_conversations", "admin_id"),
        ("personal_conversations", "participant_id"),
    ):
        connection.exec_driver_sql(
            f"CREATE INDEX IF NOT EXISTS ix_{table}_{field} ON {table} ({field})")
    connection.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_personal_conversation_admin_participant "
        "ON personal_conversations (admin_id, participant_id)")

def upgrade_admin_message_keys(connection):
    # Replace the legacy index on the shared technical sender.
    connection.exec_driver_sql("DROP INDEX IF EXISTS uq_messages_client_message_id")
    connection.exec_driver_sql(
        "CREATE UNIQUE INDEX uq_messages_client_message_id ON messages "
        "(conversation_id, sender_id, client_message_id) WHERE sender_role != 'admin'")
    connection.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_admin_client_message_id ON messages "
        "(conversation_id, sender_admin_id, client_message_id) WHERE sender_role = 'admin'")
