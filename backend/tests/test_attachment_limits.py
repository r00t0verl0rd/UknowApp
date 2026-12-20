import io
from types import SimpleNamespace

import pytest
from app.infrastructure.storage import media, uploads
from app.modules.panel.session import panel_me
from fastapi import HTTPException


@pytest.mark.parametrize("mode,mib", [("cloud", 20), ("local", 888)])
def test_panel_and_provider_limits(mode, mib, monkeypatch, tmp_path):
    monkeypatch.setenv("BOTS_PLATFORMS", "telegram")
    monkeypatch.setenv("TELEGRAM_API_MODE", mode)
    monkeypatch.setattr(uploads, "MEDIA_DIR", tmp_path)
    limit = mib * 1024 ** 2
    assert media.provider_attachment_limit("telegram") == limit
    limit = media.MAX_ATTACHMENT_BYTES
    assert media.panel_attachment_limit() == limit
    assert panel_me({"role": "admin"})["max_attachment_bytes"] == limit
    assert panel_me({"role": "teacher", "user_id": 1, "full_name": "Teacher"})["max_attachment_bytes"] == limit
    file = SimpleNamespace(size=limit + 1, file=io.BytesIO(), filename="big.bin", content_type="application/octet-stream")
    with pytest.raises(HTTPException) as error:
        uploads.store_panel_attachment(file, 1)
    assert error.value.status_code == 413
    assert "888" in error.value.detail


@pytest.mark.parametrize("personal", [False, True])
def test_streaming_boundary_and_cleanup(personal, monkeypatch, tmp_path):
    monkeypatch.setattr(uploads, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(uploads, "panel_attachment_limit", lambda: 4)
    def upload(data, size=None):
        return uploads.store_panel_attachment(SimpleNamespace(size=size, file=io.BytesIO(data),
            filename="file.bin", content_type="application/octet-stream"), 1, personal=personal)
    size, _, path, _, _ = upload(b"1234", 4)
    assert size == 4
    assert (tmp_path / path).read_bytes() == b"1234"
    with pytest.raises(HTTPException) as error:
        upload(b"12345")
    assert error.value.status_code == 413
    assert [p for p in tmp_path.rglob("*") if p.is_file()] == [tmp_path / path]


def test_web_only_retains_archive_limit(monkeypatch):
    monkeypatch.setenv("BOTS_PLATFORMS", "")
    monkeypatch.setenv("TELEGRAM_API_MODE", "cloud")
    assert media.panel_attachment_limit() == 888 * 1024 ** 2
    assert media.provider_attachment_limit("other") == 888 * 1024 ** 2


@pytest.mark.parametrize("mode,mib", [("cloud", 20), ("local", 888)])
def test_connector_upload_applies_mode_limit(mode, mib, monkeypatch, tmp_path):
    from app.bots_gateway import gateway
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    monkeypatch.setenv("TELEGRAM_API_MODE", mode)
    secret = "test-secret-" + "x" * 40  # pragma: allowlist secret
    monkeypatch.setenv("BOTS_MEDIA_SECRET_TELEGRAM", secret)
    monkeypatch.setattr(gateway, "MEDIA_DIR", tmp_path)
    real_limit = media.provider_attachment_limit("telegram")
    assert real_limit == mib * 1024 ** 2
    # Проверяем границу потока без большого выделения памяти.
    monkeypatch.setattr(gateway, "provider_attachment_limit", lambda platform: 4)
    app = FastAPI()
    app.state.bots_gateway = SimpleNamespace(platforms=("telegram",))
    app.include_router(gateway.router)
    with TestClient(app) as client:
        headers = {"Authorization": "Bearer " + secret}
        path = "/internal/bots/media/telegram/inbound/"
        assert client.put(path + "ok", content=b"1234", headers=headers).json() == {"size": 4}
        assert client.put(path + "big", content=b"12345", headers=headers).status_code == 413
        assert not gateway.media_path("telegram", "big")[0].exists()
        assert not list(tmp_path.rglob("*.part"))


@pytest.mark.parametrize("platforms,mode,mib", [
    ("", "cloud", 888),
    ("", "local", 888),
    ("max", "cloud", 888),
    ("max", "local", 888),
    ("telegram,max", "cloud", 888),
    ("telegram,max", "local", 888),
])
def test_max_and_combined_attachment_limits(platforms, mode, mib, monkeypatch, tmp_path):
    monkeypatch.setenv("BOTS_PLATFORMS", platforms)
    monkeypatch.setenv("TELEGRAM_API_MODE", mode)
    monkeypatch.setattr(uploads, "MEDIA_DIR", tmp_path)
    assert media.provider_attachment_limit("max") == 888 * 1024 ** 2
    limit = mib * 1024 ** 2
    assert media.panel_attachment_limit() == limit
    assert panel_me({"role": "admin"})["max_attachment_bytes"] == limit
    file = SimpleNamespace(size=limit + 1, file=io.BytesIO(), filename="big.bin",
                           content_type="application/octet-stream")
    with pytest.raises(HTTPException) as error:
        uploads.store_panel_attachment(file, 1)
    assert error.value.status_code == 413
    assert str(mib) in error.value.detail


@pytest.mark.parametrize("fallback", [False, True])
def test_large_upload_kernel_copy_preserves_bytes_and_fallback(fallback, monkeypatch, tmp_path):
    import errno
    import os
    from tempfile import SpooledTemporaryFile

    if not hasattr(os, "sendfile"):
        pytest.skip("sendfile unavailable")
    monkeypatch.setattr(uploads, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(uploads, "_KERNEL_COPY_MIN", 1)
    monkeypatch.setattr(uploads, "panel_attachment_limit", lambda: 32)
    calls = []
    def sendfile(target, source, offset, count):
        calls.append(offset)
        if fallback and offset:
            raise OSError(errno.EXDEV, "unsupported filesystem")
        # Emulate short kernel copies and verify continuation offsets.
        data = os.pread(source, min(count, 3), offset)
        return os.write(target, data)
    monkeypatch.setattr(uploads.os, "sendfile", sendfile)
    with SpooledTemporaryFile(max_size=1) as source:
        source.write(b"123456789")
        source.seek(0)
        size, _, path, _, _ = uploads.store_panel_attachment(
            SimpleNamespace(size=9, file=source, filename="video.mp4", content_type="video/mp4"), 1)
        assert size == 9
        assert (tmp_path / path).read_bytes() == b"123456789"
        assert calls[:2] == [0, 3]
    # The actual stream limit still applies even if its reported size is wrong.
    with SpooledTemporaryFile(max_size=1) as source:
        source.write(b"x" * 33)
        source.seek(0)
        with pytest.raises(HTTPException) as error:
            uploads.store_panel_attachment(
                SimpleNamespace(size=9, file=source, filename="video.mp4", content_type="video/mp4"), 1)
        assert error.value.status_code == 413
    assert [p for p in tmp_path.rglob("*") if p.is_file()] == [tmp_path / path]


def test_actual_kernel_copy_from_spooled_upload(monkeypatch, tmp_path):
    import os
    from tempfile import SpooledTemporaryFile

    if not hasattr(os, "sendfile"):
        pytest.skip("sendfile unavailable")
    monkeypatch.setattr(uploads, "MEDIA_DIR", tmp_path)
    monkeypatch.setattr(uploads, "_KERNEL_COPY_MIN", 1)
    data = bytes(range(256)) * 8192
    with SpooledTemporaryFile(max_size=1) as source:
        source.write(data)
        source.seek(0)
        size, _, path, _, _ = uploads.store_panel_attachment(
            SimpleNamespace(size=len(data), file=source, filename="video.mp4", content_type="video/mp4"), 1)
    assert size == len(data)
    assert (tmp_path / path).read_bytes() == data


def test_legacy_image_dimensions_and_uploaded_image_preserve_display_ratio(monkeypatch, tmp_path):
    from PIL import Image

    monkeypatch.setattr(uploads, "MEDIA_DIR", tmp_path)
    path = tmp_path / "wide.png"
    Image.new("RGB", (900, 120)).save(path)
    assert uploads.uploaded_attachment_dimensions(path.relative_to(tmp_path), "image/png") == {"width": 900, "height": 120}
    metadata = {"media": {"archive_status": "stored", "local_path": path.name, "mime_type": "image/png"}}
    assert media.annotate_media_availability(metadata, tmp_path)["media"] == {
        "archive_status": "stored", "local_path": path.name, "mime_type": "image/png",
        "available": True, "width": 900, "height": 120,
    }
    assert media.attachment_dimensions(path, "video/mp4") == {}
    invalid = tmp_path / "broken.png"
    invalid.write_bytes(b"not an image")
    assert media.attachment_dimensions(invalid, "image/png") == {}


def test_legacy_video_uses_cached_poster_without_starting_a_probe(tmp_path, monkeypatch):
    from PIL import Image

    video = tmp_path / "clip.mp4"
    video.write_bytes(b"video")
    Image.new("RGB", (27, 48)).save(media.video_preview_path(video))
    monkeypatch.setattr(media.subprocess, "run", lambda *args, **kwargs: pytest.fail("history must not invoke ffprobe"))
    assert media.attachment_dimensions(video, "video/mp4") == {"width": 27, "height": 48}


@pytest.mark.parametrize("fmt,mime", [("JPEG", "image/jpeg"), ("PNG", "image/png"),
    ("GIF", "image/gif"), ("WEBP", "image/webp"), ("BMP", "image/bmp"),
    ("TIFF", "image/tiff"), ("ICO", "image/x-icon")])
@pytest.mark.parametrize("reported", ["application/octet-stream", "application/pdf", "image/png", None])
def test_image_mime_uses_bytes_for_new_and_legacy_attachments(tmp_path, monkeypatch, fmt, mime, reported):
    from PIL import Image
    from starlette.requests import Request

    monkeypatch.setattr(uploads, "MEDIA_DIR", tmp_path)
    data = io.BytesIO()
    Image.new("RGB", (32, 32), "red").save(data, format=fmt)
    original = data.getvalue()
    data.seek(0)
    size, filename, relative, stored_mime, kind = uploads.store_panel_attachment(
        SimpleNamespace(size=len(original), file=data, filename="unknown.bin", content_type=reported), 1)
    assert stored_mime == mime
    path = tmp_path / relative
    assert path.read_bytes() == original
    legacy = {"kind": "document", "file_name": filename, "archive_status": "stored",
              "local_path": str(relative), "file_size": size, "mime_type": reported}
    assert media.annotate_media_availability({"media": legacy.copy()}, tmp_path)["media"]["mime_type"] == mime
    request = Request({"type": "http", "headers": []})
    response = media.attachment_response(request, path, legacy)
    if mime in {"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"}:
        assert response.headers["content-type"] == mime
        assert response.headers["content-disposition"].startswith("inline")
    download = media.attachment_response(request, path, legacy, download=True)
    assert download.headers["content-disposition"].startswith("attachment")


def test_unknown_bytes_named_jpg_are_not_promoted_to_image(tmp_path):
    path = tmp_path / "fake.jpg"
    path.write_bytes(b"<svg xmlns='http://www.w3.org/2000/svg'/>")
    assert media.attachment_mime_type(path, path.name, "application/octet-stream") == "application/octet-stream"
    assert media.attachment_mime_type(path, path.name, "image/svg+xml") == "application/octet-stream"


@pytest.mark.parametrize("extension,expected", [
    ("ico", "image/x-icon"), ("hif", "image/heic"), ("jpx", "image/jp2"),
    ("tif", "image/tiff"), ("nef", "image/x-raw"), ("txt", None),
])
def test_image_mime_fallback_preserves_canonical_aliases(tmp_path, extension, expected):
    from app.infrastructure.storage.image_types import image_mime_for_attachment

    assert image_mime_for_attachment(tmp_path / "missing", f"file.{extension}", "") == expected
