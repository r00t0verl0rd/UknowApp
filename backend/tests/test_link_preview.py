"""Preview authorization, metadata extraction and SSRF boundary regressions."""
import asyncio
import socket

import pytest
from app.infrastructure.storage import link_preview as previews
from app.modules.panel import link_previews
from helpers import create_conversation
from test_message_delivery import login


@pytest.mark.parametrize("url", [
    "http://127.0.0.1/", "http://169.254.169.254/", "http://10.0.0.2/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[64:ff9b::a00:1]/",
    "http://localhost/", "https://example.org:8080/", "http://user:pw@example.org/",  # pragma: allowlist secret
    "file:///etc/passwd", "http://service.internal/",
])
def test_private_or_unsafe_preview_url_is_rejected(url):
    with pytest.raises(ValueError):
        previews.validated_url(url)


def test_preview_resolver_rejects_mixed_public_private_answers(monkeypatch):
    async def run():
        loop = asyncio.get_running_loop()
        async def dns(*args, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443)),
                    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        monkeypatch.setattr(loop, "getaddrinfo", dns)
        with pytest.raises(OSError):
            await previews.PublicResolver().resolve("example.org", 443)
    asyncio.run(run())


def test_open_graph_and_first_url():
    parser = previews.PageMetadata()
    parser.feed('<title>Fallback</title><meta property="og:title" content="English &amp; grammar">'
                '<meta property="og:image" content="/preview.png"><meta name="description" content="Practice">')
    assert parser.values["og:title"] == "English & grammar"
    assert parser.values["og:image"] == "/preview.png"
    assert previews.first_url("Урок (https://example.org/lesson?q=1).") == "https://example.org/lesson?q=1"


@pytest.mark.parametrize("personal", [False, True])
def test_preview_uses_stored_message_and_chat_permissions(api, monkeypatch, personal):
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
    msg = teacher.post(base + f"conversations/{chat_id}/messages",
                       json={"text": "https://example.org/lesson"}).json()
    calls = []
    async def preview(url):
        calls.append(url)
        return {"site": "Example", "title": "Lesson", "description": "", "image": None}
    monkeypatch.setattr(link_previews, "preview_for", preview)
    url = base + f"messages/{msg['id']}/link-preview"
    assert unrelated.get(url).status_code in (403, 404)
    assert make_client().get(url).status_code in (401, 403)
    assert calls == []
    result = teacher.get(url + "?url=http://127.0.0.1/")
    assert result.status_code == 200
    assert result.json()["title"] == "Lesson"
    assert result.json()["url"] == "https://example.org/lesson"
    assert calls == ["https://example.org/lesson"]


def test_preview_cache_reuses_result(monkeypatch):
    calls = []
    async def load(url):
        calls.append(url)
        return {"title": "Lesson"}
    monkeypatch.setattr(previews, "load_preview", load)
    async def run():
        assert await previews.preview_for("https://example.org/cache") == {"title": "Lesson"}
        assert await previews.preview_for("https://example.org/cache") == {"title": "Lesson"}
    asyncio.run(run())
    assert len(calls) == 1


def test_thumbnail_is_small_sanitized_jpeg():
    import base64
    from io import BytesIO

    from PIL import Image

    source = BytesIO()
    Image.new("RGB", (800, 600), "red").save(source, "PNG")
    result = previews.thumbnail(source.getvalue())
    assert result.startswith("data:image/jpeg;base64,")
    data = base64.b64decode(result.split(",", 1)[1])
    assert len(data) <= previews.THUMB_LIMIT
    with Image.open(BytesIO(data)) as image:
        assert image.format == "JPEG"
        assert image.size == (480, 360)
    assert previews.thumbnail(b"<svg xmlns='http://www.w3.org/2000/svg'/>") is None
