"""Local MAX Bot API adapter for private school conversations."""
import asyncio
import errno
import hashlib
import json
import logging
import mimetypes
import re
import shutil
import tempfile
import time
from asyncio import Lock
from collections import OrderedDict
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit

import aiohttp

from connectors.common.client import DeliveryRejected, RetryLater
from connectors.common.commands import (
    BACK,
    NEXT,
    PREVIOUS,
    REFRESH,
    SELECT_RECIPIENT,
    STALE_PANEL,
    Commands,
    callback_action,
    connection_code,
    explicit_connection_code,
    menu_page,
    navigation,
    panel_revision,
    recipient_ready,
)
from connectors.common.media_formats import FILE_KINDS, delivery_text, max_inbound_kind
from connectors.common.panel_text import (
    NO_TEACHER,
    WEB_MANAGEMENT,
    binding_conflict,
    notify_invalid_code,
    notify_unlinked,
    student_panel_text,
    teacher_panel_text,
)
from connectors.max.media_conversion import convert_media, converted_name, upload_plan

logger = logging.getLogger(__name__)
API = "https://platform-api2.max.ru"
MAX_UPLOAD_BYTES = 888 * 1024**2
MEDIA_DISK_RESERVE = 128 * 1024**2
MEDIA_DISK_CHECK_INTERVAL = 8 * 1024**2
MEDIA_HTTP_TIMEOUT = aiohttp.ClientTimeout(total=1800, connect=30, sock_read=120)
MEDIA_PROCESSING_LIMIT = 300


def require_staging_space(directory, needed):
    if shutil.disk_usage(directory).free < needed + MEDIA_DISK_RESERVE:
        logger.warning("MAX media staging has insufficient free disk space; delivery deferred")
        raise RetryLater(60)


class AttachmentNotReady(RetryLater):
    """MAX explicitly rejected a message because the uploaded file is processing."""


class UnsupportedAttachment(DeliveryRejected):
    """MAX explicitly refused an attachment format; sending as a file is safe."""
KINDS = {"image", "video", "audio", "file", "sticker"}
MEDIA_HOSTS = ("max.ru", "oneme.ru", "okcdn.ru", "mycdn.me", "vkuser.net")


def trusted_media_url(url):
    if not isinstance(url, str):
        return False
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        return (parts.scheme == "https" and parts.port in (None, 443)
                and not parts.username and not parts.password
                and any(host == domain or host.endswith("." + domain) for domain in MEDIA_HOSTS))
    except ValueError:
        return False


def valid_share_url(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 2048 or any(
        c.isspace() or ord(c) < 32 or c in '<>"\\' for c in value
    ):
        return False
    try:
        url = urlsplit(value)
        return (url.scheme.lower() in {"http", "https"} and bool(url.hostname)
                and url.username is None and url.password is None
                and (url.port is None or 1 <= url.port <= 65535))
    except ValueError:
        return False


def first_share_url(text):
    for match in re.finditer(r'https?://[^\s<>"«»]+', text, flags=re.IGNORECASE):
        candidate = match.group().rstrip(".,!?:;")
        while candidate.endswith(")") and candidate.count(")") > candidate.count("("):
            candidate = candidate[:-1].rstrip(".,!?:;")
        while candidate.endswith("]") and candidate.count("]") > candidate.count("["):
            candidate = candidate[:-1].rstrip(".,!?:;")
        if valid_share_url(candidate):
            return candidate
    return None


def preserve_body_links(body):
    text = body.get("text") or ""
    urls = [(part.get("payload") or {}).get("url")
            for part in body.get("attachments") or [] if part.get("type") == "share"]
    urls.extend(item.get("url") for item in body.get("markup") or [] if item.get("type") == "link")
    for url in urls:
        if valid_share_url(url) and url not in text and len(text) + len(url) + 1 <= 12000:
            text = (text + "\n" + url).strip()
    return text


def upload_payload(kind, ticket, result):
    token = ticket.get("token") or result.get("token")
    if not token and kind == "image":
        photos = result.get("photos") or {}
        if isinstance(photos, dict):
            token = next((photo.get("token") for photo in photos.values()
                          if isinstance(photo, dict) and photo.get("token")), None)
    if not isinstance(token, str) or not token:
        raise DeliveryRejected("MAX upload returned no attachment token")
    return {"token": token}


def media_mime(reported, filename, prefix, kind):
    mime = (reported or "").split(";", 1)[0].strip().lower()
    if prefix.startswith(b"OggS") and kind == "audio":
        return "audio/ogg"
    if prefix.startswith(b"ID3") and kind == "audio":
        return "audio/mpeg"
    if len(prefix) >= 12 and prefix[4:8] == b"ftyp" and kind in {"audio", "video"}:
        return "audio/mp4" if kind == "audio" else "video/mp4"
    if mime in {"", "application/octet-stream", "binary/octet-stream"}:
        return mimetypes.guess_type(filename)[0] or "application/octet-stream"
    return mime


async def _media_chunks(prefix, content):
    yield prefix
    async for chunk in content.iter_chunked(65536):
        yield chunk


class MaxAdapter:
    def __init__(self, http, token, *, staging_dir=None):
        self.http = http
        self.staging_dir = Path(staging_dir) if staging_dir is not None else Path(tempfile.gettempdir())
        # Only one staged file per connector, even when two media routes run.
        self.staging_lock = Lock()
        self.headers = {"Authorization": token}
        self.bot_fingerprint = hashlib.sha256(token.encode()).hexdigest()
        self.panel_locks = {}
        self.panel_updated = {}
        self.uploaded_media = OrderedDict()

    async def api(self, method, path, *, params=None, body=None):
        async with self.http.request(method, API + path, params=params, json=body,
                                     headers=self.headers, allow_redirects=False) as response:
            if response.status == 429:
                raise RetryLater(int(response.headers.get("Retry-After", "5")))
            if 400 <= response.status < 500:
                try:
                    error = await response.json(content_type=None)
                except (ValueError, aiohttp.ContentTypeError):
                    error = {}
                error = error if isinstance(error, dict) else {}
                if error.get("code") == "attachment.not.ready":
                    raise AttachmentNotReady(5)
                if response.status == 415 or (response.status == 400 and "file extension is forbidden" in str(error).lower()):
                    raise UnsupportedAttachment("MAX unsupported attachment format")
                raise DeliveryRejected(f"MAX HTTP {response.status}")
            response.raise_for_status()
            result = await response.json()
            if result.get("code") == "attachment.not.ready":
                raise AttachmentNotReady(5)
            if result.get("success") is False:
                raise DeliveryRejected("MAX rejected operation")
            return result

    async def message(self, actor, text, attachments=None, *, group=False, text_format=None):
        data = {"text": text}
        if text_format:
            data["format"] = text_format
        if attachments:
            data["attachments"] = attachments
        params = {"chat_id" if group else "user_id": actor}
        if not text_format and first_share_url(text or ""):
            params["disable_link_preview"] = "false"
        result = await self.api("POST", "/messages", params=params, body=data)
        return result["message"]["body"]["mid"]

    async def upload_attachment(self, job, gateway, kind, *, conversion=None):
        media = job["media"]
        expected = media.get("file_size")
        if isinstance(expected, int) and not 0 < expected <= MAX_UPLOAD_BYTES:
            raise DeliveryRejected("MAX attachment size outside local limit")
        async with self.staging_lock:
            try:
                require_staging_space(self.staging_dir, expected if isinstance(expected, int) else MAX_UPLOAD_BYTES)
                # Anonymous disk-backed files are closed and reclaimed on success,
                # exceptions, cancellation or process termination. Never use /tmp
                # (a 32 MiB tmpfs in the production container).
                with ExitStack() as stack:
                    staged = stack.enter_context(tempfile.TemporaryFile(mode="w+b", dir=self.staging_dir))
                    size = 0
                    next_check = MEDIA_DISK_CHECK_INTERVAL
                    async with self.http.get(gateway.media_url(job["id"]), headers=gateway.headers,
                                             allow_redirects=False, timeout=MEDIA_HTTP_TIMEOUT) as source:
                        source.raise_for_status()
                        async for chunk in source.content.iter_chunked(65536):
                            size += len(chunk)
                            if size > MAX_UPLOAD_BYTES or (isinstance(expected, int) and size > expected):
                                raise DeliveryRejected("MAX source attachment exceeds declared size or limit")
                            if size >= next_check:
                                require_staging_space(self.staging_dir, len(chunk))
                                next_check = size + MEDIA_DISK_CHECK_INTERVAL
                            await asyncio.to_thread(staged.write, chunk)
                    if not size or (isinstance(expected, int) and expected != size):
                        raise DeliveryRejected("MAX source attachment size mismatch")
                    await asyncio.to_thread(staged.seek, 0)
                    filename = media["file_name"]
                    mime = media.get("mime_type") or "application/octet-stream"
                    if conversion:
                        # Keep the original in its own anonymous file. If conversion
                        # is impossible, the caller retries with the original bytes.
                        try:
                            require_staging_space(self.staging_dir, conversion.limit + 1_000_000)
                        except RetryLater as exc:
                            raise UnsupportedAttachment("MAX conversion has insufficient disk space") from exc
                        converted = stack.enter_context(tempfile.TemporaryFile(mode="w+b", dir=self.staging_dir))
                        if not await convert_media(staged, converted, conversion):
                            logger.info("MAX media conversion failed; using original file")
                            raise UnsupportedAttachment("MAX media conversion failed")
                        staged = converted
                        filename = converted_name(filename, conversion)
                        mime = conversion.mime
                    # Fetch the signed upload ticket only after staging the file.
                    ticket = await self.api("POST", "/uploads", params={"type": kind})
                    if not trusted_media_url(ticket.get("url")):
                        raise DeliveryRejected("MAX returned an untrusted upload URL")
                    form = aiohttp.FormData()
                    form.add_field("data", staged, filename=filename, content_type=mime)
                    async with self.http.post(ticket["url"], data=form, allow_redirects=False,
                                              timeout=MEDIA_HTTP_TIMEOUT) as upload:
                        if upload.status == 415:
                            raise UnsupportedAttachment("MAX upload refused attachment format")
                        if upload.status == 400 and kind != "file":
                            # No chat message exists yet; retrying the original as a file is safe.
                            raise UnsupportedAttachment("MAX upload refused native attachment")
                        if 300 <= upload.status < 400:
                            raise DeliveryRejected("MAX unexpected upload redirect")
                        upload.raise_for_status()
                        if kind in {"video", "audio"}:
                            # StreamReader.read(n) may return less than n before EOF.
                            # Read the complete small XML acknowledgement, bounded.
                            raw = bytearray()
                            while len(raw) <= 4096:
                                chunk = await upload.content.read(4097 - len(raw))
                                if not chunk:
                                    break
                                raw.extend(chunk)
                            if len(raw) > 4096 or not re.fullmatch(
                                rb"\s*(?:<\?xml[^?]*\?>\s*)?<retval>\s*1\s*</retval>\s*", raw
                            ):
                                raise DeliveryRejected("MAX audio/video upload did not report success")
                            result = {}
                        else:
                            result = await upload.json(content_type=None)
                return {"type": kind, "payload": upload_payload(kind, ticket, result)}
            except OSError as exc:
                if exc.errno not in {errno.ENOSPC, errno.EDQUOT}:
                    raise
                # No chat message has been posted; retrying cannot duplicate it.
                logger.warning("MAX media staging disk exhausted; delivery deferred")
                raise RetryLater(60) from exc

    async def prepare_attachment(self, job, gateway, *, force_file=False):
        key = job["id"]
        cached = self.uploaded_media.get(key)
        if cached and time.monotonic() - cached[0] < 1800 and (
            not force_file or cached[1]["type"] == "file"
        ):
            return cached[1]
        kind, conversion = ("file", None) if force_file else upload_plan(job["kind"], job["media"])
        try:
            try:
                attachment = await self.upload_attachment(job, gateway, kind, conversion=conversion) if conversion else await self.upload_attachment(job, gateway, kind)
            except UnsupportedAttachment:
                if kind == "file":
                    raise
                attachment = await self.upload_attachment(job, gateway, "file")
        except aiohttp.ClientResponseError as exc:
            # Upload failures cannot create a chat message; retry only temporary errors.
            if exc.status == 429 or exc.status >= 500:
                raise RetryLater(5) from exc
            logger.warning("MAX media upload rejected HTTP=%s kind=%s", exc.status, kind)
            raise DeliveryRejected("MAX attachment upload refused") from exc
        except (TimeoutError, aiohttp.ClientConnectionError) as exc:
            raise RetryLater(5) from exc
        self.uploaded_media[key] = (time.monotonic(), attachment)
        self.uploaded_media.move_to_end(key)
        while len(self.uploaded_media) > 128:
            self.uploaded_media.popitem(last=False)
        return attachment

    async def send_first_part(self, job, gateway, address, text, attachments, group):
        if not attachments:
            url = first_share_url(text)
            if url:
                # The provider creates the card; Core never fetches user URLs.
                try:
                    return await self.message(address, text, [{"type": "share", "payload": {"url": url}}], group=group)
                except DeliveryRejected:
                    # Explicit refusal means no message was created. Preserve the link
                    # as plain text with automatic provider preview enabled.
                    logger.info("MAX link preview refused; sending text")
            return await self.message(address, text, None, group=group)
        key = job["id"]
        # The provider explicitly says the attachment is not ready; no message
        # was created. Retry the same token, with increasing backoff. Do not retry
        # ambiguous failures (connection loss after posting a message).
        delay = 2
        while True:
            try:
                return await self.message(address, text, attachments, group=group)
            except UnsupportedAttachment:
                if attachments[0]["type"] == "file":
                    raise
                attachments = [await self.prepare_attachment(job, gateway, force_file=True)]
                delay = 2
            except AttachmentNotReady:
                started = self.uploaded_media[key][0]
                elapsed = time.monotonic() - started
                if elapsed >= MEDIA_PROCESSING_LIMIT:
                    if attachments[0]["type"] == "file":
                        raise DeliveryRejected("MAX file processing timed out") from None
                    # Processing never completed; preserve the original bytes as a file.
                    attachments = [await self.prepare_attachment(job, gateway, force_file=True)]
                    delay = 2
                else:
                    await asyncio.sleep(min(delay, MEDIA_PROCESSING_LIMIT - elapsed))
                    delay = min(delay * 2, 20)

    async def send(self, job, gateway):
        reference = job.get("max_file") or {}
        native = (reference.get("bot") == self.bot_fingerprint
                  and reference.get("type") in {"image", "audio", "video", "file"}
                  and reference.get("token"))
        # Reuse a native token if the archive is unavailable. Prefer the
        # archived copy otherwise, so native-format conversion still works.
        use_native = bool(native and not job.get("media"))
        attachments = [await self.prepare_attachment(job, gateway)] if job.get("media") else []
        text = (job.get("text") or "") if use_native else delivery_text(job)
        ids = []
        for i in range(0, max(1, len(text)), 4000):
            if i:
                await asyncio.sleep(0.6)
            address = job.get("chat_id") or job["recipient"]
            endpoint_type = job.get("endpoint_type")
            group = endpoint_type == "group" if endpoint_type else address != job["recipient"]
            if not group:
                address = job["recipient"]
            if not i and use_native:
                mid = await self.message(address, text[:4000],
                    [{"type": reference["type"], "payload": {"token": native}}], group=group)
            else:
                mid = await self.send_first_part(job, gateway, address, text[i:i + 4000],
                                                  attachments if not i else [], group)
            gateway.spool.record_delivery_part(job["id"], mid)
            ids.append(mid)
            # Once the first copy exists, never retry it just to send an attachment.
            self.uploaded_media.pop(job["id"], None)
        if job.get("kind") in FILE_KINDS and not (job.get("media") or use_native):
            raise DeliveryRejected("attachment unavailable; text notice delivered")
        return ids

    async def delete(self, job):
        await self.api("DELETE", "/messages", params={"message_id": job["external_message_id"]})

    def inbound_route(self, update):
        if update.get("update_type") == "message_callback":
            callback = update.get("callback") or {}
            return str((callback.get("user") or {}).get("user_id", "")), False
        message = update.get("message") or {}
        sender = message.get("sender") or update.get("user") or {}
        return str(sender.get("user_id", "")), bool(message.get("body", {}).get("attachments"))

    async def _panel_update_delay(self, actor):
        delay = 0.55 - (time.monotonic() - self.panel_updated.get(actor, 0))
        if delay > 0:
            await asyncio.sleep(delay)
        self.panel_updated[actor] = time.monotonic()

    async def refresh_panel(self, actor, gateway, spool, background=False, page=None,
                            force=False):
        actor = str(actor)
        lock = self.panel_locks.setdefault(actor, asyncio.Lock())
        async with lock:
            await self._refresh_panel(actor, gateway, spool, background, page, None, force)

    async def _refresh_panel(self, actor, gateway, spool, background, page, callback_id, force):
        commands = Commands(gateway, spool)
        result = await commands.panel(actor)
        previous = spool.panel(actor) or {}
        page = previous.get("page", 0) if page is None else page
        role = (result.get("account") or {}).get("role")
        if role != "teacher":
            commands.clear(actor)
            stale = set(previous.get("stale_buttons", []))
            if previous.get("role") in {None, "teacher"} and previous.get("mid"):
                stale.update(previous.get("buttons", []))
                if not previous.get("buttons"):
                    stale.update(await self._legacy_panel_buttons(previous))
            if role == "student":
                items = result.get("conversations") or []
                text = student_panel_text(items)
            else:
                text = WEB_MANAGEMENT
            if (not callback_id and not force and previous.get("mid")
                    and previous.get("role") == role and previous.get("text") == text):
                return
            if callback_id:
                await self._panel_update_delay(actor)
                await self.api("POST", "/answers", params={"callback_id": callback_id},
                               body={"message": {"text": text, "attachments": []}})
                mid = previous.get("mid")
            elif previous.get("mid"):
                await self._panel_update_delay(actor)
                try:
                    await self.api("DELETE", "/messages", params={"message_id": previous["mid"]})
                    mid = await self.message(actor, text)
                except DeliveryRejected:
                    try:
                        await self.api("PUT", "/messages", params={"message_id": previous["mid"]},
                                       body={"text": text, "attachments": []})
                        mid = previous["mid"]
                    except DeliveryRejected:
                        return
            else:
                if background:
                    return
                mid = await self.message(actor, text)
            spool.save_panel(actor, {"mid": mid, "text": text, "page": 0, "role": role,
                                     "buttons": [], "stale_buttons": sorted(stale)})
            return

        chat = result.get("chat")
        if commands.selection(actor) is not None and not chat:
            commands.clear(actor)
        visible, page, total = commands.page(result["conversations"], page)
        buttons = [[{"type": "callback", "text": item["name"].strip(),
                     "payload": f"open:{item['id']}"} for item in visible[i:i + 2]]
                   for i in range(0, len(visible), 2)]
        nav = ([{"type": "callback", "text": PREVIOUS, "payload": "previous"}] if page else [])
        if page + 1 < total:
            nav.append({"type": "callback", "text": NEXT, "payload": "next"})
        if nav:
            buttons.append(nav)
        buttons.append([{"type": "callback", "text": BACK, "payload": "back"},
                        {"type": "callback", "text": REFRESH, "payload": "refresh"}])
        actions = [button["payload"] for row in buttons for button in row]
        revision, state = panel_revision(previous, page, chat, actions)
        for row in buttons:
            for button in row:
                button["payload"] = revision + ":" + button["payload"]
        panel_state = {"revision": revision, "navigation_state": state, "actions": actions,
                       "recipient": (chat or {}).get("id")}
        text = teacher_panel_text(chat, visible, page, total, show_placeholder=True)
        keyboard = [{"type": "inline_keyboard", "payload": {"buttons": buttons}}]
        signature = json.dumps(buttons, ensure_ascii=False, separators=(",", ":"))
        labels = [button["text"] for row in buttons for button in row]
        if callback_id:
            await self._panel_update_delay(actor)
            await self.api("POST", "/answers", params={"callback_id": callback_id},
                           body={"message": {"text": text, "attachments": keyboard, "format": "html"}})
            if previous.get("mid"):
                spool.save_panel(actor, {**panel_state, "mid": previous["mid"], "text": text, "page": page,
                                         "role": role, "buttons": labels, "signature": signature})
                return
        elif previous.get("mid") and previous.get("signature") == signature and (background or not force):
            if previous.get("text") == text:
                return
            await self._panel_update_delay(actor)
            try:
                await self.api("PUT", "/messages", params={"message_id": previous["mid"]},
                               body={"text": text, "attachments": keyboard, "format": "html"})
                spool.save_panel(actor, {**panel_state, "mid": previous["mid"], "text": text, "page": page,
                                         "role": role, "buttons": labels, "signature": signature})
                return
            except DeliveryRejected:
                if background:
                    return
        if not background or previous.get("mid"):
            await self._panel_update_delay(actor)
            mid = await self.message(actor, text, keyboard, text_format="html")
            spool.save_panel(actor, {**panel_state, "mid": mid, "text": text, "page": page,
                                     "role": role, "buttons": labels, "signature": signature})
            if previous.get("mid") and previous["mid"] != mid:
                try:
                    await self.api("DELETE", "/messages", params={"message_id": previous["mid"]})
                except DeliveryRejected:
                    pass

    @staticmethod
    def _legacy_buttons(text):
        lines = text.splitlines()
        if not lines or not lines[0].startswith("Ваша группа ·"):
            return []
        return [lines[i].split(" · ", 1)[0] for i in range(1, len(lines), 2) if lines[i].strip()]

    async def _legacy_panel_buttons(self, panel):
        labels = self._legacy_buttons(panel.get("text", ""))
        if panel.get("mid") and panel.get("role") is None:
            try:
                message = await self.api("GET", "/messages/" + str(panel["mid"]))
                body = (message.get("message") or message).get("body") or {}
                labels.extend(
                    button.get("text", "")
                    for attachment in body.get("attachments", [])
                    if attachment.get("type") == "inline_keyboard"
                    for row in (attachment.get("payload") or {}).get("buttons", [])
                    for button in row
                )
            except DeliveryRejected:
                pass
        return [label for label in labels if label]

    @classmethod
    def _stale_action(cls, actor, text, spool):
        panel = spool.panel(actor)
        stale = set(panel.get("stale_buttons", []))
        if panel.get("role") == "teacher":
            stale.update(panel.get("buttons", []))
            if not panel.get("buttons"):
                stale.update(cls._legacy_buttons(panel.get("text", "")))
        return bool(text.strip()) and (
            text.strip() in stale or text.strip() in {BACK, REFRESH, PREVIOUS, NEXT}
        )

    async def handle(self, event_id, update, gateway, spool):
        if update.get("update_type") == "message_callback":
            await self.handle_callback(update, gateway, spool)
            return
        actor, _ = self.inbound_route(update)
        message = update.get("message") or {}
        if not actor or message.get("sender", {}).get("is_bot"):
            return
        commands = Commands(gateway, spool)
        if update["update_type"] == "bot_started":
            account = await commands.confirm_account(actor, await commands.menu(actor))
            if account["account"]:
                await self.show_account(actor, account, gateway, spool)
            else:
                await notify_unlinked(spool, actor, lambda text: self.message(actor, text),
                                      gateway=gateway, explicit=True)
            return
        body = message["body"]
        text = preserve_body_links(body)
        raw_text = (body.get("text") or "").strip()
        words = raw_text.split(maxsplit=1)
        start_code = connection_code(words[1]) if len(words) == 2 and words[0] == "/start" else None
        has_media = any(part.get("type") != "share" for part in body.get("attachments") or [])
        explicit_code = not has_media and (start_code or explicit_connection_code(raw_text))
        recipient = message.get("recipient") or {}
        if recipient.get("chat_type") == "chat" and recipient.get("chat_id") is not None:
            chat = str(recipient["chat_id"])
            if explicit_code or menu_page(raw_text) is not None:
                return
            if text.strip() == "/bind_school_chat":
                result = await gateway.rpc("endpoint.bind", actor=actor, chat_id=chat)
                if result.get("bound"):
                    await self.message(chat, "Группа привязана к ученику. Теперь сюда будут приходить сообщения преподавателя.", group=True)
                return
            route = await gateway.rpc("account.resolve", actor=actor, group=True, chat_id=chat)
            if route.get("route_allowed"):
                await self.forward_parts(event_id, actor, chat, "group", None, body, gateway)
            return
        if recipient.get("chat_type") != "dialog":
            return
        account = await commands.menu(actor)
        if account["account"] is None and not explicit_code:
            account = await commands.confirm_account(actor, account)
        if account["account"] is not None:
            spool.clear_unlinked_notice(actor)
        code = (start_code or connection_code(raw_text)) if not has_media else None
        if code and (explicit_code or account["account"] is None):
            bound = await commands.bind(actor, actor, code)
            if conflict := binding_conflict(bound):
                await self.message(actor, conflict)
                return
            if bound and bound.get("reason") == "already_linked":
                return
            if bound and bound.get("account"):
                commands.clear(actor)
                await self.show_account(actor, bound, gateway, spool)
                return
            await notify_invalid_code(gateway, actor, event_id, lambda text: self.message(actor, text))
            return
        if not account["account"]:
            if not has_media and menu_page(raw_text) is not None:
                await notify_unlinked(spool, actor, lambda text: self.message(actor, text),
                                      gateway=gateway, explicit=True)
            return
        if account["account"].get("role") != "teacher":
            panel = spool.panel(actor)
            if panel.get("role") != account["account"]["role"]:
                await self.refresh_panel(actor, gateway, spool)
            if not has_media and self._stale_action(actor, text, spool):
                return
        role = account["account"]["role"]
        reset_page = menu_page(text) if not has_media else None
        if reset_page is not None:
            commands.clear(actor)
            await self.refresh_panel(actor, gateway, spool, page=reset_page, force=True)
            return
        if role == "teacher" and not has_media:
            current = (spool.panel(actor) or {}).get("page", 0)
            action = await navigation(commands, actor, text, account, current)
            if action is not None:
                page, notice = action
                if notice:
                    await self.message(actor, notice)
                await self.refresh_panel(actor, gateway, spool, page=page)
                return
            if self._stale_action(actor, text, spool):
                await self.message(actor, STALE_PANEL)
                await self.refresh_panel(actor, gateway, spool)
                return
        if role == "teacher" and not recipient_ready(spool, actor, account["conversations"]):
            await self.message(actor, SELECT_RECIPIENT)
            await self.refresh_panel(actor, gateway, spool)
            return
        if role == "student" and not account["conversations"]:
            await self.message(actor, NO_TEACHER)
            return
        if role not in {"teacher", "student"}:
            return
        selection = commands.selection(actor) if role == "teacher" else None
        await self.forward_parts(event_id, actor, actor, "private", selection, body, gateway)

    async def show_account(self, actor, account, gateway, spool):
        spool.clear_unlinked_notice(actor)
        role = account["account"]["role"]
        if role in {"teacher", "student"}:
            await self.refresh_panel(actor, gateway, spool)
        else:
            await self.message(actor, WEB_MANAGEMENT)

    async def handle_callback(self, update, gateway, spool):
        callback = update.get("callback") or {}
        actor = str((callback.get("user") or {}).get("user_id", ""))
        if not actor:
            return
        lock = self.panel_locks.setdefault(actor, asyncio.Lock())
        async with lock:
            await self._handle_panel_action(actor, update.get("message"), callback, gateway, spool)

    async def _handle_panel_action(self, actor, message, callback, gateway, spool):
        panel = spool.panel(actor) or {}
        mid = ((message or {}).get("body") or {}).get("mid")
        payload = callback_action(str(callback.get("payload") or ""), panel)
        callback_id = callback.get("callback_id")
        if not mid or mid != panel.get("mid") or not payload:
            if callback_id:
                await self.api("POST", "/answers", params={"callback_id": callback_id},
                               body={"notification": STALE_PANEL})
            return
        commands = Commands(gateway, spool)
        result = await commands.menu(actor)
        account = result.get("account") or {}
        page = panel.get("page", 0)
        if account.get("role") == "teacher":
            if payload.startswith("open:"):
                ident = payload[5:]
                choice = next((item for item in result["conversations"]
                               if str(item["id"]) == ident), None)
                if choice:
                    await commands.open(actor, choice["id"])
                    page = result["conversations"].index(choice) // 6
            elif payload == "back":
                commands.clear(actor)
            elif payload == "previous":
                commands.clear(actor)
                page -= 1
            elif payload == "next":
                commands.clear(actor)
                page += 1
        else:
            commands.clear(actor)
        await self._refresh_panel(actor, gateway, spool, background=False, page=page,
                                  callback_id=callback_id, force=False)

    async def archive_url(self, url, ident, kind, filename, gateway):
        # Signed provider URLs may redirect to another provider CDN. Check every hop
        # and never forward the bot token or the Core credentials to the CDN.
        for _ in range(5):
            if not trusted_media_url(url):
                return None
            async with self.http.get(url, allow_redirects=False, timeout=MEDIA_HTTP_TIMEOUT) as source:
                if source.status in {301, 302, 303, 307, 308}:
                    url = urljoin(url, source.headers.get("Location", ""))
                    continue
                if source.status in {401, 403, 404, 410}:
                    return None
                if source.status != 200:
                    source.raise_for_status()
                    return None
                prefix = await source.content.read(64)
                if not prefix:
                    return None
                if source.content_type in {"text/html", "application/json"} and not (
                    kind == "file" and mimetypes.guess_type(filename)[0] == source.content_type
                ):
                    return None
                if kind == "video" and (prefix.startswith(b"#EXTM3U") or
                    source.content_type in {"application/vnd.apple.mpegurl", "application/x-mpegurl"}):
                    return None
                mime = media_mime(source.content_type, filename, prefix, kind)

                try:
                    await gateway.upload(ident, _media_chunks(prefix, source.content))
                except aiohttp.ClientResponseError as exc:
                    if exc.status not in {400, 404, 413}:
                        raise
                    return None
                suffix = {"image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif",
                          "image/webp": ".webp", "audio/ogg": ".ogg", "audio/opus": ".opus",
                          "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/wav": ".wav",
                          "video/mp4": ".mp4", "video/webm": ".webm"}.get(mime, "")
                return {"file_name": filename or kind + suffix, "mime_type": mime}
        return None

    async def archive_attachment(self, part, index, body, ident, gateway):
        kind = part["type"]
        payload = part.get("payload") or {}
        filename = payload.get("filename") or part.get("filename") or ""
        media = await self.archive_url(payload.get("url"), ident, kind, filename, gateway)
        if media:
            return media
        # A video may require a separate lookup. For other types, refresh the
        # original message to recover expired or missing signed attachment URLs.
        if kind == "video" and payload.get("token"):
            try:
                video = await self.api("GET", "/videos/" + quote(str(payload["token"]), safe=""))
            except DeliveryRejected:
                video = {}
            urls = video.get("urls") or {}
            for quality in ("1080", "720", "480", "360", "240", "144"):
                if url := urls.get("mp4_" + quality):
                    media = await self.archive_url(url, ident, kind, filename or "video.mp4", gateway)
                    if media:
                        return media
        try:
            fresh = await self.api("GET", "/messages/" + quote(str(body["mid"]), safe=""))
        except DeliveryRejected:
            return None
        fresh_body = (fresh.get("message") or fresh).get("body") or {}
        parts = fresh_body.get("attachments") or []
        token = payload.get("token")
        if token:
            candidates = [p for p in parts if p.get("type") == kind
                          and (p.get("payload") or {}).get("token") == token]
            replacement = candidates[0] if len(candidates) == 1 else None
        else:
            replacement = parts[index] if index < len(parts) and parts[index].get("type") == kind else None
        if not replacement:
            return None
        new = replacement.get("payload") or {}
        return await self.archive_url(new.get("url"), ident, kind,
                                      new.get("filename") or filename, gateway)

    async def forward_parts(self, event_id, actor, chat, channel, selection, body, gateway):
        text = preserve_body_links(body)
        # A share is a link card, not a downloadable media file. Preserve its URL
        # if MAX omitted it from the visible text and keep real attachment indices
        # for archive refreshes and delivery deduplication.
        parts = []
        for index, part in enumerate(body.get("attachments") or []):
            if part.get("type") == "share":
                continue
            parts.append((index, part))
        for position, (index, part) in enumerate(parts or [(0, None)]):
            ident = f"{event_id}.{index}"
            event = {"id": ident, "actor": actor, "chat_id": chat, "channel": channel,
                     "conversation_id": selection, "text": text if position == 0 else "",
                     "external_message_id": body["mid"] + (f".{index}" if index else ""), "kind": "text"}
            if part:
                kind = part["type"]
                if kind in KINDS:
                    payload = part.get("payload") or {}
                    filename = payload.get("filename") or part.get("filename") or ""
                    event["kind"] = max_inbound_kind(kind, "", filename)
                    token = payload.get("token")
                    size = payload.get("size") or part.get("size") or 0
                    if (kind in {"image", "video", "audio", "file"} and isinstance(token, str)
                            and 0 < len(token) <= 2048 and not any(c.isspace() for c in token)
                            and isinstance(size, int) and 0 <= size <= MAX_UPLOAD_BYTES):
                        event["max_file"] = {"bot": self.bot_fingerprint, "type": kind, "token": token}
                    media = await self.archive_attachment(part, index, body, ident, gateway)
                    if media:
                        event["media"] = media
                        event["kind"] = max_inbound_kind(kind, media["mime_type"], media["file_name"])
                        thumbnail = part.get("thumbnail") or payload.get("thumbnail") or {}
                        for key in ("width", "height"):
                            dimension = payload.get(key) or part.get(key) or thumbnail.get(key)
                            if isinstance(dimension, int) and not isinstance(dimension, bool) and 0 < dimension <= 32768:
                                media[key] = dimension
                    else:
                        event["media_unavailable"] = True
                elif kind == "contact":
                    event["kind"] = "contact"
                elif kind == "location":
                    event.update(kind="location", location={k: part[k] for k in ("latitude", "longitude") if k in part})
                else:
                    event["kind"] = "unsupported"
                    event["media_unavailable"] = True
            if event["kind"] != "text" or event["text"].strip():
                await gateway.inbound(event)
