import json
import shutil
from zipfile import ZipFile

import pytest
from PIL import Image

from app.infrastructure.storage.document_preview import document_preview_response


def test_office_preview_is_bounded_plain_text(tmp_path):
    path = tmp_path / "stored"
    with ZipFile(path, "w") as archive:
        archive.writestr("word/document.xml", '<w:document xmlns:w="urn:test"><w:p><w:r><w:t>Lesson &lt;script&gt;</w:t></w:r></w:p></w:document>')
    result = document_preview_response(path, {"file_name": "lesson.docx"}, 1)
    assert result.status_code == 200
    assert json.loads(result.body) == {"lines": ["Lesson <script>"]}
    assert result.headers["cache-control"] == "private, no-store"


def test_rejects_entities_and_unsupported_types(tmp_path):
    path = tmp_path / "stored"
    with ZipFile(path, "w") as archive:
        archive.writestr("word/document.xml", '<!DOCTYPE x [<!ENTITY x "test">]><x>&x;</x>')
    assert document_preview_response(path, {"file_name": "file.docx"}, 1).status_code == 404
    assert document_preview_response(path, {"file_name": "file.html"}, 1).status_code == 404


@pytest.mark.skipif(not shutil.which("pdftoppm") or not shutil.which("pdfinfo"), reason="Poppler unavailable")
def test_pdf_preview_first_and_second_page(tmp_path):
    path = tmp_path / "stored"
    first = Image.new("RGB", (120, 80), "red")
    second = Image.new("RGB", (80, 120), "blue")
    first.save(path, format="PDF", save_all=True, append_images=[second])
    for page in (1, 2):
        result = document_preview_response(path, {"file_name": "lesson.pdf"}, page)
        assert result.status_code == 200
        assert result.headers["x-preview-pages"] == "2"
        assert result.body.startswith(b"\x89PNG")
    assert document_preview_response(path, {"file_name": "lesson.pdf"}, 3).status_code == 404
