"""Безопасное хранение медиафайлов."""

import contextlib
import hashlib
import json
import logging
import os
import shutil
import struct
import subprocess
from functools import lru_cache
from pathlib import Path

from fastapi import Request, Response
from fastapi.responses import FileResponse
from PIL import Image

from app.core.config import ROOT_DIR
from app.infrastructure.storage.image_types import (
    NATIVE_IMAGE_MIMES,
    detected_image_mime,
    image_mime_for_attachment,
)

logger = logging.getLogger(__name__)
MEDIA_DIR = ROOT_DIR / "data" / "media"

MAX_ATTACHMENT_BYTES = 888 * 1024 ** 2
ATTACHMENT_SIZE_ERROR = "Максимальный размер вложения — 888 МиБ"

TELEGRAM_ATTACHMENT_LIMITS = {"cloud": 20 * 1024 ** 2, "local": 888 * 1024 ** 2}
MAX_MESSENGER_ATTACHMENT_BYTES = MAX_ATTACHMENT_BYTES


def provider_attachment_limit(platform: str) -> int:
    if platform == "max":
        return MAX_MESSENGER_ATTACHMENT_BYTES
    if platform != "telegram":
        return MAX_ATTACHMENT_BYTES
    mode = os.getenv("TELEGRAM_API_MODE", "cloud")
    if mode not in TELEGRAM_ATTACHMENT_LIMITS:
        raise ValueError("invalid Telegram API mode")
    return TELEGRAM_ATTACHMENT_LIMITS[mode]


def panel_attachment_limit() -> int:
    # Uknow storage limits do not depend on optional external delivery.
    return MAX_ATTACHMENT_BYTES


def attachment_size_error(limit: int) -> str:
    return f"Максимальный размер вложения — {limit // 1024 ** 2} МиБ"

SAFE_MEDIA_TYPES = {
    "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp",
    "audio/mpeg", "audio/mp3", "audio/ogg", "audio/opus", "audio/wav", "audio/x-m4a",
    "audio/x-wav", "audio/mp4", "audio/aac", "audio/flac", "audio/webm",
    "video/mp4", "video/webm", "video/ogg", "video/quicktime",
    "application/pdf",
    "text/plain", "text/csv",
    "application/zip", "application/x-zip-compressed",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}


def safe_media_type(value: str | None) -> str:
    """Неизвестные типы файлов отдавать на скачивание."""
    normalized = (value or "").split(";", 1)[0].strip().lower()
    return normalized if normalized in SAFE_MEDIA_TYPES else "application/octet-stream"


def attachment_mime_type(path: Path, filename: str | None, reported: str | None) -> str:
    """Keep recognized conversion hints in metadata, never in the inline allowlist."""
    return image_mime_for_attachment(path, filename, reported) or safe_media_type(reported)


def media_content_disposition(kind: str | None, value: str | None) -> str:
    mime_type = safe_media_type(value)
    if kind in {"photo", "sticker"} and mime_type.startswith("image/") and mime_type != "image/svg+xml":
        return "inline"
    if kind == "animation" and mime_type == "image/gif":
        return "inline"
    if kind in {"voice", "audio"} and mime_type.startswith("audio/"):
        return "inline"
    if kind in {"video", "video_note", "animation", "video_sticker"} and mime_type.startswith("video/"):
        return "inline"
    return "attachment"


def video_preview_path(source: Path) -> Path:
    return source.with_name(source.name + ".preview-v1.jpg")


def image_preview_path(source: Path) -> Path:
    return source.with_name(source.name + ".image-preview-v1.png")


def decode_attachment_metadata(raw: str | None) -> dict:
    """Legacy or malformed metadata must not prevent a chat from opening."""
    try:
        metadata = json.loads(raw or "{}")
    except (ValueError, TypeError):
        return {"media": {"archive_status": "unavailable"}}
    if not isinstance(metadata, dict):
        return {"media": {"archive_status": "unavailable"}}
    if "media" in metadata and not isinstance(metadata["media"], dict):
        metadata["media"] = {"archive_status": "unavailable"}
    return metadata


def stored_media_path(media: dict, directory: Path | None = None) -> Path | None:
    """Resolve a readable, correctly sized attachment without following unsafe paths."""
    relative = media.get("local_path")
    if media.get("archive_status") != "stored" or not isinstance(relative, str) or not relative:
        return None
    try:
        root = (directory or MEDIA_DIR).resolve()
        candidate = root / relative
        target = candidate.resolve()
        if root not in target.parents or candidate.is_symlink() or not target.is_file():
            return None
        size = media.get("file_size")
        if size is not None and (type(size) is not int or size < 0 or target.stat().st_size != size):
            return None
        with target.open("rb") as source:
            source.read(1)
        return target
    except (OSError, RuntimeError, ValueError):
        return None


# Read headers only, never decode an original photo in history serialization.
# Bound the cache by file version so deleted/replaced media cannot reuse dimensions.
@lru_cache(maxsize=2048)
def _image_dimensions(path: Path, version: tuple):
    try:
        with Image.open(path) as image:
            width, height = image.size
            if image.getexif().get(274) in (5, 6, 7, 8):
                width, height = height, width
            return width, height
    except (OSError, ValueError, SyntaxError, TypeError, IndexError, OverflowError, RuntimeError,
            struct.error, Image.DecompressionBombError, Image.DecompressionBombWarning):
        # Optional metadata must never reject a valid upload or a history page.
        logger.debug("Could not read attachment dimensions", exc_info=True)
        return None


def attachment_dimensions(path: Path, mime_type: str, *, probe_video: bool = False) -> dict:
    """Return display dimensions without rendering or decoding video frames."""
    try:
        if mime_type.startswith("image/"):
            source = path
        elif mime_type.startswith("video/"):
            source = video_preview_path(path)
            if source.is_symlink() or not source.is_file() or source.stat().st_mtime_ns < path.stat().st_mtime_ns:
                if not probe_video:
                    return {}
                executable = shutil.which("ffprobe")
                if not executable:
                    return {}
                result = subprocess.run([
                    executable, "-v", "error", "-max_alloc", "67108864",
                    "-protocol_whitelist", "file",
                    "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,avi,mpeg,mpegts,flv",
                    "-probesize", "2097152", "-analyzeduration", "1000000",
                    "-select_streams", "V:0", "-show_entries",
                    "stream=width,height,sample_aspect_ratio:stream_side_data=rotation",
                    "-of", "json", str(path),
                ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=1.5, check=False)
                if result.returncode or len(result.stdout) > 65536:
                    return {}
                stream = json.loads(result.stdout)["streams"][0]
                width, height = int(stream["width"]), int(stream["height"])
                sar = stream.get("sample_aspect_ratio", "1:1").split(":")
                if len(sar) == 2 and sar[0].isdigit() and sar[1].isdigit() and int(sar[1]) > 0 and int(sar[0]) > 0:
                    width = round(width * int(sar[0]) / int(sar[1]))
                if any(abs(float(side.get("rotation", 0))) % 180 == 90 for side in stream.get("side_data_list", [])):
                    width, height = height, width
                return {"width": width, "height": height} if 0 < width <= 100000 and 0 < height <= 100000 else {}
        else:
            return {}
        stat = source.stat()
        size = _image_dimensions(source, (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
        if size and all(0 < value <= 100000 for value in size):
            return {"width": size[0], "height": size[1]}
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, subprocess.TimeoutExpired):
        pass
    return {}


def annotate_media_availability(metadata: dict, directory: Path | None = None) -> dict:
    media = metadata.get("media")
    if isinstance(media, dict):
        path = stored_media_path(media, directory)
        media["available"] = path is not None
        if path is not None:
            image_mime = image_mime_for_attachment(path, media.get("file_name"), media.get("mime_type"))
            if image_mime:
                media["mime_type"] = image_mime
            if not all(type(media.get(key)) is int and media[key] > 0 for key in ("width", "height")):
                media.update(attachment_dimensions(path, str(media.get("mime_type") or "")))
    return metadata


def delete_message_media(metadata_json: str | None) -> None:
    try:
        metadata = json.loads(metadata_json or "{}")
        media = metadata.get("media") if isinstance(metadata, dict) else None
        relative = media.get("local_path") if isinstance(media, dict) else None
        if not isinstance(relative, str) or not relative:
            return
        root = MEDIA_DIR.resolve()
        target = (root / relative).resolve()
        if root not in target.parents:
            logger.warning("Skipping unsafe media path during cleanup")
            return
        target.unlink(missing_ok=True)
        video_preview_path(target).unlink(missing_ok=True)
        image_preview_path(target).unlink(missing_ok=True)
        with contextlib.suppress(OSError):
            target.parent.rmdir()
    except (OSError, ValueError, RuntimeError):
    # RuntimeError также возникает при цикле символических ссылок.
        logger.exception("Could not delete archived message media")

def attachment_response(request: Request, path: Path, media: dict, *, download: bool = False) -> Response:
    """Revalidate only after the caller has checked current chat access."""
    stat = path.stat()
    actual = detected_image_mime(path)
    native = actual if actual in NATIVE_IMAGE_MIMES else None
    mime_type = safe_media_type(actual or media.get("mime_type"))
    disposition = "inline" if native else media_content_disposition(media.get("kind"), mime_type)
    # A corrected MIME/disposition must not revalidate an old octet-stream
    # response under the same ETag.
    version = f"{path.name}:{stat.st_ino}:{stat.st_size}:{stat.st_mtime_ns}:{stat.st_ctime_ns}:{mime_type}:{disposition}:{download}"
    etag = '"' + hashlib.sha256(version.encode()).hexdigest() + '"'
    headers = {"ETag": etag, "Cache-Control": "private, no-cache", "Vary": "Cookie",
               "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox"}
    validators = request.headers.get("if-none-match", "").split(",")
    if any(value.strip().removeprefix("W/") in {etag, "*"} for value in validators):
        return Response(status_code=304, headers=headers)
    response = FileResponse(path, stat_result=stat, headers=headers,
                            media_type=mime_type,
                            filename=media.get("file_name") or path.name,
                            content_disposition_type="attachment" if download else disposition)
    # Native Range handling, including Safari's two-byte probes and suffix
    # requests for MP4 metadata, stays with Starlette. Start sending small
    # chunks immediately; do not wait for a large block before the first frame.
    if mime_type.startswith(("audio/", "video/")) and not download:
        response.chunk_size = 64 * 1024
    return response
