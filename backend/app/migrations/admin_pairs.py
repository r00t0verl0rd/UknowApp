from sqlalchemy import inspect


def upgrade(conn):
    name = "personal_conversations"
    if "peer_id" not in {c["name"] for c in inspect(conn).get_columns(name)}:
        conn.exec_driver_sql(
            "ALTER TABLE personal_conversations ADD COLUMN peer_id INTEGER REFERENCES users(id)"
        )
    conn.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_school_participant ON personal_conversations(participant_id) WHERE peer_id IS NULL"
    )
    conn.exec_driver_sql(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_pair ON personal_conversations(participant_id,peer_id)"
    )
    conn.exec_driver_sql("DROP INDEX IF EXISTS ix_personal_conversations_participant_id")
