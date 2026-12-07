"""Persist logical attachment groups without changing individual delivery jobs."""
from datetime import timedelta, timezone
import hashlib
import re
from zipfile import ZIP_STORED, ZipFile

from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy import select

from app.infrastructure.storage.media import decode_attachment_metadata, stored_media_path

MAX_GROUP_FILES = 13
_GROUP_ID = re.compile(r"ag:([0-9a-f]{32}):([0-9]{2})")


def attachment_group_metadata(client_id, conversation_id, sender_id, sender_role):
    if not client_id or not client_id.startswith("ag:"):
        return {}
    match = _GROUP_ID.fullmatch(client_id)
    if not match or int(match[2]) >= MAX_GROUP_FILES:
        raise HTTPException(status_code=400, detail="Некорректная группа вложений")
    key = hashlib.sha256(f"{conversation_id}:{sender_id}:{sender_role}:{match[1]}".encode()).hexdigest()
    return {"attachment_group": {"id": key, "index": int(match[2])}}


class _ZipSink:
    """Non-seekable output; zipfile uses data descriptors instead of seeking."""
    def __init__(self):
        self.chunks = []

    def write(self, data):
        if data:
            self.chunks.append(data)
        return len(data)

    def flush(self):
        pass

    def drain(self):
        chunks, self.chunks = self.chunks, []
        yield from chunks


def iter_zip(files):
    sink = _ZipSink()
    with ZipFile(sink, "w", compression=ZIP_STORED, allowZip64=True) as archive:
        for index, path, original_name in files:
            name = original_name.replace("\\", "/").rsplit("/", 1)[-1]
            name = "".join(char for char in name if ord(char) >= 32 and char not in '<>:"|?*').rstrip(" .") or "attachment"
            # Prefix both preserves ordering and prevents collisions.
            with path.open("rb") as source, archive.open(f"{index + 1:02d}_{name}", "w", force_zip64=True) as member:
                while chunk := source.read(1024 * 1024):
                    member.write(chunk)
                    yield from sink.drain()
            yield from sink.drain()
    yield from sink.drain()


def attachment_archive_name(created_at, tz_offset=0):
    # Match the browser's local timestamp, not the server's wall clock.
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    local = created_at.astimezone(timezone(timedelta(minutes=tz_offset)))
    return f"Attachments ({local:%d.%m, %H:%M}).zip"


def group_zip_response(db, row, model, tz_offset=0):
    """Call only after checking access to row.conversation_id."""
    match = _GROUP_ID.fullmatch(row.client_message_id or "")
    group = decode_attachment_metadata(row.metadata_json).get("attachment_group")
    if not match or not isinstance(group, dict) or not group.get("id"):
        raise HTTPException(status_code=404, detail="Группа вложений не найдена")
    ids = [f"ag:{match[1]}:{index:02d}" for index in range(MAX_GROUP_FILES)]
    rows = db.scalars(select(model).where(
        model.conversation_id == row.conversation_id,
        model.sender_id == row.sender_id,
        model.sender_role == row.sender_role,
        model.client_message_id.in_(ids),
    )).all()
    files = []
    for item in rows:
        metadata = decode_attachment_metadata(item.metadata_json)
        part = metadata.get("attachment_group") or {}
        if not isinstance(part, dict) or part.get("id") != group.get("id"):
            continue
        media = metadata.get("media") or {}
        path = stored_media_path(media)
        if path is None:
            raise HTTPException(status_code=404, detail="Одно из вложений недоступно")
        files.append((part["index"], path, media.get("file_name") or "attachment"))
    if not files:
        raise HTTPException(status_code=404, detail="Группа вложений не найдена")
    files.sort(key=lambda item: item[0])
    filename = attachment_archive_name(row.created_at, tz_offset)
    db.rollback()
    return StreamingResponse(iter_zip(files), media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="{filename}"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    })
