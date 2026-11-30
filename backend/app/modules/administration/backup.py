"""Administration: backup."""

import json
import os
import shutil
import sqlite3
import tempfile
import zipfile
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask

from . import common
from .common import Admin

router = APIRouter()


def _create_database_snapshot(destination: Path) -> None:
    database = common.database_path()
    if not database.is_file():
        raise HTTPException(status_code=404, detail="Файл базы данных не найден")
    common.require_backup_space(destination.parent, database.stat().st_size)
    try:
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as source, closing(sqlite3.connect(destination)) as target:
            source.backup(target)
            target.execute("PRAGMA journal_mode=DELETE")
    except sqlite3.Error as exc:
        raise HTTPException(400, "Не удалось создать корректный снимок SQLite") from exc
    common.validate_database(destination)


def _iter_data_files(data_dir: Path, database: Path, failures: dict):
    root = data_dir.resolve()
    database = database.resolve()
    sidecars = {
        Path(str(database) + "-wal"),
        Path(str(database) + "-shm"),
        Path(str(database) + "-journal"),
    }
    def walk_error(error):
        relative = Path(error.filename).relative_to(root).as_posix()
        if relative == "media" or relative.startswith("media/"):
            failures[relative] = "unreadable_file"
        else:
            raise error

    for current, directory_names, file_names in os.walk(root, topdown=True, followlinks=False, onerror=walk_error):
        current_path = Path(current)
        if current_path == root:
            directory_names[:] = [
                name for name in directory_names
                if not name.startswith(common.INTERNAL_PREFIX) and name != "runtime"
            ]
        for name in tuple(directory_names):
            candidate = current_path / name
            if candidate.is_symlink():
                relative = candidate.relative_to(root).as_posix()
                if relative == "media" or relative.startswith("media/"):
                    failures[relative] = "unsafe_path"
                    directory_names.remove(name)
                    continue
                raise HTTPException(
                    status_code=400,
                    detail="В каталоге data обнаружена символическая ссылка; перенесите её содержимое в обычный файл или каталог",
                )
        for name in file_names:
            source = current_path / name
            if name.startswith(common.INTERNAL_PREFIX):
                continue
            if source.is_symlink():
                relative = source.relative_to(root).as_posix()
                if relative.startswith("media/"):
                    failures[relative] = "unsafe_path"
                    continue
                raise HTTPException(
                    status_code=400,
                    detail="В каталоге data обнаружена символическая ссылка; перенесите её содержимое в обычный файл или каталог",
                )
            relative = source.relative_to(root)
            if relative.parts[0] == "media":
                # Let the staging step report vanished/unreadable files.
                yield source, relative
            elif source.is_file() and source.resolve() != database and source.resolve() not in sidecars:
                yield source, relative


def _build_full_backup(archive_path: Path, staging_root: Path) -> dict:
    data_dir = common.DATA_DIR.resolve()
    database = common.database_path()
    database_relative = common.database_relative_path(data_dir)
    if not data_dir.is_dir():
        raise HTTPException(status_code=404, detail="Каталог data не найден")

    staged_data = staging_root / "data"
    staged_data.mkdir(parents=True)
    # The database is the authoritative point-in-time snapshot (including WAL).
    staged_database = staged_data / database_relative
    staged_database.parent.mkdir(parents=True, exist_ok=True)
    _create_database_snapshot(staged_database)

    failures = {}
    for source, relative in _iter_data_files(data_dir, database, failures):
        target = staged_data / relative
        optional = relative.parts[0] == "media"
        try:
            if optional and (source.is_symlink() or not source.is_file()):
                raise FileNotFoundError(source)
            target.parent.mkdir(parents=True, exist_ok=True)
            before = source.stat()
            common.require_backup_space(target.parent, before.st_size)
            shutil.copy2(source, target)
            if optional:
                after = source.stat()
                if (before.st_size, before.st_mtime_ns, before.st_ino) != (
                    after.st_size, after.st_mtime_ns, after.st_ino
                ) or target.stat().st_size != before.st_size:
                    failures[relative.as_posix()] = "changed_during_copy"
                    target.unlink(missing_ok=True)
        except (OSError, HTTPException) as exc:
            if not optional:
                raise
            failures[relative.as_posix()] = (
                "missing_file" if isinstance(exc, FileNotFoundError) else "unreadable_file"
            )
            target.unlink(missing_ok=True)

    # Снимок SQLite создаём штатным API, не копируем активный WAL-файл.
    runtime_path = data_dir / "runtime" / "runtime.db"
    if runtime_path.is_file():
        destination = staged_data / "runtime" / "runtime.db"
        destination.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(runtime_path.as_uri() + "?mode=ro", uri=True)) as source, closing(sqlite3.connect(destination)) as target:
            source.backup(target)
            target.execute("PRAGMA journal_mode=DELETE")

    # Exclude files that disagree with the snapshot's declared size/checksum.
    issues = common.media_reference_issues(staged_database, staged_data, failures)
    for issue in issues:
        if issue["path"] and issue["reason"] in {"size_mismatch", "checksum_mismatch", "unreadable_file"}:
            relative = issue["path"]
            failures[relative] = issue["reason"]
            (staged_data / relative).unlink(missing_ok=True)

    file_records = []
    staged_files = sorted(path for path in staged_data.rglob("*") if path.is_file())
    for path in staged_files:
        relative = path.relative_to(staged_data).as_posix()
        try:
            size, checksum = common.hash_file(path)
        except OSError:
            if not relative.startswith("media/"):
                raise
            failures[relative] = "unreadable_file"
            path.unlink(missing_ok=True)
            continue
        file_records.append({
            "path": "data/" + relative,
            "size": size,
            "sha256": checksum,
        })

    # ZIP output errors remain fatal; a single unreadable staged media file
    # instead causes a fresh ZIP without that entry, never a partial ZIP member.
    while True:
        issues = common.media_reference_issues(staged_database, staged_data, failures)
        referenced_paths = {issue["path"] for issue in issues}
        issues.extend({
            "table": None, "message_id": None, "reason": reason, "path": path,
        } for path, reason in sorted(failures.items()) if path not in referenced_paths)
        total_unpacked = sum(item["size"] for item in file_records)
        manifest = {
            "format": common.FULL_BACKUP_FORMAT,
            "format_version": 2,
            "app_version": "0.1.0",
            "created_at": datetime.now(UTC).isoformat(),
            "database_path": database_relative.as_posix(),
            "files": file_records,
            "file_count": len(file_records),
            "unpacked_bytes": total_unpacked,
            "missing_media_references": sum(item["table"] is not None for item in issues),
            "skipped_media_count": len(issues),
            "skipped_media": issues,
            "media_incomplete": bool(issues),
        }
        manifest_json = json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(manifest_json) > 64 * 1024 * 1024:
            raise HTTPException(413, detail="Слишком большой служебный manifest.json")
        # Prefer discarding optional media over failing the database export.
        try:
            if len(file_records) > common.MAX_ARCHIVE_ENTRIES:
                raise HTTPException(413, detail="В каталоге data слишком много файлов")
            common.require_backup_space(archive_path.parent, total_unpacked + len(manifest_json))
        except HTTPException as exc:
            optional = [item for item in file_records if item["path"].startswith("data/media/")]
            if not optional or exc.status_code not in {413, 507}:
                raise
            record = max(optional, key=lambda item: item["size"])
            relative = record["path"].removeprefix("data/")
            failures[relative] = "archive_limit" if exc.status_code == 413 else "insufficient_space"
            (staged_data / relative).unlink(missing_ok=True)
            file_records.remove(record)
            continue

        skipped_record = None
        with zipfile.ZipFile(
            archive_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1,
        ) as archive:
            for record in file_records:
                relative = record["path"].removeprefix("data/")
                path = staged_data / relative
                optional = relative.startswith("media/")
                try:
                    archive.write(path, record["path"], compress_type=(
                        zipfile.ZIP_STORED if optional else zipfile.ZIP_DEFLATED
                    ))
                except OSError:
                    if not optional:
                        raise
                    skipped_record = record
                    break
            if skipped_record is None:
                archive.writestr("manifest.json", manifest_json)
        if skipped_record is None:
            return manifest
        relative = skipped_record["path"].removeprefix("data/")
        failures[relative] = "archive_read_failed"
        (staged_data / relative).unlink(missing_ok=True)
        file_records.remove(skipped_record)
        archive_path.unlink(missing_ok=True)


def _add_media_files(archive: zipfile.ZipFile) -> int:
    count = 0
    if not common.MEDIA_DIR.exists():
        return count
    media_root = common.MEDIA_DIR.resolve()
    for path in common.MEDIA_DIR.rglob("*"):
        if not path.is_file():
            continue
        resolved = path.resolve()
        if media_root not in resolved.parents:
            continue
        archive.write(resolved, "media/" + resolved.relative_to(media_root).as_posix())
        count += 1
    return count


@router.get("/database")
def download_database(_: Admin):
    database = common.database_path()
    if not database.is_file():
        raise HTTPException(status_code=404, detail="Файл базы данных не найден")
    backup_path = common.temporary_path(".uknowapp-db-", ".sqlite3", common.DATA_DIR)
    try:
        _create_database_snapshot(backup_path)
        return FileResponse(
            backup_path,
            media_type="application/vnd.sqlite3",
            filename="uknowapp-backup.sqlite3",
            background=BackgroundTask(common.remove_temp, str(backup_path)),
        )
    except Exception:
        backup_path.unlink(missing_ok=True)
        raise


@router.get("/full")
def download_full_backup(_: Admin):
    common.database_path()  # ZIP contains SQLite; PostgreSQL requires pg_dump.
    data_dir = common.DATA_DIR.resolve()
    if (data_dir / common.PENDING_RESTORE_NAME).exists():
        raise HTTPException(
            status_code=409,
            detail="Уже подготовлено восстановление. Перезапустите backend для его применения.",
        )
    staging_root = Path(tempfile.mkdtemp(prefix=".uknowapp-backup-", dir=data_dir))
    archive_path = staging_root / "uknowapp-full-backup.zip"
    try:
        manifest = _build_full_backup(archive_path, staging_root)
        return FileResponse(
            archive_path,
            media_type="application/zip",
            filename="uknowapp-full-backup.zip",
            headers={"X-Skipped-Media-Count": str(manifest["skipped_media_count"])},
            background=BackgroundTask(shutil.rmtree, str(staging_root), ignore_errors=True),
        )
    except Exception:
        shutil.rmtree(staging_root, ignore_errors=True)
        raise


@router.get("/media")
def download_media_archive(_: Admin):
    archive_path = common.temporary_path(".uknowapp-media-", ".zip", common.DATA_DIR)
    try:
        with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("manifest.json", json.dumps({
                "format": "uknowapp-media-v1",
                "created_at": datetime.now(UTC).isoformat(),
            }, ensure_ascii=False))
            _add_media_files(archive)
        return FileResponse(
            archive_path,
            media_type="application/zip",
            filename="uknowapp-media.zip",
            background=BackgroundTask(common.remove_temp, str(archive_path)),
        )
    except Exception:
        archive_path.unlink(missing_ok=True)
        raise
