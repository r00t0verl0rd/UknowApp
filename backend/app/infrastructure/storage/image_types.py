"""Image metadata detection without decoding pixels or trusting a client MIME type."""
import struct
from functools import lru_cache
from pathlib import Path

from PIL import Image

_IMAGE_EXTENSIONS = {
    "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf",
    "orf", "rw2", "rwl", "pef", "srw", "raw", "kdc", "dcr", "mos",
    "mrw", "erf", "3fr", "fff", "iiq", "heic", "heif", "hif", "tif",
    "tiff", "psd", "jp2", "j2k", "jpf", "jpx", "ico", "tga", "dds",
    "avif",
}
_IMAGE_MIME_EXTENSIONS = {
    "image/x-adobe-dng": "dng",
    "image/dng": "dng",
    "image/x-canon-cr2": "cr2",
    "image/x-canon-cr3": "cr3",
    "image/x-nikon-nef": "nef",
    "image/x-nikon-nrw": "nrw",
    "image/x-sony-arw": "arw",
    "image/x-fuji-raf": "raf",
    "image/x-olympus-orf": "orf",
    "image/x-panasonic-rw2": "rw2",
    "image/x-pentax-pef": "pef",
    "image/x-samsung-srw": "srw",
    "image/x-raw": "raw",
    "image/heic": "heic",
    "image/heif": "heif",
    "image/heic-sequence": "heic",
    "image/heif-sequence": "heif",
    "image/tiff": "tiff",
    "image/vnd.adobe.photoshop": "psd",
    "image/jp2": "jp2",
    "image/jpx": "jpx",
    "image/x-icon": "ico",
    "image/vnd.microsoft.icon": "ico",
    "image/x-tga": "tga",
    "image/vnd-ms.dds": "dds",
    "image/avif": "avif"
}

NATIVE_IMAGE_MIMES = frozenset({"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"})
CONVERTED_IMAGE_EXTENSIONS = _IMAGE_EXTENSIONS
CONVERTED_IMAGE_MIMES = _IMAGE_MIME_EXTENSIONS
_RAW_EXTENSIONS = _IMAGE_EXTENSIONS - {"heic", "heif", "hif", "tif", "tiff", "psd", "jp2", "j2k", "jpf", "jpx", "ico", "tga", "dds", "avif"}
_FORMAT_MIMES = {
    "JPEG": "image/jpeg", "PNG": "image/png", "GIF": "image/gif",
    "WEBP": "image/webp", "BMP": "image/bmp", "TIFF": "image/tiff",
    "PSD": "image/vnd.adobe.photoshop", "JPEG2000": "image/jp2",
    "ICO": "image/x-icon", "DDS": "image/vnd-ms.dds", "AVIF": "image/avif",
}


def normalize_mime(value):
    return str(value or "").split(";", 1)[0].strip().lower()


@lru_cache(maxsize=4096)
def _detect_image_mime(path, version):
    # Reject ordinary files cheaply; Pillow only parses headers of known raster
    # candidates. Complex RAW/HEIF decoding stays in the isolated preview worker.
    try:
        with path.open("rb") as source:
            prefix = source.read(64)
            if version[1] >= 26 and not prefix.startswith((b"PK", b"%PDF", b"RIFF")):
                source.seek(-26, 2)
                if source.read(26)[8:] == b"TRUEVISION-XFILE.\x00":
                    return "image/x-tga"
        # WebP's Pillow plugin reads the full compressed file on open.
        # The RIFF signature and first image chunk suffice for MIME detection.
        if (len(prefix) >= 20 and prefix[:4] == b"RIFF" and prefix[8:12] == b"WEBP"
                and prefix[12:16] in {b"VP8 ", b"VP8L", b"VP8X"}
                and int.from_bytes(prefix[4:8], "little") + 8 == version[1]):
            return "image/webp"
        if len(prefix) >= 12 and prefix[4:8] == b"ftyp":
            brands = [prefix[8:12]] + [prefix[i:i+4] for i in range(16, len(prefix)-3, 4)]
            if any(brand in {b"avif", b"avis"} for brand in brands):
                return "image/avif"
            if any(brand in {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs"} for brand in brands):
                return "image/heic"
            if any(brand in {b"mif1", b"msf1"} for brand in brands):
                return "image/heif"
        if not (prefix.startswith((b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n", b"GIF87a", b"GIF89a",
                                   b"BM", b"II*\x00", b"MM\x00*", b"II+\x00", b"MM\x00+",
                                   b"8BPS", b"\x00\x00\x00\x0cjP  \r\n\x87\n", b"\xff\x4f\xff\x51",
                                   b"\x00\x00\x01\x00", b"DDS "))):
            return None
        with Image.open(path, formats=list(_FORMAT_MIMES)) as image:
            return _FORMAT_MIMES.get(image.format)
    except (OSError, ValueError, SyntaxError, TypeError, IndexError, KeyError, OverflowError,
            RuntimeError, AttributeError, struct.error, Image.DecompressionBombError, Image.DecompressionBombWarning):
        return None


def detected_image_mime(path):
    try:
        stat = path.stat()
        return _detect_image_mime(path, (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
    except OSError:
        return None


def image_mime_for_attachment(path, filename, reported):
    mime = normalize_mime(reported)
    extension = Path(filename or "").suffix.lower().lstrip(".")
    actual = detected_image_mime(path)
    # TIFF-based camera RAW must still use the RAW decoder, not Pillow's
    # TIFF preview. Native raster detection wins over a misleading suffix.
    if actual == "image/tiff" and (extension in _RAW_EXTENSIONS or
                                  CONVERTED_IMAGE_MIMES.get(mime) in _RAW_EXTENSIONS):
        return mime if CONVERTED_IMAGE_MIMES.get(mime) in _RAW_EXTENSIONS else "image/x-raw"
    if actual:
        return actual
    # A conversion hint is metadata only; the worker validates the file.
    if mime in CONVERTED_IMAGE_MIMES:
        return mime
    if extension in CONVERTED_IMAGE_EXTENSIONS:
        if extension in _RAW_EXTENSIONS:
            return "image/x-raw"
        canonical = {"hif": "heic", "tif": "tiff", "j2k": "jp2", "jpf": "jp2", "jpx": "jp2"}.get(extension, extension)
        return next((key for key, value in CONVERTED_IMAGE_MIMES.items() if value == canonical), None)
    return None
