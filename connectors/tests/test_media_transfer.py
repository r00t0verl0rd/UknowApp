"""Provider media contract regressions without live accounts or network access."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from connectors.common.client import RetryLater
from connectors.max.adapter import MaxAdapter, trusted_media_url
from connectors.telegram.adapter import TelegramAdapter


class Content:
    def __init__(self, data):
        self.data = data

    async def read(self, size):
        prefix, self.data = self.data[:size], self.data[size:]
        return prefix

    async def iter_chunked(self, size):
        while self.data:
            yield await self.read(size)


class Response:
    def __init__(self, data=b"", *, mime="application/octet-stream", status=200, headers=None, result=None):
        self.content = Content(data)
        self.content_type = mime
        self.status = status
        self.headers = headers or {}
        self.result = result or {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    def raise_for_status(self):
        assert self.status < 400

    async def json(self, **kwargs):
        return self.result


@pytest.mark.parametrize("kind,mime,name,upload_kind", [
    ("photo", "image/png", "photo.png", "image"),
    ("document", "application/pdf", "file.pdf", "file"),
    ("voice", "audio/ogg", "voice.ogg", "audio"),
    ("audio", "audio/mpeg", "audio.mp3", "audio"),
    ("video", "video/mp4", "video.mp4", "video"),
    ("video_note", "video/mp4", "circle.mp4", "video"),
    ("sticker", "image/webp", "sticker.webp", "image"),
    ("document", "image/webp", "image.webp", "image"),
    ("document", "audio/ogg", "audio.ogg", "audio"),
    ("animation", "image/gif", "gif.gif", "image"),
])
def test_max_outbound_upload_reuses_token_after_not_ready(kind, mime, name, upload_kind, monkeypatch):
    async def convert(source, target, conversion):
        target.write(b"converted")
        target.seek(0)
        return True
    monkeypatch.setattr("connectors.max.adapter.convert_media", convert)
    async def run():
        ticket = {"url": "https://iu.oneme.ru/upload"}
        uploaded = {"photos": {"photo": {"token": "token"}}} if upload_kind == "image" else {"token": "token"}
        if upload_kind in {"audio", "video"}:
            ticket["token"] = "token"
            uploaded = {}
        http = Mock(get=Mock(return_value=Response(b"data")),
                    post=Mock(return_value=Response(b"<retval>1</retval>", result=uploaded)))
        adapter = MaxAdapter(http, "test")
        adapter.api = AsyncMock(return_value=ticket)
        adapter.message = AsyncMock(side_effect=[RetryLater(5), "sent"])
        gateway = Mock(headers={}, media_url=lambda _: "http://core/media")
        job = {"id": "j", "recipient": "123", "kind": kind, "text": "Admin",
               "media": {"file_name": name, "mime_type": mime}}
        with pytest.raises(RetryLater):
            await adapter.send(job, gateway)
        assert await adapter.send(job, gateway) == ["sent"]
        adapter.api.assert_awaited_once_with("POST", "/uploads", params={"type": upload_kind})
        assert http.post.call_count == 1
        assert adapter.message.await_args.args[1] == "Admin"
        assert adapter.message.await_args.args[2] == [{"type": upload_kind, "payload": {"token": "token"}}]
        gateway.spool.record_delivery_part.assert_called_once_with("j", "sent")
    asyncio.run(run())


@pytest.mark.parametrize("kind,data,mime,expected", [
    ("audio", b"OggS" + b"voice" * 20, "application/octet-stream", "voice"),
    ("audio", b"ID3" + b"audio" * 20, "audio/mpeg", "audio"),
    ("video", b"0000ftypisom" + b"video" * 20, "video/mp4", "video"),
    ("image", b"image" * 20, "image/png", "photo"),
    ("file", b"document" * 20, "application/pdf", "document"),
    ("sticker", b"sticker" * 20, "image/webp", "sticker"),
    ("image", b"GIF89a" + b"gif" * 20, "image/gif", "animation"),
])
def test_max_inbound_preserves_bytes_on_provider_cdn(kind, data, mime, expected):
    async def run():
        url = "https://au.oneme.ru/media"
        http = Mock(get=Mock(side_effect=[
            Response(status=302, headers={"Location": "https://media.okcdn.ru/file"}),
            Response(data, mime=mime),
        ]))
        adapter = MaxAdapter(http, "test")
        archived = []

        async def upload(ident, chunks):
            archived.append(b"".join([chunk async for chunk in chunks]))

        gateway = Mock(upload=AsyncMock(side_effect=upload), inbound=AsyncMock())
        await adapter.forward_parts("evt", "123", "123", "private", None,
            {"mid": "m", "attachments": [{"type": kind, "payload": {"url": url}}]}, gateway)
        event = gateway.inbound.await_args.args[0]
        assert archived == [data]
        assert event["kind"] == expected
        assert event["media"]["mime_type"] != "application/octet-stream"
        assert not event.get("media_unavailable")
        assert all(call.kwargs["allow_redirects"] is False and call.kwargs["timeout"].total == 1800
                   for call in http.get.call_args_list)
    asyncio.run(run())


def test_max_expired_voice_and_video_urls_are_resolved_again():
    async def run():
        data = b"OggS" + b"voice" * 20
        http = Mock(get=Mock(side_effect=[Response(status=403), Response(data)]))
        adapter = MaxAdapter(http, "test")
        adapter.api = AsyncMock(return_value={"body": {"attachments": [
            {"type": "audio", "payload": {"token": "t", "url": "https://au.oneme.ru/new"}}
        ]}})
        async def upload(ident, chunks):
            assert b"".join([chunk async for chunk in chunks]) == data
        gateway = Mock(upload=AsyncMock(side_effect=upload), inbound=AsyncMock())
        await adapter.forward_parts("e", "1", "1", "private", None, {"mid": "m", "attachments": [
            {"type": "audio", "payload": {"token": "t", "url": "https://au.oneme.ru/old"}}
        ]}, gateway)
        adapter.api.assert_awaited_once_with("GET", "/messages/m")
        assert gateway.inbound.await_args.args[0]["kind"] == "voice"
        adapter.api = AsyncMock(return_value={"urls": {"mp4_720": "https://media.okcdn.ru/v"}})
        http.get = Mock(return_value=Response(b"video", mime="video/mp4"))
        gateway.upload = AsyncMock()
        await adapter.forward_parts("v", "1", "1", "private", None, {"mid": "v", "attachments": [
            {"type": "video", "payload": {"token": "v"}}
        ]}, gateway)
        adapter.api.assert_awaited_once_with("GET", "/videos/v")
        assert gateway.inbound.await_args.args[0]["media"]["file_name"] == "video.mp4"
    asyncio.run(run())


def test_max_media_redirect_does_not_fetch_untrusted_destination():
    async def run():
        http = Mock(get=Mock(return_value=Response(status=302, headers={"Location": "https://127.0.0.1/file"})))
        adapter = MaxAdapter(http, "test")
        gateway = Mock(upload=AsyncMock())
        assert await adapter.archive_url("https://au.oneme.ru/media", "e", "audio", "", gateway) is None
        assert http.get.call_count == 1
        gateway.upload.assert_not_awaited()
        for url in ("http://au.oneme.ru/x", "https://oneme.ru.evil.test/x", "https://user@au.oneme.ru/x",
                    "https://au.oneme.ru:8443/x", "https://127.0.0.1/x"):
            assert not trusted_media_url(url)
    asyncio.run(run())


def test_telegram_accepts_file_without_reported_size():
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.max_attachment_bytes = 20 * 1024**2
        adapter.bot = SimpleNamespace(get_file=AsyncMock(return_value=SimpleNamespace(
            file_size=None, file_path="voice.ogg")))
        async def chunks(path):
            yield b"OggS"
        adapter.chunks = chunks
        async def upload(ident, stream):
            assert b"".join([chunk async for chunk in stream]) == b"OggS"
        gateway = SimpleNamespace(upload=AsyncMock(side_effect=upload))
        event = {"id": "e"}
        await adapter._attach_media(event, "voice", {"file_id": "f"}, gateway)
        assert event["media"]["mime_type"] == "audio/ogg"
        assert not event.get("media_unavailable")
    asyncio.run(run())

@pytest.mark.parametrize("kind,mime,name,method,field", [
    ("photo", "image/png", "photo.png", "send_photo", "photo"),
    ("document", "application/pdf", "file.pdf", "send_document", "document"),
    ("voice", "audio/ogg", "voice.ogg", "send_voice", "voice"),
    ("audio", "audio/mpeg", "audio.mp3", "send_audio", "audio"),
    ("video", "video/mp4", "video.mp4", "send_video", "video"),
    ("video_note", "video/mp4", "circle.mp4", "send_video", "video"),
    ("sticker", "image/webp", "sticker.webp", "send_document", "document"),
    ("animation", "image/gif", "gif.gif", "send_animation", "animation"),
])
@pytest.mark.parametrize("group", [False, True])
def test_telegram_media_outbound_uses_correct_api_and_route(kind, mime, name, method, field, group):
    from aiogram.types import URLInputFile

    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.max_attachment_bytes = 20 * 1024**2
        adapter.bot = SimpleNamespace(**{
            key: AsyncMock(return_value=SimpleNamespace(message_id=12))
            for key in ("send_photo", "send_document", "send_voice", "send_audio",
                        "send_video", "send_animation")
        })
        gateway = Mock(headers={}, media_url=lambda _: "http://core/media")
        job = {"id": "j", "chat_id": "-1001" if group else "123",
               "thread_id": "47" if group else None, "kind": kind, "text": "Caption",
               "media": {"file_name": name, "mime_type": mime, "file_size": 10}}
        assert await adapter.send(job, gateway) == 12
        call = getattr(adapter.bot, method).await_args
        assert isinstance(call.kwargs[field], URLInputFile)
        assert call.kwargs["chat_id"] == int(job["chat_id"])
        assert call.kwargs.get("message_thread_id") == (47 if group else None)
        assert call.kwargs["caption"] == "Caption"
    asyncio.run(run())


@pytest.mark.parametrize("kind", ["photo", "document", "voice", "audio", "video", "video_note", "sticker", "animation"])
def test_telegram_inbound_all_attachment_kinds_preserve_bytes(kind):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.max_attachment_bytes = 20 * 1024**2
        adapter.bot = SimpleNamespace(get_file=AsyncMock(return_value=SimpleNamespace(
            file_size=5, file_path="media")))
        async def chunks(path):
            yield b"media"
        adapter.chunks = chunks
        async def upload(ident, stream):
            assert b"".join([chunk async for chunk in stream]) == b"media"
        gateway = SimpleNamespace(upload=AsyncMock(side_effect=upload))
        event = {"id": "e", "text": ""}
        attachment = {"file_id": "f", "file_size": 5}
        await adapter._set_message_content(event, {kind: [attachment] if kind == "photo" else attachment}, gateway)
        assert event["kind"] == kind
        assert event.get("media")
        assert not event.get("media_unavailable")
        gateway.upload.assert_awaited_once()
    asyncio.run(run())

def test_max_video_real_multipart_has_content_length_and_retries_same_token(monkeypatch, tmp_path):
    from aiohttp import ClientSession, web

    from connectors.max import adapter as module

    async def run():
        # Larger than the 32 MiB container tmpfs; compare the exact streamed bytes.
        video = b"0000ftypisom" + b"video" * (8 * 1024**2)
        uploads = []
        sends = []
        pauses = []

        async def original(request):
            return web.Response(body=video, content_type="application/octet-stream")

        async def ticket(request):
            assert request.query["type"] == "video"
            return web.json_response({"url": base + "/upload", "token": "video-token"})

        async def upload(request):
            assert request.headers.get("Content-Length")
            assert "Transfer-Encoding" not in request.headers
            multipart = await request.multipart()
            part = await multipart.next()
            assert part.name == "data"
            assert part.filename == "lesson.mp4"
            assert part.headers["Content-Type"] == "video/mp4"
            import hashlib
            digest = hashlib.sha256()
            size = 0
            while chunk := await part.read_chunk(65536):
                digest.update(chunk)
                size += len(chunk)
            uploads.append((size, digest.hexdigest()))
            assert await multipart.next() is None
            return web.Response(text="<retval>1</retval>")

        async def send(request):
            assert request.query["user_id"] == "123"
            sends.append(await request.json())
            if len(sends) < 3:
                return web.json_response({"code": "attachment.not.ready"}, status=400)
            return web.json_response({"message": {"body": {"mid": "sent"}}})

        async def sleep(seconds):
            pauses.append(seconds)

        app = web.Application(client_max_size=len(video) + 1024**2)
        app.router.add_get("/original", original)
        app.router.add_post("/uploads", ticket)
        app.router.add_post("/upload", upload)
        app.router.add_post("/messages", send)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        base = "http://127.0.0.1:" + str(runner.addresses[0][1])
        monkeypatch.setattr(module, "API", base)
        monkeypatch.setattr(module, "trusted_media_url", lambda url: url == base + "/upload")
        # Patch only the adapter sleep, not aiohttp's shared asyncio module.
        monkeypatch.setattr(module, "asyncio", SimpleNamespace(
            sleep=sleep, to_thread=asyncio.to_thread, TimeoutError=asyncio.TimeoutError))
        try:
            async with ClientSession() as http:
                adapter = MaxAdapter(http, "test", staging_dir=tmp_path)
                gateway = Mock(headers={}, media_url=lambda _: base + "/original")
                job = {"id": "j", "recipient": "123", "kind": "video", "text": "Admin",
                       "media": {"file_name": "lesson.mp4", "mime_type": "video/mp4",
                                 "file_size": len(video)}}
                assert await adapter.send(job, gateway) == ["sent"]
                import hashlib
                assert uploads == [(len(video), hashlib.sha256(video).hexdigest())]
                assert list(tmp_path.iterdir()) == []
                assert pauses == [2, 4]
                assert all(message["attachments"] == [
                    {"type": "video", "payload": {"token": "video-token"}}
                ] for message in sends)
                gateway.spool.record_delivery_part.assert_called_once_with("j", "sent")
        finally:
            await runner.cleanup()

    asyncio.run(run())


def test_max_video_upload_rejects_unsuccessful_retval_and_never_posts_message():
    from connectors.common.client import DeliveryRejected

    async def run():
        http = Mock(get=Mock(return_value=Response(b"video")),
                    post=Mock(return_value=Response(b"<retval>0</retval>")))
        adapter = MaxAdapter(http, "test")
        adapter.api = AsyncMock(return_value={"url": "https://omub.okcdn.ru/upload", "token": "video"})
        adapter.message = AsyncMock()
        gateway = Mock(headers={}, media_url=lambda _: "http://core/media")
        job = {"id": "j", "recipient": "123", "kind": "video", "text": "Admin",
               "media": {"file_name": "lesson.mp4", "mime_type": "video/mp4"}}
        with pytest.raises(DeliveryRejected, match="did not report success"):
            await adapter.send(job, gateway)
        adapter.message.assert_not_awaited()

    asyncio.run(run())


def test_max_unsupported_video_is_sent_as_original_file():
    from connectors.max.adapter import UnsupportedAttachment

    async def run():
        adapter = MaxAdapter(None, "test")
        adapter.upload_attachment = AsyncMock(side_effect=[
            {"type": "video", "payload": {"token": "video"}},
            {"type": "file", "payload": {"token": "file"}},
        ])
        adapter.message = AsyncMock(side_effect=[UnsupportedAttachment(), "sent"])
        gateway = Mock()
        job = {"id": "j", "recipient": "123", "kind": "video", "text": "Admin",
               "media": {"file_name": "lesson.mp4", "mime_type": "video/mp4"}}
        assert await adapter.send(job, gateway) == ["sent"]
        assert [call.args[2] for call in adapter.upload_attachment.await_args_list] == ["video", "file"]
        assert adapter.message.await_args.args[2] == [{"type": "file", "payload": {"token": "file"}}]
        gateway.spool.record_delivery_part.assert_called_once_with("j", "sent")

    asyncio.run(run())

def test_max_disk_pressure_defers_without_upload_or_message(monkeypatch, tmp_path):
    from connectors.max import adapter as module

    async def run():
        http = Mock()
        adapter = MaxAdapter(http, "test", staging_dir=tmp_path)
        adapter.api = AsyncMock()
        adapter.message = AsyncMock()
        monkeypatch.setattr(module.shutil, "disk_usage", lambda _: SimpleNamespace(free=10))
        job = {"id": "j", "recipient": "123", "kind": "video", "text": "Admin",
               "media": {"file_name": "lesson.mp4", "mime_type": "video/mp4", "file_size": 1024}}
        with pytest.raises(RetryLater) as exc:
            await adapter.send(job, Mock())
        assert exc.value.seconds == 60
        http.get.assert_not_called()
        adapter.api.assert_not_awaited()
        adapter.message.assert_not_awaited()
        assert list(tmp_path.iterdir()) == []

    asyncio.run(run())


def test_max_disk_full_during_staging_is_safe_to_retry(monkeypatch, tmp_path):
    import errno

    from connectors.max import adapter as module

    original = module.tempfile.TemporaryFile
    files = []

    def full_file(*args, **kwargs):
        real = original(*args, **kwargs)
        files.append(real)
        class FullFile:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                real.close()

            def write(self, data):
                raise OSError(errno.ENOSPC, "disk full")

        return FullFile()

    async def run():
        monkeypatch.setattr(module.tempfile, "TemporaryFile", full_file)
        http = Mock(get=Mock(return_value=Response(b"video")))
        adapter = MaxAdapter(http, "test", staging_dir=tmp_path)
        adapter.api = AsyncMock()
        adapter.message = AsyncMock()
        job = {"id": "j", "recipient": "123", "kind": "video", "text": "Admin",
               "media": {"file_name": "lesson.mp4", "mime_type": "video/mp4", "file_size": 10}}
        with pytest.raises(RetryLater):
            await adapter.send(job, Mock(headers={}, media_url=lambda _: "http://core/media"))
        adapter.api.assert_not_awaited()
        adapter.message.assert_not_awaited()
        assert len(files) == 1 and files[0].closed
        assert list(tmp_path.iterdir()) == []

    asyncio.run(run())


def test_max_staging_serializes_concurrent_uploads_and_cleans_on_cancel(tmp_path):
    async def run():
        started = asyncio.Event()
        release = asyncio.Event()

        class SlowContent(Content):
            async def iter_chunked(self, size):
                started.set()
                await release.wait()
                yield b"video"

        first = Response()
        first.content = SlowContent(b"")
        http = Mock(get=Mock(side_effect=[first, Response(b"video")]),
                    post=Mock(return_value=Response(b"<retval>1</retval>")))
        adapter = MaxAdapter(http, "test", staging_dir=tmp_path)
        adapter.api = AsyncMock(return_value={"url": "https://iu.oneme.ru/upload", "token": "token"})
        gateway = Mock(headers={}, media_url=lambda _: "http://core/media")
        job = {"id": "j", "kind": "video", "media": {"file_name": "video.mp4",
               "mime_type": "video/mp4", "file_size": 5}}
        a = asyncio.create_task(adapter.upload_attachment(job, gateway, "video"))
        await started.wait()
        b = asyncio.create_task(adapter.upload_attachment({**job, "id": "j2"}, gateway, "video"))
        try:
            await asyncio.sleep(0)
            assert http.get.call_count == 1
            a.cancel()
            with pytest.raises(asyncio.CancelledError):
                await a
            assert await b == {"type": "video", "payload": {"token": "token"}}
            assert http.get.call_count == 2
            assert list(tmp_path.iterdir()) == []
        finally:
            release.set()
            for task in (a, b):
                if not task.done():
                    task.cancel()
            await asyncio.gather(a, b, return_exceptions=True)

    asyncio.run(run())


def test_max_rejects_oversized_source_before_provider_upload(tmp_path):
    from connectors.common.client import DeliveryRejected

    async def run():
        http = Mock(get=Mock(return_value=Response(b"too many bytes")))
        adapter = MaxAdapter(http, "test", staging_dir=tmp_path)
        adapter.api = AsyncMock()
        job = {"id": "j", "media": {"file_name": "video.mp4", "file_size": 5}}
        with pytest.raises(DeliveryRejected, match="exceeds declared size"):
            await adapter.upload_attachment(job, Mock(headers={}, media_url=lambda _: "http://core/media"), "video")
        adapter.api.assert_not_awaited()
        assert list(tmp_path.iterdir()) == []

    asyncio.run(run())

def test_max_upload_accepts_fragmented_xml_acknowledgement(tmp_path):
    class Fragmented(Content):
        async def read(self, size):
            return await super().read(min(size, 3))

    async def run():
        reply = Response()
        reply.content = Fragmented(b"<retval>1</retval>")
        http = Mock(get=Mock(return_value=Response(b"video")),
                    post=Mock(return_value=reply))
        adapter = MaxAdapter(http, "test", staging_dir=tmp_path)
        adapter.api = AsyncMock(return_value={"url": "https://iu.oneme.ru/upload", "token": "token"})
        job = {"id": "j", "media": {"file_name": "video.mp4", "file_size": 5}}
        assert await adapter.upload_attachment(job, Mock(headers={}, media_url=lambda _: "http://core/media"), "video") == {
            "type": "video", "payload": {"token": "token"}}
        assert list(tmp_path.iterdir()) == []

    asyncio.run(run())


@pytest.mark.parametrize("kind,mime,name,expected,converted", [
    ("photo", "image/jpeg", "a.jpg", "image", None),
    ("document", "image/jpeg", "a.jpeg", "image", None),
    ("photo", "image/png", "a.png", "image", None),
    ("animation", "image/gif", "a.gif", "image", None),
    ("photo", "image/tiff", "a.tiff", "image", None),
    ("document", "application/octet-stream", "a.tif", "image", None),
    ("photo", "image/bmp", "a.bmp", "image", None),
    ("photo", "image/heic", "a.heic", "image", None),
    ("video", "video/mp4", "a.mp4", "video", None),
    ("video", "video/quicktime", "a.mov", "video", None),
    ("video", "video/x-matroska", "a.mkv", "video", None),
    ("video", "video/webm", "a.webm", "video", None),
    ("audio", "audio/mpeg", "a.mp3", "audio", None),
    ("audio", "audio/mp4", "a.m4a", "audio", None),
    ("photo", "image/webp", "image.webp", "image", ".png"),
    ("document", "application/octet-stream", "image.webp", "image", ".png"),
    ("voice", "audio/ogg", "audio.ogg", "audio", ".mp3"),
    ("document", "audio/flac", "audio.flac", "audio", ".mp3"),
    ("audio", "audio/wav", "a.wav", "audio", ".mp3"),
    ("video", "video/x-msvideo", "video.avi", "video", ".mp4"),
    ("document", "video/x-ms-wmv", "video.wmv", "video", ".mp4"),
    ("video_note", "video/mp4", "circle.mp4", "video", None),
    ("document", "application/pdf", "file.pdf", "file", None),
    ("sticker", "application/octet-stream", "sticker.tgs", "file", None),
])
def test_max_native_upload_plan(kind, mime, name, expected, converted):
    from connectors.max.media_conversion import upload_plan
    upload_type, conversion = upload_plan(kind, {"mime_type": mime, "file_name": name})
    assert upload_type == expected
    assert (conversion.suffix if conversion else None) == converted


@pytest.mark.parametrize("extension,kind,mime,fixture_args,signature", [
    (".webp", "photo", "image/webp",
     ["-f", "lavfi", "-i", "color=c=red:s=64x48", "-frames:v", "1", "-c:v", "libwebp"], b"\x89PNG\r\n\x1a\n"),
    (".ogg", "voice", "audio/ogg",
     ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.25", "-c:a", "libopus"], b"ID3"),
    (".avi", "video", "video/x-msvideo",
     ["-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.3", "-c:v", "mpeg4"], b"ftyp"),
])
def test_real_max_media_conversion(extension, kind, mime, fixture_args, signature, tmp_path):
    import shutil
    import subprocess
    import tempfile

    from connectors.max.media_conversion import convert_media, upload_plan

    if not shutil.which("ffmpeg"):
        pytest.skip("FFmpeg is installed in MAX Docker and gateway CI")
    fixture = tmp_path / ("sample" + extension)
    subprocess.run(["ffmpeg", "-v", "error", "-y", *fixture_args, str(fixture)], check=True, timeout=30)
    original = fixture.read_bytes()
    _, conversion = upload_plan(kind, {"file_name": fixture.name, "mime_type": mime})
    with fixture.open("rb") as source, tempfile.TemporaryFile(dir=tmp_path) as target:
        assert asyncio.run(convert_media(source, target, conversion))
        assert signature in target.read(16)
    assert fixture.read_bytes() == original


def test_max_conversion_failure_falls_back_to_original_file(monkeypatch, tmp_path):
    original = b"invalid media fixture"
    async def fail(*args):
        return False
    monkeypatch.setattr("connectors.max.adapter.convert_media", fail)

    async def run():
        http = Mock(get=Mock(side_effect=[Response(original), Response(original)]),
                    post=Mock(return_value=Response(result={"token": "original"})))
        adapter = MaxAdapter(http, "test", staging_dir=tmp_path)
        adapter.api = AsyncMock(return_value={"url": "https://iu.oneme.ru/upload"})
        adapter.message = AsyncMock(return_value="sent")
        gateway = Mock(headers={}, media_url=lambda _: "http://core/media")
        job = {"id": "j", "recipient": "123", "kind": "photo", "text": "Teacher",
               "media": {"file_name": "image.webp", "mime_type": "image/webp", "file_size": len(original)}}
        assert await adapter.send(job, gateway) == ["sent"]
        adapter.api.assert_awaited_once_with("POST", "/uploads", params={"type": "file"})
        assert adapter.message.await_args.args[2] == [{"type": "file", "payload": {"token": "original"}}]
        assert http.get.call_count == 2
        assert list(tmp_path.iterdir()) == []
    asyncio.run(run())
