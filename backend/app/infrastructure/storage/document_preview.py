"""Bounded document previews, generated only after attachment authorization."""
import re
import shutil
import subprocess
import tempfile
import threading
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from fastapi import Response
from fastapi.responses import JSONResponse

_MAX_SOURCE = 32 * 1024**2
_MAX_XML = 2 * 1024**2
_MAX_LINES = 40
_MAX_LINE = 240
_WORKER = threading.Lock()
_HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
_OFFICE = {".docx", ".pptx", ".xlsx", ".odt", ".ods", ".odp"}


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


def _sheet(archive):
    strings = []
    if "xl/sharedStrings.xml" in archive.namelist():
        strings = [_text(node) for node in _xml(archive, "xl/sharedStrings.xml") if _tag(node) == "si"]
    sheet = _xml(archive, "xl/worksheets/sheet1.xml")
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
            cells.append(value[:80])
            if len(cells) >= 8:
                break
        yield " | ".join(cells)


def _office_lines(path, extension):
    with ZipFile(path) as archive:
        if len(archive.infolist()) > 4096:
            raise ValueError("Too many Office entries")
        if extension == ".docx":
            yield from _paragraphs(_xml(archive, "word/document.xml"))
        elif extension == ".pptx":
            yield from _paragraphs(_xml(archive, "ppt/slides/slide1.xml"))
        elif extension == ".xlsx":
            yield from _sheet(archive)
        else:
            for node in _xml(archive, "content.xml").iter():
                if _tag(node) in {"p", "h"}:
                    yield "".join(node.itertext())


def _excerpt(path, extension):
    if extension in _OFFICE:
        source = _office_lines(path, extension)
    else:
        with path.open("rb") as stream:
            source = stream.read(8192).decode("utf-8-sig", errors="replace").splitlines()
    lines = []
    for line in source:
        line = " ".join(line.split())[:_MAX_LINE]
        if line:
            lines.append(line)
        if len(lines) >= _MAX_LINES:
            break
    return lines


def _run_pdf(command):
    # Bound native renderer memory on Linux, output dimensions and wall time.
    limit = shutil.which("prlimit")
    if limit:
        command = [limit, "--as=402653184", "--cpu=6", "--fsize=6291456", "--", *command]
    # A file, not a pipe: RLIMIT_FSIZE also bounds renderer stdout.
    with tempfile.TemporaryFile(dir="/tmp") as output:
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


def document_preview_response(path: Path, media: dict, page: int) -> Response:
    """Never expose arbitrary HTML, SVG, XML or original office markup inline."""
    extension = Path(media.get("file_name") or "").suffix.lower()
    mime = str(media.get("mime_type") or "").lower()
    extension = {
        "application/pdf": ".pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    }.get(mime, extension)
    if extension not in _OFFICE | {".pdf", ".txt", ".csv", ".md"}:
        return Response(status_code=404, headers=_HEADERS)
    if not _WORKER.acquire(blocking=False):
        return Response(status_code=503, headers={**_HEADERS, "Retry-After": "1"})
    try:
        if path.stat().st_size > _MAX_SOURCE:
            return Response(status_code=413, headers=_HEADERS)
        if extension == ".pdf":
            return _pdf(path, page)
        lines = _excerpt(path, extension)
        return JSONResponse({"lines": lines}, headers=_HEADERS)
    except (OSError, ValueError, KeyError, RuntimeError, BadZipFile, ET.ParseError, subprocess.TimeoutExpired):
        return Response(status_code=404, headers=_HEADERS)
    finally:
        _WORKER.release()
