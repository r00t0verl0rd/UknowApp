"""Track how a messenger ID was obtained without guessing historical provenance."""
from sqlalchemy import inspect, text


def upgrade_messenger_binding_source(connection):
    inspector = inspect(connection)
    if inspector.has_table("messenger_accounts") and "binding_source" not in {
        column["name"] for column in inspector.get_columns("messenger_accounts")
    }:
        connection.execute(text(
            "ALTER TABLE messenger_accounts ADD COLUMN binding_source VARCHAR(16) NOT NULL DEFAULT 'legacy'"
        ))
