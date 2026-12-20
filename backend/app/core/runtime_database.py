"""Auxiliary SQLite store. No business foreign keys or implicit cross-DB transaction."""
import logging

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.orm import DeclarativeBase, sessionmaker

from .config import ROOT_DIR

logger = logging.getLogger(__name__)
RUNTIME_DIR = ROOT_DIR / "data" / "runtime"
RUNTIME_PATH = RUNTIME_DIR / "runtime.db"


class RuntimeBase(DeclarativeBase):
    pass


# Создание Engine не открывает файл Runtime DB.
engine = create_engine("sqlite:///" + str(RUNTIME_PATH),
                       connect_args={"check_same_thread": False, "timeout": .25})


@event.listens_for(engine, "connect")
def configure(connection, _):
    cursor = connection.cursor()
    try:
        cursor.execute("PRAGMA busy_timeout=250")
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
    finally:
        cursor.close()


RuntimeSessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def initialize_runtime():
    from app import models  # noqa: F401
    RUNTIME_PATH.parent.mkdir(parents=True, exist_ok=True)
    RuntimeBase.metadata.create_all(engine)
    with engine.begin() as connection:
        connection.execute(text("BEGIN IMMEDIATE"))
        upgrade_push_history(connection)
        upgrade_push_device_label(connection)


def upgrade_push_history(connection):
    """Add recipient snapshots before deleting retired subscriptions."""
    columns = {column["name"] for column in inspect(connection).get_columns("push_jobs")}
    for name, kind in (("recipient_role", "VARCHAR(20)"), ("recipient_user_id", "INTEGER")):
        if name not in columns:
            connection.exec_driver_sql(f"ALTER TABLE push_jobs ADD COLUMN {name} {kind}")
    if not {"recipient_role", "recipient_user_id"} <= columns:
        connection.execute(text("""
            UPDATE push_jobs SET
                recipient_role = (SELECT role FROM push_subscriptions s
                    WHERE s.id = push_jobs.subscription_id AND s.revision = push_jobs.revision),
                recipient_user_id = (SELECT user_id FROM push_subscriptions s
                    WHERE s.id = push_jobs.subscription_id AND s.revision = push_jobs.revision)
            WHERE recipient_role IS NULL AND EXISTS (SELECT 1 FROM push_subscriptions s
                    WHERE s.id = push_jobs.subscription_id AND s.revision = push_jobs.revision)
        """))



def upgrade_push_device_label(connection):
    columns = {column["name"] for column in inspect(connection).get_columns("push_subscriptions")}
    if "device_label" not in columns:
        connection.exec_driver_sql("ALTER TABLE push_subscriptions ADD COLUMN device_label VARCHAR(100)")
