"""Offline SQLite -> PostgreSQL transfer. Never changes the source database."""
import argparse
import hashlib
import json
import os
import sqlite3
import sys
from contextlib import closing
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    MetaData,
    String,
    Table,
    create_engine,
    func,
    inspect,
    select,
    text,
)
from sqlalchemy.engine import make_url

from app import models
from app.core.database import Base
from app.migrations import MIGRATIONS, upgrade_schema

BATCH = 500
MODULUS = 1 << 256
ID_FLOOR = 1_000_000_000


class MigrationError(RuntimeError):
    pass


def fail(message):
    raise MigrationError(message)


def sqlite_engine(path):
    # Creator bypasses app engine configuration: no WAL/synchronous changes on source.
    return create_engine("sqlite://", creator=lambda: sqlite3.connect(
        path.resolve().as_uri() + "?mode=ro", uri=True))


def snapshot(source, backup):
    source, backup = Path(source), Path(backup)
    if not source.is_file() or source.resolve() == backup.resolve():
        fail("Source must exist and backup must be a different file")
    # Exclusive creation; never replace an existing backup.
    fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    try:
        with (
            closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as src,
            closing(sqlite3.connect(backup)) as dst,
        ):
            src.backup(dst)
            dst.execute("PRAGMA journal_mode=DELETE")
            if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                fail("Snapshot integrity check failed")
            if dst.execute("PRAGMA foreign_key_check").fetchone():
                fail("Snapshot contains broken foreign keys")
    except BaseException:
        backup.unlink(missing_ok=True)
        raise


def transfer_tables(source):
    metadata = MetaData()
    history = Table("schema_migrations", metadata, Column("version", String(100), primary_key=True),
                    Column("applied_at", DateTime(), nullable=False))
    tables = [*Base.metadata.sorted_tables, history]
    inspector = inspect(source)
    names = set(inspector.get_table_names())
    if "alembic_version" in names:
        # Legacy migration history is preserved, not silently discarded.
        tables.append(Table("alembic_version", metadata,
                            Column("version_num", String(32), primary_key=True)))
    expected = {t.name for t in tables}
    if names != expected:
        fail("Unexpected/missing source tables: " + ", ".join(sorted(names ^ expected)))
    for table in tables:
        actual = {c["name"] for c in inspector.get_columns(table.name)}
        if actual != set(table.columns.keys()):
            fail("Unexpected/missing columns in " + table.name)
        if not table.primary_key.columns:
            fail("Table has no primary key: " + table.name)
        for col in table.columns:
            if isinstance(col.type, Boolean) and source.scalar(select(func.count()).select_from(table).where(
                    col.is_not(None), col.not_in([False, True]))):
                fail("Invalid SQLite boolean in " + table.name + "." + col.name)
    applied = set(source.scalars(select(history.c.version)))
    if not {v for v, _ in MIGRATIONS} <= applied:
        fail("Source schema is outdated; upgrade it normally before migration")
    return tables


def normalize(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=UTC)
        return ["datetime", value.astimezone(UTC).isoformat()]
    if isinstance(value, date):
        return ["date", value.isoformat()]
    if isinstance(value, Decimal):
        return ["decimal", str(value.normalize())]
    if isinstance(value, bytes):
        return ["bytes", value.hex()]
    if isinstance(value, dict):
        return {key: normalize(val) for key, val in value.items()}
    if isinstance(value, (tuple, list)):
        return [normalize(val) for val in value]
    return value


def fingerprint(connection, table):
    """Streaming, order-independent full-row digest, including all columns.
    Count + modular SHA-256 sum + XOR avoids ordering/collation differences.
    No row contents are included in output.
    """
    count = total = xor = 0
    with connection.execute(select(table).execution_options(stream_results=True)) as result:
        for batch in result.partitions(BATCH):
            for row in batch:
                payload = json.dumps([normalize(v) for v in row], ensure_ascii=False,
                                     sort_keys=True, allow_nan=False, separators=(",", ":"))
                number = int.from_bytes(hashlib.sha256(payload.encode()).digest(), "big")
                count += 1
                total = (total + number) % MODULUS
                xor ^= number
    return count, f"{total:064x}", f"{xor:064x}"


def insert_rows(source, target, table):
    with source.execute(select(table)).mappings() as rows:
        for batch in rows.partitions(BATCH):
            values = []
            for row in batch:
                record = dict(row)
                for col in table.columns:
                    val = record[col.name]
                    if isinstance(col.type, DateTime) and isinstance(val, datetime):
                        val = val.replace(tzinfo=UTC) if val.tzinfo is None else val.astimezone(UTC)
                        record[col.name] = val if col.type.timezone else val.replace(tzinfo=None)
                values.append(record)
            target.execute(table.insert(), values)


def verify_rows(source, target, tables):
    inspector = inspect(target)
    if set(inspector.get_table_names()) != {t.name for t in tables}:
        fail("Target tables do not match source")
    report = {}
    for table in tables:
        if {c["name"] for c in inspector.get_columns(table.name)} != set(table.columns.keys()):
            fail("Target columns do not match: " + table.name)
        before, after = fingerprint(source, table), fingerprint(target, table)
        if before != after:
            fail("Row count or content mismatch: " + table.name)
        report[table.name] = before[0]
    return report


def reseed(source, target, tables, *, verify_only=False):
    # SQLite AUTOINCREMENT and Uknow's durable ID fences may exceed MAX(id).
    has_seq = source.scalar(text("SELECT count(*) FROM sqlite_master WHERE name='sqlite_sequence'"))
    sqlite_high = dict(source.execute(text("SELECT name, seq FROM sqlite_sequence")).all()) if has_seq else {}
    message_high = dict(source.execute(select(models.MessageIdCounter.table_name,
                                              models.MessageIdCounter.last_id)).all())
    personal_high = source.scalar(select(func.max(models.PersonalChatCounter.last_id))) or 0
    for table in tables:
        pk = list(table.primary_key.columns)
        if len(pk) != 1:
            continue
        col = pk[0]
        seq = target.scalar(text("SELECT pg_get_serial_sequence(:table, :col)"),
                            {"table": table.name, "col": col.name})
        if not seq:
            continue
        largest = source.scalar(select(func.max(col))) or 0
        high = max(largest, sqlite_high.get(table.name, 0))
        if table.name in ("messages", "personal_messages"):
            high = max(high, message_high.get(table.name, 0), ID_FLOOR - 1)
        if table.name == "personal_conversations":
            high = max(high, personal_high, ID_FLOOR - 1)
        if not verify_only:
            # New sequences are created in the same transaction, on a fresh target.
            target.execute(text("SELECT setval(CAST(:seq AS regclass), :next_id, false)"),
                           {"seq": seq, "next_id": high + 1})
        # Obtain safely quoted sequence identifier from the PostgreSQL catalog.
        qualified = target.scalar(text("""
            SELECT format('%I.%I', n.nspname, c.relname)
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE c.oid=CAST(:seq AS regclass)
        """), {"seq": seq})
        last, called = target.exec_driver_sql(
            f"SELECT last_value, is_called FROM {qualified}").one()  # nosec B608
        increment, maximum = target.execute(text("""
            SELECT seqincrement, seqmax FROM pg_sequence WHERE seqrelid=CAST(:seq AS regclass)
        """), {"seq": seq}).one()
        next_id = last + increment if called else last
        if increment <= 0 or not high < next_id <= maximum:
            fail("Unsafe sequence for " + table.name)


def verify_triggers(target):
    enabled = dict(target.execute(text("""
        SELECT tgname, tgenabled FROM pg_trigger
        WHERE (tgrelid='public.messages'::regclass AND tgname='uknow_message_stats')
           OR (tgrelid='public.personal_messages'::regclass AND tgname='uknow_personal_stats')
    """)).all())
    if any(enabled.get(name) not in ("O", "A") for name in
           ("uknow_message_stats", "uknow_personal_stats")):
        fail("Required message triggers are missing or disabled")


def migrate(source_path, target_url, *, verify_only=False):
    """Copy or verify an offline source; PostgreSQL target must be dedicated.
    Copy creates the schema and data in one PostgreSQL transaction.
    """
    source_path = Path(source_path)
    if not source_path.is_file():
        fail("Source SQLite file does not exist")
    url = make_url(target_url)
    if url.get_backend_name() != "postgresql":
        fail("Target must be PostgreSQL")
    src_engine = sqlite_engine(source_path)
    dst_engine = create_engine(url, hide_parameters=True)
    try:
        with src_engine.connect() as source, dst_engine.begin() as target:
            source.exec_driver_sql("BEGIN")
            if source.exec_driver_sql("PRAGMA integrity_check").all() != [("ok",)]:
                fail("Source integrity check failed")
            if source.exec_driver_sql("PRAGMA foreign_key_check").first():
                fail("Source contains broken foreign keys")
            tables = transfer_tables(source)
            target.exec_driver_sql("SET LOCAL search_path TO public")
            target.exec_driver_sql("SET LOCAL TIME ZONE 'UTC'")
            target.execute(text("SELECT pg_advisory_xact_lock(672612026)"))
            if not verify_only:
                if inspect(target).get_table_names() or inspect(target).get_view_names():
                    fail("Target is not empty; refusing to overwrite data")
                upgrade_schema(target)
                # Historical migrations add transport columns even on a fresh install.
                # Core normally removes them during runtime_split; no production Runtime
                # access is needed here because the newly created target contains no jobs.
                for name in ("connector_deliveries", "connector_deletions"):
                    if target.scalar(select(func.count()).select_from(Base.metadata.tables[name])):
                        fail("New transport table is not empty: " + name)
                    columns = {c["name"] for c in inspect(target).get_columns(name)}
                    for col in ("published_at", "broker_seq"):
                        if col in columns:
                            target.exec_driver_sql(f"ALTER TABLE {name} DROP COLUMN {col}")
                if "alembic_version" in {t.name for t in tables}:
                    next(t for t in tables if t.name == "alembic_version").create(target)
                # Keep the source's actual migration history.
                target.execute(text("DELETE FROM schema_migrations"))
                # Disable only application triggers on the new target. FK triggers remain active.
                for table in tables:
                    if target.scalar(select(func.count()).select_from(table)):
                        fail("New target unexpectedly contains rows: " + table.name)
                    name = target.dialect.identifier_preparer.quote(table.name)
                    target.exec_driver_sql(f"ALTER TABLE {name} DISABLE TRIGGER USER")  # nosec B608
                for table in tables:
                    insert_rows(source, target, table)
                for table in tables:
                    name = target.dialect.identifier_preparer.quote(table.name)
                    target.exec_driver_sql(f"ALTER TABLE {name} ENABLE TRIGGER USER")  # nosec B608
                reseed(source, target, tables)
            report = verify_rows(source, target, tables)
            if verify_only:
                reseed(source, target, tables, verify_only=True)
            verify_triggers(target)
        return report
    finally:
        src_engine.dispose()
        dst_engine.dispose()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("copy", "verify"))
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--backup", type=Path)
    parser.add_argument("--offline", action="store_true", help="Confirm all application writers are stopped")
    args = parser.parse_args()
    target = os.environ.get("UKNOWAPP_MIGRATION_TARGET")
    if not args.offline or not target or (args.mode == "copy" and not args.backup):
        parser.error("--offline and UKNOWAPP_MIGRATION_TARGET are required; copy also needs --backup")
    try:
        if args.mode == "copy":
            snapshot(args.source, args.backup)
            report = migrate(args.backup, target)
        else:
            report = migrate(args.source, target, verify_only=True)
        print(json.dumps({"verified": True, "tables": report}, sort_keys=True))
    except MigrationError as exc:
        print("Migration refused: " + str(exc), file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001 - CLI boundary; redact connection details
        print("Migration failed: " + type(exc).__name__, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
