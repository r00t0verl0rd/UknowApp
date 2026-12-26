"""Administration: common."""

import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path, PurePosixPath
from typing import Annotated

from fastapi import Depends, HTTPException

from app.core.database import SessionLocal, engine
from app.infrastructure.storage.media import MEDIA_DIR
from app.modules.auth.service import require_admin

Admin = Annotated[str, Depends(require_admin)]

DATA_DIR = MEDIA_DIR.parent.resolve()
PENDING_RESTORE_NAME = ".uknowapp-restore-pending.json"
RESTORE_RESULT_NAME = ".uknowapp-restore-result.json"
RESTORE_STAGE_PREFIX = ".uknowapp-restore-stage-"
RESTORE_BACKUP_PREFIX = ".uknowapp-restore-backup-"
RESTORE_UPLOAD_LOCK = ".uknowapp-restore-upload.lock"
INTERNAL_PREFIX = ".uknowapp-"

MAX_ARCHIVE_ENTRIES = 100000
FULL_BACKUP_FORMAT = "uknowapp-full-backup-v2"


def get_db():
    with SessionLocal() as db:
        yield db

def database_path() -> Path:
    if engine.dialect.name != "sqlite" or not engine.url.database:
        raise HTTPException(status_code=501, detail="Резервное копирование доступно для SQLite")
    return Path(engine.url.database).resolve()


def database_relative_path(data_dir: Path | None = None) -> Path:
    root = (data_dir or DATA_DIR).resolve()
    try:
        relative = database_path().relative_to(root)
    except ValueError as exc:
        raise HTTPException(
            status_code=501,
            detail="Файл SQLite должен находиться внутри каталога data",
        ) from exc
    if not relative.parts or any(part.startswith(INTERNAL_PREFIX) for part in relative.parts):
        raise HTTPException(status_code=400, detail="Недопустимый путь к базе данных")
    return relative


def temporary_path(prefix: str, suffix: str, directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=directory)
    os.close(descriptor)
    return Path(name)


def remove_temp(path: str) -> None:
    Path(path).unlink(missing_ok=True)


def remove_path(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    elif path.is_dir():
        shutil.rmtree(path, ignore_errors=False)


def folder_size(path: Path) -> int:
    if not path.exists():
        return 0
    return sum(item.stat().st_size for item in path.rglob("*") if item.is_file())


def safe_relative(value: str) -> Path:
    if (
        not isinstance(value, str)
        or not value
        or "\\" in value
        or "\x00" in value
        or value.startswith("/")
        or value.endswith("/")
        or "//" in value
    ):
        raise HTTPException(status_code=400, detail="Архив содержит недопустимый путь")
    candidate = PurePosixPath(value)
    if candidate.is_absolute() or not candidate.parts or any(
        part in {"", ".", ".."} for part in candidate.parts
    ):
        raise HTTPException(status_code=400, detail="Архив содержит недопустимый путь")
    return Path(*candidate.parts)


def safe_data_entry(value: str) -> Path:
    relative = safe_relative(value)
    if len(relative.parts) < 2 or relative.parts[0] != "data":
        raise HTTPException(status_code=400, detail="В архиве обнаружен файл вне каталога data")
    if relative.parts[1].startswith(INTERNAL_PREFIX) or value != relative.as_posix():
        raise HTTPException(status_code=400, detail="Недопустимый путь файла данных")
    return Path(*relative.parts[1:])


def require_backup_space(directory: Path, required: int) -> None:
    # Оставляем место для БД и параллельных запросов.
    if shutil.disk_usage(directory).free < required + 256 * 1024 * 1024:
        raise HTTPException(status_code=507, detail="Недостаточно свободного места для резервной копии")


def hash_file(path: Path) -> tuple[int, str]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            size += len(chunk)
            digest.update(chunk)
    return size, digest.hexdigest()


ATTACHMENT_TYPES = {
    "photo", "video", "audio", "voice", "document", "animation", "sticker",
    "video_note", "animated_sticker", "video_sticker",
}


def media_reference_issues(database: Path, data_root: Path, failures: dict | None = None) -> list[dict]:
    """Inspect the immutable database snapshot, not the changing live database."""
    failures = failures or {}
    issues = []
    media_root = (data_root / "media").resolve()
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro&immutable=1", uri=True)) as connection:
        connection.row_factory = sqlite3.Row
        for table, schema_query in (
            ("messages", "PRAGMA table_info(messages)"),
            ("personal_messages", "PRAGMA table_info(personal_messages)"),
        ):
            columns = {row[1] for row in connection.execute(schema_query)}
            if "metadata_json" not in columns:
                continue
            # Explicit queries also support legacy tables without an ID column.
            query = {
                ("messages", True): "SELECT * FROM messages",
                ("messages", False): "SELECT rowid AS backup_rowid, * FROM messages",
                ("personal_messages", True): "SELECT * FROM personal_messages",
                ("personal_messages", False): "SELECT rowid AS backup_rowid, * FROM personal_messages",
            }[(table, "id" in columns)]
            for row in connection.execute(query):
                message_id = row["id"] if "id" in columns else row["backup_rowid"]
                raw = row["metadata_json"]
                content_type = row["content_type"] if "content_type" in columns else None
                status = row["delivery_status"] if "delivery_status" in columns else None
                reason = None
                relative = None
                try:
                    metadata = json.loads(raw or "{}")
                except (TypeError, ValueError):
                    metadata = None
                if not isinstance(metadata, dict):
                    # Personal messages have no content_type; malformed metadata
                    # may hide an attachment, so report uncertainty rather than zero.
                    if content_type in ATTACHMENT_TYPES or table == "personal_messages":
                        reason = "invalid_metadata"
                else:
                    media = metadata.get("media")
                    if (media is None and content_type not in ATTACHMENT_TYPES
                            and (status != "blocked_contact" or not any(key in metadata for key in ATTACHMENT_TYPES))):
                        continue
                    if isinstance(media, dict):
                        raw_path = media.get("local_path")
                        if isinstance(raw_path, str):
                            try:
                                safe_path = safe_relative(raw_path)
                                if safe_path.as_posix() != raw_path:
                                    raise ValueError("noncanonical path")
                                relative = "media/" + raw_path
                            except (HTTPException, ValueError):
                                reason = "unsafe_path"
                        if reason is None:
                            if media.get("archive_status") != "stored":
                                reason = "not_stored"
                            elif relative is None:
                                reason = "invalid_metadata"
                            else:
                                target = data_root / relative
                                try:
                                    size = media.get("file_size")
                                    failed_parent = next((part.as_posix() for part in (Path(relative), *Path(relative).parents)
                                                          if part.as_posix() in failures), None)
                                    if failed_parent is not None:
                                        reason = failures[failed_parent]
                                    elif media_root not in target.resolve().parents or target.is_symlink():
                                        reason = "unsafe_path"
                                    elif not target.is_file():
                                        reason = "missing_file"
                                    elif size is not None and (type(size) is not int or size < 0):
                                        reason = "invalid_metadata"
                                    elif size is not None and target.stat().st_size != size:
                                        reason = "size_mismatch"
                                    else:
                                        expected_hash = media.get("sha256")
                                        with target.open("rb") as source:
                                            source.read(1)
                                        if expected_hash is not None and hash_file(target)[1] != expected_hash:
                                            reason = "checksum_mismatch"
                                except (OSError, RuntimeError, ValueError):
                                    reason = "unreadable_file"
                    else:
                        reason = "blocked_contact" if status == "blocked_contact" else "invalid_metadata"
                if reason:
                    issues.append({
                        "table": table, "message_id": message_id,
                        "reason": reason, "path": relative,
                    })
    return issues


def count_missing_media_references(database: Path, data_root: Path) -> int:
    return len(media_reference_issues(database, data_root))


def validate_database(path: Path) -> None:
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as uploaded:
            integrity = uploaded.execute("PRAGMA integrity_check").fetchone()
            foreign_key_error = uploaded.execute("PRAGMA foreign_key_check").fetchone()
            tables = {
                row[0]
                for row in uploaded.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'",
                )
            }
    except sqlite3.Error as exc:
        raise HTTPException(
            status_code=400,
            detail="Не удалось прочитать базу данных в резервной копии",
        ) from exc
    if (
        not integrity
        or integrity[0] != "ok"
        or foreign_key_error is not None
        or not {"users", "messages", "conversations"}.issubset(tables)
    ):
        raise HTTPException(
            status_code=400,
            detail="Архив не содержит корректную базу данных UknowSchool",
        )
