"""Convert only the MAX delivery copy; archived originals never change."""
import asyncio
import os
from dataclasses import dataclass
from pathlib import PurePath

from connectors.common.media_formats import max_upload_kind, mime_and_suffix


@dataclass(frozen=True)
class Conversion:
    kind: str
    suffix: str
    mime: str
    limit: int
    args: tuple[str, ...]


IMAGE = Conversion("image", ".png", "image/png", 50_000_000, (
    "-map", "0:v:0", "-frames:v", "1", "-vf", "scale='min(iw,4096)':'min(ih,4096)':force_original_aspect_ratio=decrease",
    "-c:v", "png", "-f", "image2pipe",
))
GIF = Conversion("image", ".gif", "image/gif", 50_000_000, (
    "-map", "0:v:0", "-vf", "scale='min(iw,640)':'min(ih,640)':force_original_aspect_ratio=decrease",
    "-an", "-f", "gif",
))
AUDIO = Conversion("audio", ".mp3", "audio/mpeg", 256_000_000, (
    "-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-b:a", "128k", "-ac", "2", "-f", "mp3",
))
VIDEO = Conversion("video", ".mp4", "video/mp4", 250_000_000, (
    "-map", "0:v:0", "-map", "0:a:0?", "-vf",
    "scale='min(iw,1920)':'min(ih,1080)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-f", "mp4",
))

# Explicitly exclude playlists, network protocols and document demuxers.
DEMUXERS = (
    "image2,image2pipe,webp_pipe,png_pipe,jpeg_pipe,bmp_pipe,tiff_pipe,gif,"
    "jpeg2000_pipe,jpegls_pipe,ico,dds_pipe,targa,xpm_pipe,"
    "ogg,mp3,wav,flac,aac,ac3,aiff,amr,ape,asf,au,tta,wv,"
    "mov,matroska,avi,mpeg,mpegts,flv,rm,asf"
)
IMAGE_SUFFIXES = {".webp", ".avif", ".heif", ".heic", ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff", ".ico", ".j2k", ".jp2", ".dds", ".tga"}
AUDIO_SUFFIXES = {".ogg", ".opus", ".oga", ".wav", ".flac", ".aac", ".m4a", ".mp3", ".wma", ".aiff", ".aif", ".amr", ".ape", ".ac3", ".au", ".wv"}
VIDEO_SUFFIXES = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".mpeg", ".mpg", ".m4v", ".wmv", ".flv", ".3gp", ".ts", ".mts", ".m2ts", ".ogv"}


def delivery_kind(kind, media):
    """Recognize media even when the source messenger sent it as a document."""
    mime, suffix = mime_and_suffix(media)
    if kind in {"animated_sticker", "video_sticker"}:
        return "animation"
    if kind != "document":
        return kind
    if mime.startswith("image/") or suffix in IMAGE_SUFFIXES:
        return "animation" if mime == "image/gif" or suffix == ".gif" else "photo"
    if mime.startswith("audio/") or suffix in AUDIO_SUFFIXES:
        return "audio"
    if mime.startswith("video/") or suffix in VIDEO_SUFFIXES:
        return "video"
    return kind


def conversion_for(kind, media):
    mime, suffix = mime_and_suffix(media)
    if kind in {"video", "video_note"} or (kind in {"animation", "sticker"} and
            (mime.startswith("video/") or suffix in VIDEO_SUFFIXES)):
        return VIDEO
    if kind in {"voice", "audio"}:
        return AUDIO
    if kind in {"photo", "sticker", "animation"} and (
            mime.startswith("image/") or suffix in IMAGE_SUFFIXES):
        # TGS/Lottie and other unsupported formats remain downloadable originals.
        return GIF if kind == "animation" else IMAGE
    return None


def upload_plan(kind, media):
    kind = delivery_kind(kind, media)
    native = max_upload_kind(kind, media)
    # OGG/Opus and WebP are not reliably accepted as native MAX media.
    # Do not transcode a known compatible attachment unnecessarily.
    conversion = conversion_for(kind, media) if native == "file" else None
    return (conversion.kind, conversion) if conversion else (native, None)


def converted_name(filename, conversion):
    return PurePath(filename or "attachment").stem[:180] + conversion.suffix


async def convert_media(source, target, conversion):
    """Bound CPU time, memory per allocation, output size and network access."""
    source.flush()
    source.seek(0)
    # Older FFmpeg builds cannot decode animated WebP fully. Preserve it as a
    # file instead of silently turning an animated attachment into one frame.
    header = source.read(32)
    source.seek(0)
    if conversion in (IMAGE, GIF) and header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        if header[12:16] == b"VP8X" and len(header) > 20 and header[20] & 0x02:
            return False
    target.seek(0)
    target.truncate()
    src, dst = source.fileno(), target.fileno()
    try:
        process = await asyncio.create_subprocess_exec(
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y",
            "-max_alloc", "134217728", "-filter_threads", "1", "-threads", "1",
            "-protocol_whitelist", "file", "-format_whitelist", DEMUXERS,
            "-i", f"/proc/self/fd/{src}", "-threads", "1",
            *conversion.args, "-fs", str(conversion.limit + 1_000_000),
            f"/proc/self/fd/{dst}", pass_fds=(src, dst),
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except FileNotFoundError:
        return False
    try:
        await asyncio.wait_for(process.wait(), timeout=180)
    except TimeoutError:
        return False
    finally:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.wait()
    size = os.fstat(dst).st_size
    # ffmpeg may stop at -fs with a successful exit; reject capped output.
    if process.returncode != 0 or not 0 < size <= conversion.limit:
        return False
    target.seek(0)
    return True
