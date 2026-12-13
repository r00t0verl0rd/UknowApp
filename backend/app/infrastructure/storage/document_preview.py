"""Bounded document previews, generated only after attachment authorization."""
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from fastapi import Response
from fastapi.responses import JSONResponse

from app.infrastructure.storage.media import image_preview_path

_MAX_SOURCE = 32 * 1024**2
_MAX_IMAGE_SOURCE = 128 * 1024**2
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

_MAX_XML = 2 * 1024**2
_MAX_LINES = 500
_MAX_LINE = 4096
_MAX_TEXT = 64 * 1024
_WORKER = threading.Lock()
_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_OFFICE = {".docx", ".pptx", ".xlsx", ".odt", ".ods", ".odp"}
_TEXT = {
    ".txt", ".csv", ".tsv", ".md", ".markdown", ".log", ".rst", ".rtf", ".srt",
    ".vtt", ".text", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".py",
    ".rb", ".php", ".java", ".kt", ".swift", ".c", ".h", ".cpp", ".hpp",
    ".cs", ".go", ".rs", ".sh", ".bash", ".zsh", ".ps1", ".sql", ".html",
    ".htm", ".css", ".scss", ".sass", ".less", ".json", ".jsonl", ".xml", ".yaml",
    ".yml", ".toml", ".ini", ".conf", ".dockerfile", ".vue", ".svelte", ".lua", ".r",
    ".ipynb", ".svg",
}


def _xml(archive, name):
    info = archive.getinfo(name)
    if info.file_size > _MAX_XML:
        raise ValueError("Office entry too large")
    with archive.open(info) as stream:
        raw = stream.read(_MAX_XML + 1)
    if len(raw) > _MAX_XML:
        raise ValueError("Office entry too large")
    text = raw.decode("utf-8-sig")
    # Reject DTDs/entities before parsing. No external resources or macros.
    if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper():
        raise ValueError("Unsafe XML")
    return ET.fromstring(text)  # nosec B314 -- bounded UTF-8 input without DTD/entities


def _tag(node):
    return node.tag.rsplit("}", 1)[-1]


def _text(node):
    return "".join(part.text or "" for part in node.iter() if _tag(part) == "t")


def _paragraphs(root):
    for node in root.iter():
        if _tag(node) == "p":
            yield _text(node)


def _sheet(archive, name, strings):
    sheet = _xml(archive, name)
    for row in sheet.iter():
        if _tag(row) != "row":
            continue
        cells = []
        for cell in row:
            if _tag(cell) != "c":
                continue
            value = next((node.text or "" for node in cell if _tag(node) == "v"), "")
            if cell.get("t") == "s":
                value = strings[int(value)] if value.isdecimal() and len(value) < 9 and int(value) < len(strings) else ""
            elif cell.get("t") == "inlineStr":
                value = _text(cell)
            cells.append(value[:240])
            if len(cells) >= 24:
                break
        yield " | ".join(cells)


def _office_lines(path, extension):
    with ZipFile(path) as archive:
        if len(archive.infolist()) > 4096:
            raise ValueError("Too many Office entries")
        if extension == ".docx":
            yield from _paragraphs(_xml(archive, "word/document.xml"))
        elif extension in {".pptx", ".xlsx"}:
            pattern = r"ppt/slides/slide(\d+)\.xml" if extension == ".pptx" else r"xl/worksheets/sheet(\d+)\.xml"
            entries = sorted(
                (int(match.group(1)), name) for name in archive.namelist()
                if (match := re.fullmatch(pattern, name))
            )
            strings = []
            if extension == ".xlsx" and "xl/sharedStrings.xml" in archive.namelist():
                strings = [_text(node) for node in _xml(archive, "xl/sharedStrings.xml") if _tag(node) == "si"]
            # Bound work even for documents containing thousands of empty pages.
            for number, name in entries[:8]:
                if len(entries) > 1:
                    yield ("Слайд " if extension == ".pptx" else "Лист ") + str(number)
                if extension == ".pptx":
                    yield from _paragraphs(_xml(archive, name))
                else:
                    yield from _sheet(archive, name, strings)
            if len(entries) > 8:
                yield "… Остальные страницы доступны в оригинале."
        else:
            for node in _xml(archive, "content.xml").iter():
                if _tag(node) in {"p", "h"}:
                    yield "".join(node.itertext())


def _excerpt(path, extension):
    truncated = False
    if extension in _OFFICE:
        source = _office_lines(path, extension)
    else:
        with path.open("rb") as stream:
            raw = stream.read(_MAX_TEXT + 1)
        truncated = len(raw) > _MAX_TEXT
        if b"\x00" in raw and not raw.startswith((b"\xff\xfe", b"\xfe\xff")):
            raise ValueError("Binary file")
        encoding = "utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
        source = raw[:_MAX_TEXT].decode(encoding, errors="replace").splitlines()
    lines = []
    remaining = _MAX_TEXT
    for line in source:
        if len(lines) >= _MAX_LINES or remaining <= 0:
            truncated = True
            break
        limit = min(_MAX_LINE, remaining)
        if len(line) > limit:
            truncated = True
        lines.append(line[:limit])
        remaining -= len(lines[-1]) + 1
    return lines, truncated


def _run_pdf(command):
    # Bound native renderer memory on Linux, output dimensions and wall time.
    limit = shutil.which("prlimit")
    if limit:
        command = [limit, "--as=402653184", "--cpu=6", "--fsize=6291456", "--", *command]
    # A file, not a pipe: RLIMIT_FSIZE also bounds renderer stdout.
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(  # nosec B603 -- fixed arguments, authorized local path
            command, stdout=output, stderr=subprocess.DEVNULL, timeout=7, check=False,
        )
        output.seek(0)
        result.stdout = output.read(6 * 1024**2 + 1)
        return result


def _pdf(path, page):
    render = shutil.which("pdftoppm")
    info = shutil.which("pdfinfo")
    if not render or not info:
        return Response(status_code=404, headers=_HEADERS)
    with path.open("rb") as stream:
        if b"%PDF-" not in stream.read(1024):
            return Response(status_code=404, headers=_HEADERS)
    metadata = _run_pdf([info, str(path)])
    match = re.search(rb"(?m)^Pages:\s+(\d+)", metadata.stdout)
    if metadata.returncode or not match:
        return Response(status_code=404, headers=_HEADERS)
    pages = min(500, int(match.group(1)))
    if not 1 <= page <= pages:
        return Response(status_code=404, headers=_HEADERS)
    result = _run_pdf([render, "-f", str(page), "-l", str(page), "-singlefile",
                       "-scale-to", "1200", "-png", str(path)])
    if result.returncode or not result.stdout.startswith(b"\x89PNG\r\n\x1a\n") or len(result.stdout) > 6 * 1024**2:
        return Response(status_code=404, headers=_HEADERS)
    return Response(result.stdout, media_type="image/png",
                    headers={**_HEADERS, "X-Preview-Pages": str(pages)})


def _image_preview(path, extension, page):
    if page != 1:
        return Response(status_code=404, headers=_HEADERS)
    command = [sys.executable, str(Path(__file__).with_name("image_preview_worker.py")),
               str(path), extension]
    limit = shutil.which("prlimit")
    if limit:
        command = [limit, "--as=1610612736", "--cpu=12", "--fsize=6291456", "--", *command]
    env = {**os.environ, "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1",
           "MKL_NUM_THREADS": "1"}
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(
            command, stdout=output, stderr=subprocess.DEVNULL, env=env,
            timeout=15, check=False,
        )
        output.seek(0)
        data = output.read(6 * 1024**2 + 1)
    if result.returncode or not data.startswith(b"\x89PNG\r\n\x1a\n") or len(data) > 6 * 1024**2:
        return Response(status_code=404, headers=_HEADERS)
    return Response(data, media_type="image/png",
                    headers={**_HEADERS, "X-Preview-Pages": "1"})


def _source_version(path):
    stat = path.stat()
    return (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


def _cached_png(path, version):
    cached = image_preview_path(path)
    if cached.is_symlink() or not cached.is_file():
        return None
    stat = cached.stat()
    if stat.st_mtime_ns < max(version[2:]) or not 8 <= stat.st_size <= 6 * 1024**2:
        return None
    with cached.open("rb") as stream:
        data = stream.read(6 * 1024**2 + 1)
    if len(data) <= 6 * 1024**2 and data.startswith(b"\x89PNG\r\n\x1a\n") and _source_version(path) == version:
        return data
    return None


def _save_png(path, data, version):
    # Originals and their versions are authoritative. Use a disposable atomic sidecar.
    if shutil.disk_usage(path.parent).free < 16 * 1024**2:
        return
    staging = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".image-preview-", suffix=".part", delete=False) as stream:
            staging = Path(stream.name)
            stream.write(data)
        if _source_version(path) == version:
            os.replace(staging, image_preview_path(path))
            if _source_version(path) != version:
                image_preview_path(path).unlink(missing_ok=True)
    finally:
        if staging is not None:
            staging.unlink(missing_ok=True)


def _photo_response(data, request):
    etag = '"' + hashlib.sha256(data).hexdigest() + '"'
    headers = {**_HEADERS, "Cache-Control": "private, no-cache", "Vary": "Cookie",
               "ETag": etag, "X-Preview-Pages": "1"}
    if request is not None:
        validators = request.headers.get("if-none-match", "").split(",")
        if any(value.strip().removeprefix("W/") in {etag, "*"} for value in validators):
            return Response(status_code=304, headers=headers)
    return Response(data, media_type="image/png", headers=headers)


def _cached_image_preview(path, extension, page, request):
    if page != 1:
        return Response(status_code=404, headers=_HEADERS)
    try:
        version = _source_version(path)
        if version[1] > _MAX_IMAGE_SOURCE:
            return Response(status_code=413, headers=_HEADERS)
        data = _cached_png(path, version)
        if data is not None:
            return _photo_response(data, request)
        # Native img requests cannot interpret a document queue's 503 retry protocol.
        # Let concurrent cold images wait briefly for the bounded single decoder.
        if not _WORKER.acquire(timeout=30):
            return Response(status_code=503, headers={**_HEADERS, "Retry-After": "1"})
        try:
            if _source_version(path) != version:
                return Response(status_code=404, headers=_HEADERS)
            data = _cached_png(path, version)
            if data is None:
                result = _image_preview(path, extension, page)
                if result.status_code != 200:
                    return result
                data = result.body
                if _source_version(path) != version:
                    return Response(status_code=404, headers=_HEADERS)
                try:
                    _save_png(path, data, version)
                except OSError:
                    # Disk cache is optional; still serve the generated raster.
                    pass
            if _source_version(path) != version:
                return Response(status_code=404, headers=_HEADERS)
            return _photo_response(data, request)
        finally:
            _WORKER.release()
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
        return Response(status_code=404, headers=_HEADERS)


def document_preview_response(path: Path, media: dict, page: int, request=None) -> Response:
    """Never expose arbitrary HTML, SVG, XML or original office markup inline."""
    extension = Path(media.get("file_name") or "").suffix.lower()
    mime = str(media.get("mime_type") or "").lower()
    extension = {
        "application/pdf": ".pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    }.get(mime, extension)
    if not extension and str(media.get("file_name") or "").lower() == "dockerfile":
        extension = ".dockerfile"
    image_extension = extension.lstrip(".")
    if image_extension not in _IMAGE_EXTENSIONS:
        image_extension = _IMAGE_MIME_EXTENSIONS.get(mime, "")
    if image_extension in _IMAGE_EXTENSIONS:
        return _cached_image_preview(path, image_extension, page, request)
    if extension not in _OFFICE | _TEXT | {".pdf"}:
        if not mime.startswith("text/"):
            return Response(status_code=404, headers=_HEADERS)
        extension = ".txt"
    if not _WORKER.acquire(blocking=False):
        return Response(status_code=503, headers={**_HEADERS, "Retry-After": "1"})
    try:
        if path.stat().st_size > _MAX_SOURCE:
            return Response(status_code=413, headers=_HEADERS)
        if extension == ".pdf":
            return _pdf(path, page)
        lines, truncated = _excerpt(path, extension)
        return JSONResponse({"lines": lines, **({"truncated": True} if truncated else {})}, headers=_HEADERS)
    except (OSError, ValueError, KeyError, RuntimeError, BadZipFile, ET.ParseError, subprocess.TimeoutExpired):
        return Response(status_code=404, headers=_HEADERS)
    finally:
        _WORKER.release()
