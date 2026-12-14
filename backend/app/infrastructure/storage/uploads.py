"""Validation and local storage of uploaded attachments."""
import errno
import mimetypes
import os
import re
import uuid
from pathlib import Path

from fastapi import HTTPException, UploadFile

from app.infrastructure.storage.media import (
    MEDIA_DIR,
    attachment_dimensions,
    attachment_mime_type,
    attachment_size_error,
    panel_attachment_limit,
)

# Large multipart uploads are already spooled to disk by Starlette.
# Linux can copy between descriptors without passing each block through Python.
_KERNEL_COPY_MIN = 8 * 1024 ** 2
_COPY_CHUNK = 1024 * 1024
_UNSUPPORTED_SENDFILE = {errno.ENOSYS, errno.EINVAL, errno.EXDEV, errno.EOPNOTSUPP}


def _copy_upload(file, target, limit):
    source = file.file
    if file.size is not None and file.size >= _KERNEL_COPY_MIN and hasattr(os, "sendfile"):
        offset = source.tell()
        copied = 0
        try:
            source_fd = source.fileno()
            target_fd = target.fileno()
        except (OSError, AttributeError):
            source_fd = None
        if source_fd is not None:
            while copied <= limit:
                try:
                    count = os.sendfile(target_fd, source_fd, offset + copied,
                                        min(8 * _COPY_CHUNK, limit - copied + 1))
                except OSError as error:
                    if error.errno not in _UNSUPPORTED_SENDFILE:
                        raise
                    # Continue exactly where the successful kernel copies ended.
                    source.seek(offset + copied)
                    break
                if count == 0:
                    return copied
                copied += count
                if copied > limit:
                    raise HTTPException(status_code=413, detail=attachment_size_error(limit))
    while chunk := source.read(_COPY_CHUNK):
        if target.tell() + len(chunk) > limit:
            raise HTTPException(status_code=413, detail=attachment_size_error(limit))
        target.write(chunk)
    return target.tell()


def store_panel_attachment(file: UploadFile, conversation_id: int, *, personal: bool = False):
    """Проверить и сохранить вложение."""
    limit = panel_attachment_limit()
    if file.size is not None and file.size > limit:
        raise HTTPException(status_code=413, detail=attachment_size_error(limit))
    original_name = (file.filename or "attachment").replace("\\", "/").rsplit("/", 1)[-1]
    original_name = "".join(
        char for char in original_name
        if ord(char) >= 32 and char not in "\r\n"
    )[:180].strip() or "attachment"
    suffix = re.sub(r"[^A-Za-z0-9.]", "", Path(original_name).suffix)[:12]
    if not suffix:
        suffix = mimetypes.guess_extension(file.content_type or "") or ".bin"

    relative = (Path('personal') if personal else Path()) / str(conversation_id) / (uuid.uuid4().hex + suffix)
    target_path = (MEDIA_DIR / relative).resolve()
    root = MEDIA_DIR.resolve()
    if root not in target_path.parents:
        raise HTTPException(status_code=400, detail="Недопустимое имя файла")
    target_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with target_path.open("xb") as target:
            size = _copy_upload(file, target, limit)
        if not size:
            raise HTTPException(status_code=400, detail="Файл пустой")
    except BaseException:
        target_path.unlink(missing_ok=True)
        raise

    reported_mime_type = file.content_type or mimetypes.guess_type(original_name)[0]
    mime_type = attachment_mime_type(target_path, original_name, reported_mime_type)
    if mime_type == "image/gif":
        kind = "animation"
    elif mime_type in {"image/jpeg", "image/png", "image/webp", "image/bmp"}:
        kind = "photo"
    elif mime_type.startswith("video/"):
        kind = "video"
    elif mime_type.startswith("audio/"):
        kind = "voice" if mime_type in {"audio/ogg", "audio/opus"} else "audio"
    else:
        kind = "document"
    return size, original_name, relative, mime_type, kind


def uploaded_attachment_dimensions(relative: Path, mime_type: str) -> dict:
    # Called once at upload, before persisting the message; no frame generation.
    return attachment_dimensions(MEDIA_DIR / relative, mime_type, probe_video=True)
