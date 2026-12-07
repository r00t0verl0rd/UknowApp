"""Video previews share attachment permissions and remain optional."""
import shutil
import subprocess

import pytest
from app.infrastructure.storage import media, uploads, video_preview
from app.modules.panel import conversations
from app.modules.personal_chat import operations
from helpers import create_conversation
from test_message_delivery import login


@pytest.fixture
def local_media(monkeypatch, tmp_path):
    for module in (media, uploads, conversations, operations):
        monkeypatch.setattr(module, "MEDIA_DIR", tmp_path)
    return tmp_path


@pytest.fixture
def sample_video(tmp_path):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("FFmpeg not installed")
    source = tmp_path / "sample.mp4"
    subprocess.run([ffmpeg, "-nostdin", "-loglevel", "error", "-f", "lavfi",
                    "-i", "color=c=red:s=64x48:r=10:d=0.3", "-c:v", "mpeg4",
                    "-threads", "1", "-y", str(source)], check=True, timeout=10)
    return source.read_bytes()


@pytest.mark.parametrize("personal", [False, True])
def test_video_preview_is_lazy_private_cached_and_deleted(api, local_media, sample_video, monkeypatch, personal):
    make_client, users, sessions = api
    admin, teacher, unrelated, student = [make_client() for _ in range(4)]
    login(admin, "test-admin", "a-long-test-password-123")
    login(teacher, "teacher-one", "teacher-password-1")
    login(unrelated, "teacher-two", "teacher-password-2")
    login(student, "student-one", "student-password-1")
    if personal:
        chat_id = admin.post("/api/panel/personal-conversations", json={"user_id": users["teacher-one"]}).json()["id"]
    else:
        with sessions() as db:
            chat_id = create_conversation(db, users["teacher-one"], users["student-one"]).id
            db.commit()
    base = "/api/panel/" + ("personal-" if personal else "")
    message = teacher.post(base + f"conversations/{chat_id}/attachments",
                           files={"file": ("sample.mp4", sample_video, "video/mp4")}).json()
    url = base + f"messages/{message['id']}/media"
    assert not list(local_media.rglob("*.preview-v1.jpg"))
    assert unrelated.get(url + "?preview=true").status_code in (403, 404)
    assert make_client().get(url + "?preview=true").status_code in (401, 403)
    first = admin.get(url + "?preview=true")
    assert first.status_code == 200, first.text[:200] if first.status_code != 200 else ""
    assert first.headers["content-type"] == "image/jpeg"
    assert first.content.startswith(b"\xff\xd8") and first.content.endswith(b"\xff\xd9")
    assert len(first.content) < 256 * 1024
    assert len(list(local_media.rglob("*.preview-v1.jpg"))) == 1
    assert first.headers["cache-control"] == "private, no-cache"
    cached = {"If-None-Match": first.headers["etag"]}
    assert unrelated.get(url + "?preview=true", headers=cached).status_code in (403, 404)
    monkeypatch.setattr(video_preview, "_frame", lambda *_: pytest.fail("cached poster was regenerated"))
    assert teacher.get(url + "?preview=true", headers=cached).status_code == 304
    if not personal:
        assert student.get(url + "?preview=true").content == first.content
    # Safari commonly probes the first two bytes and then requests metadata
    # at the end of an MP4. Neither request may transfer the full original.
    head = teacher.head(url)
    assert head.status_code == 200 and head.content == b""
    assert head.headers["accept-ranges"] == "bytes"
    assert int(head.headers["content-length"]) == len(sample_video)
    probe = teacher.get(url, headers={"Range": "bytes=0-1"})
    assert probe.status_code == 206 and probe.content == sample_video[:2]
    assert probe.headers["content-range"] == f"bytes 0-1/{len(sample_video)}"
    tail = teacher.get(url, headers={"Range": "bytes=-128", "If-Range": probe.headers["etag"]})
    assert tail.status_code == 206 and tail.content == sample_video[-128:]
    assert unrelated.head(url).status_code in (403, 404)
    assert teacher.get(url).content == sample_video
    assert teacher.get(url + "?download=true").content == sample_video
    assert teacher.delete(base + f"messages/{message['id']}").status_code == 200
    assert not list(local_media.rglob("*.preview-v1.jpg"))
    assert admin.get(url + "?preview=true").status_code == 404


def test_busy_and_invalid_video_do_not_block_original_or_retry_decoding(api, local_media, monkeypatch):
    make_client, users, sessions = api
    teacher = make_client()
    login(teacher, "teacher-one", "teacher-password-1")
    with sessions() as db:
        chat_id = create_conversation(db, users["teacher-one"], users["student-one"]).id
        db.commit()
    message = teacher.post(f"/api/panel/conversations/{chat_id}/attachments",
                           files={"file": ("bad.mp4", b"invalid video", "video/mp4")}).json()
    url = f"/api/panel/messages/{message['id']}/media"
    with video_preview._GENERATOR:
        busy = teacher.get(url + "?preview=true")
        assert busy.status_code == 503
        assert busy.headers["retry-after"] == "2"
    calls = []
    def fail(*args):
        calls.append(args)
        return False
    monkeypatch.setattr(video_preview, "_generate", fail)
    assert teacher.get(url + "?preview=true").status_code == 404
    assert teacher.get(url + "?preview=true").status_code == 404
    assert len(calls) == 1
    assert teacher.get(url).content == b"invalid video"
