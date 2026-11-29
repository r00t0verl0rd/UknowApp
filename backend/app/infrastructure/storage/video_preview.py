"""Small, lazy, disposable video posters. No background scan or video transcoding."""
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import time
from collections import OrderedDict
from pathlib import Path

from fastapi import Request, Response

from .media import attachment_response, video_preview_path

logger = logging.getLogger(__name__)
_GENERATOR = threading.Lock()
_FAILURES = OrderedDict()
_FAILURE_TTL = 300
_MAX_FAILURES = 256
_MAX_JPEG_BYTES = 256 * 1024


def _version(path: Path):
    stat = path.stat()
    return (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


def _cached(source, poster):
    return not poster.is_symlink() and poster.is_file() and poster.stat().st_size > 0 and (
        poster.stat().st_mtime_ns >= source.stat().st_mtime_ns
    )


def _frame(executable, source, seek):
    # Only local, self-contained video containers. No playlists, remote protocols
    # or external references. Decode one frame with one thread and a strict timeout.
    command = [
        executable, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-max_alloc", "67108864", "-threads", "1", "-filter_threads", "1",
        "-protocol_whitelist", "file",
        "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,avi,mpeg,mpegts,flv",
        "-probesize", "2097152", "-analyzeduration", "2000000",
        "-ss", seek, "-i", str(source),
        "-map", "0:V:0", "-an", "-sn", "-dn",
        "-frames:v", "1", "-vf", "scale=320:320:force_original_aspect_ratio=decrease",
        "-c:v", "mjpeg", "-threads", "1", "-q:v", "5", "-f", "image2pipe", "pipe:1",
    ]
    try:
        result = subprocess.run(  # noqa: S603 - fixed executable/options, validated local path, no shell
            command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4, check=False,
        )
    except subprocess.TimeoutExpired:
        return None
    data = result.stdout
    if result.returncode == 0 and 4 <= len(data) <= _MAX_JPEG_BYTES and data.startswith(b"\xff\xd8") and data.endswith(b"\xff\xd9"):
        return data
    return None


def _generate(source, poster, version):
    executable = shutil.which("ffmpeg")
    if not executable:
        return False
    # Seek past the first frame; short clips may require the zero-second fallback.
    data = _frame(executable, source, "0.8") or _frame(executable, source, "0")
    if not data or _version(source) != version:
        return False
    if shutil.disk_usage(source.parent).free < 16 * 1024**2:
        return False
    staging = None
    try:
        with tempfile.NamedTemporaryFile(dir=source.parent, prefix=".preview-", suffix=".part", delete=False) as stream:
            staging = Path(stream.name)
            stream.write(data)
        if _version(source) != version:
            return False
        os.replace(staging, poster)
        if not source.is_file() or _version(source) != version:
            poster.unlink(missing_ok=True)
            return False
        return True
    finally:
        if staging is not None:
            staging.unlink(missing_ok=True)


def video_preview_response(request: Request, source: Path, media: dict) -> Response:
    """Called only after the normal attachment authorization and path checks."""
    def missing():
        return Response(status_code=404, headers={"Cache-Control": "no-store"})

    if not str(media.get("mime_type") or "").lower().startswith("video/"):
        return missing()
    poster = video_preview_path(source)
    def respond():
        return attachment_response(request, poster, {
            "kind": "photo", "mime_type": "image/jpeg", "file_name": "preview.jpg",
        })

    try:
        if _cached(source, poster):
            return respond()
        if not _GENERATOR.acquire(blocking=False):
            return Response(status_code=503, headers={"Cache-Control": "no-store", "Retry-After": "2"})
        try:
            if _cached(source, poster):
                return respond()
            key = (source, _version(source))
            if _FAILURES.get(key, 0) > time.monotonic():
                return missing()
            if _generate(source, poster, key[1]):
                _FAILURES.pop(key, None)
                return respond()
            _FAILURES[key] = time.monotonic() + _FAILURE_TTL
            _FAILURES.move_to_end(key)
            while len(_FAILURES) > _MAX_FAILURES:
                _FAILURES.popitem(last=False)
            return missing()
        finally:
            _GENERATOR.release()
    except OSError:
        # A missing original, full disk or concurrent deletion must not break playback.
        logger.debug("Video preview unavailable")
        return missing()
