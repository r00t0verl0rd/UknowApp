import io
import json
from zipfile import ZipFile

import pytest
from app.infrastructure.storage import media, uploads
from app.infrastructure.storage.document_preview import document_preview_response
from app.modules.panel import conversations
from app.modules.personal_chat import operations
from helpers import create_conversation
from PIL import Image
from test_message_delivery import login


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
        with Image.open(io.BytesIO(result.body)) as image:
            assert max(image.size) == 1200
            red, _, blue = image.convert("RGB").getpixel((100, 100))
            assert (red > blue) == (page == 1)
    assert document_preview_response(path, {"file_name": "lesson.pdf"}, 3).status_code == 404


def test_invalid_pdf_returns_no_preview(tmp_path):
    path = tmp_path / "stored"
    path.write_bytes(b"%PDF-1.7\nbroken")
    assert document_preview_response(path, {"file_name": "broken.pdf"}, 1).status_code == 404


@pytest.mark.parametrize("personal", [False, True])
def test_document_preview_obeys_chat_permissions_and_keeps_original(api, monkeypatch, tmp_path, personal):
    for module in (media, uploads, conversations, operations):
        monkeypatch.setattr(module, "MEDIA_DIR", tmp_path)
    make_client, users, sessions = api
    admin, teacher, unrelated = [make_client() for _ in range(3)]
    login(admin, "test-admin", "a-long-test-password-123")
    login(teacher, "teacher-one", "teacher-password-1")
    login(unrelated, "teacher-two", "teacher-password-2")
    if personal:
        chat_id = admin.post("/api/panel/personal-conversations", json={"user_id": users["teacher-one"]}).json()["id"]
    else:
        with sessions() as db:
            chat_id = create_conversation(db, users["teacher-one"], users["student-one"]).id
            db.commit()
    base = "/api/panel/" + ("personal-" if personal else "")
    original = io.BytesIO()
    with ZipFile(original, "w") as archive:
        archive.writestr("word/document.xml", "<document><p><t>Hello lesson</t></p></document>")
    data = original.getvalue()
    uploaded = teacher.post(base + f"conversations/{chat_id}/attachments",
                            files={"file": ("lesson.docx", data, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")})
    assert uploaded.status_code == 201
    url = base + f"messages/{uploaded.json()['id']}/media"
    preview_url = url + "?document_preview=true"
    assert unrelated.get(preview_url).status_code in (403, 404)
    assert make_client().get(preview_url).status_code in (401, 403)
    assert admin.get(preview_url).json() == {"lines": ["Hello lesson"]}
    assert teacher.get(url + "?download=true").content == data
    assert teacher.delete(base + f"messages/{uploaded.json()['id']}").status_code == 200
    assert admin.get(preview_url).status_code == 404


def test_plain_text_preview_preserves_indent_and_is_bounded(tmp_path):
    path = tmp_path / "stored"
    path.write_text("first\n    indented\n\n" + "\n".join(f"line {i}" for i in range(600)))
    result = document_preview_response(path, {"file_name": "example.py"}, 1)
    assert result.status_code == 200
    payload = json.loads(result.body)
    assert payload["lines"][:3] == ["first", "    indented", ""]
    assert len(payload["lines"]) == 500
    assert payload["truncated"] is True


def test_markup_preview_is_json_not_active_html(tmp_path):
    path = tmp_path / "stored"
    path.write_text("<script>alert(1)</script>")
    result = document_preview_response(path, {"file_name": "example.html"}, 1)
    assert result.headers["content-type"] == "application/json"
    assert json.loads(result.body) == {"lines": ["<script>alert(1)</script>"]}


def test_presentation_excerpt_includes_multiple_slides(tmp_path):
    path = tmp_path / "stored"
    with ZipFile(path, "w") as archive:
        archive.writestr("ppt/slides/slide2.xml", "<slide><p><t>Second</t></p></slide>")
        archive.writestr("ppt/slides/slide1.xml", "<slide><p><t>First</t></p></slide>")
    result = document_preview_response(path, {"file_name": "lesson.pptx"}, 1)
    assert json.loads(result.body)["lines"] == ["Слайд 1", "First", "Слайд 2", "Second"]


def test_unknown_plain_text_extension_can_be_previewed(tmp_path):
    path = tmp_path / "stored"
    path.write_text("hello")
    result = document_preview_response(path, {"file_name": "notes.custom", "mime_type": "text/plain"}, 1)
    assert json.loads(result.body) == {"lines": ["hello"]}


@pytest.mark.parametrize("filename,mime", [("scan.TIFF", "application/octet-stream"), ("", "image/tiff")])
def test_special_image_preview_uses_stored_bytes(tmp_path, filename, mime):
    path = tmp_path / "stored"
    Image.new("RGB", (1600, 800), "red").save(path, format="TIFF")
    original = path.read_bytes()
    result = document_preview_response(path, {"file_name": filename, "mime_type": mime}, 1)
    assert result.status_code == 200
    assert result.headers["content-type"] == "image/png"
    assert result.headers["x-preview-pages"] == "1"
    with Image.open(io.BytesIO(result.body)) as image:
        assert image.size == (1200, 600)
    assert path.read_bytes() == original
    assert document_preview_response(path, {"file_name": filename, "mime_type": mime}, 2).status_code == 404


@pytest.mark.parametrize("name", ["invalid.dng", "invalid.cr3", "invalid.heic", "invalid.tiff", "disk.dmg"])
def test_invalid_or_unsupported_images_remain_downloadable(tmp_path, name):
    path = tmp_path / "stored"
    path.write_bytes(b"not an image")
    assert document_preview_response(path, {"file_name": name}, 1).status_code == 404
    assert path.read_bytes() == b"not an image"


def test_special_image_cache_reuses_generated_png(tmp_path, monkeypatch):
    from app.infrastructure.storage import document_preview

    path = tmp_path / "stored"
    Image.new("RGB", (160, 80), "red").save(path, format="TIFF")
    metadata = {"file_name": "photo.tiff"}
    first = document_preview_response(path, metadata, 1)
    assert first.status_code == 200
    assert media.image_preview_path(path).read_bytes() == first.body
    assert first.headers["cache-control"] == "private, no-cache"

    def unexpected_render(*args):
        pytest.fail("warm image must not be decoded again")

    monkeypatch.setattr(document_preview, "_image_preview", unexpected_render)
    second = document_preview_response(path, metadata, 1)
    assert second.body == first.body
    assert second.headers["etag"] == first.headers["etag"]
    assert path.is_file()


def test_special_image_preview_ignores_wrong_filename_and_mime(tmp_path):
    path = tmp_path / "stored"
    Image.new("RGB", (32, 32), "red").save(path, format="TIFF")
    response = document_preview_response(path, {"file_name": "wrong.pdf", "mime_type": "application/pdf"}, 1)
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
