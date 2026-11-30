"""Single Core gateway backed by NATS request/reply and JetStream."""
import asyncio
import hashlib
import json
import logging
import os
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from hmac import compare_digest
from pathlib import Path
from uuid import uuid4

import nats
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from nats.errors import TimeoutError as NatsTimeout
from nats.js.api import (
    AckPolicy,
    ConsumerConfig,
    DiscardPolicy,
    RetentionPolicy,
    StorageType,
    StreamConfig,
)
from nats.js.errors import NotFoundError
from sqlalchemy import func, select

from app.core.database import SessionLocal, begin_serialized_write
from app.event_hub import subscribe_chat_updates, unsubscribe_chat_updates
from app.infrastructure.storage.media import (
    MAX_ATTACHMENT_BYTES,
    MEDIA_DIR,
    provider_attachment_limit,
)
from app.migrations.runtime_split import initialize_runtime_storage
from app.models import (
    ConnectorDeletion,
    ConnectorDelivery,
    Conversation,
    ExternalEndpoint,
    MessengerAccount,
)
from app.modules.communication.outbox import (
    PENDING,
    authorized_job,
    get_job,
    now_utc,
    record_result,
)

from . import transport
from .contracts import PREFIX, STREAM, decode, encode, identifier, platforms
from .operations import receive_message, rpc

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/internal/bots", include_in_schema=False)


def media_path(platform, event_id):
    relative = Path("connector") / platform / hashlib.sha256(event_id.encode()).hexdigest()
    return MEDIA_DIR / relative, relative.as_posix()


class BotsGateway:
    def __init__(self):
        self.platforms = platforms(os.getenv("BOTS_PLATFORMS", ""))
        self.nc = None
        self.js = None
        self.task = None
        self.ready = False
        self.outbox_wakeup = asyncio.Event()
        self.diagnostics = {}
        self.connectors = {}
        self._db_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="bots-db")
        self._db_slot = asyncio.Semaphore(1)
        self._read_slot = asyncio.Semaphore(1)
        self._loop = None
        self._projection_cursors = {}
        self._projection_more = False

    def wake_outbox(self):
        if self._loop and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self.outbox_wakeup.set)

    async def run_db(self, work, *args, read_only=False):
        # Чтение и запись используют отдельные слоты.
        slot = self._read_slot if read_only else self._db_slot
        async with slot:
            future = asyncio.get_running_loop().run_in_executor(self._db_executor, partial(work, *args))
            try:
                return await asyncio.shield(future)
            except asyncio.CancelledError:
                try:
                    await future
                except Exception:
                    logger.exception("Gateway DB operation failed during shutdown")
                raise

    async def start(self):
        self._loop = asyncio.get_running_loop()
        if self.platforms:
            self.task = asyncio.create_task(self.run(), name="bots-nats")

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        await asyncio.to_thread(self._db_executor.shutdown, wait=True, cancel_futures=True)

    async def setup(self):
        self._loop = asyncio.get_running_loop()
        await self.run_db(initialize_runtime_storage)
        self.nc = await nats.connect(
            servers=[os.environ["BOTS_NATS_URL"]],
            user=os.environ["BOTS_NATS_USER"], password=os.environ["BOTS_NATS_PASSWORD"],
            connect_timeout=3, max_reconnect_attempts=-1,
            inbox_prefix=b"_INBOX.core",
        )
        self.js = self.nc.jetstream(timeout=5)
        subjects = [f"{PREFIX}.{direction}.*" for direction in ("inbound", "outbound", "delivery")]
        recreated = False
        try:
            info = await self.js.stream_info(STREAM)
        except NotFoundError:
            recreated = True
            await self.js.add_stream(config=StreamConfig(name=STREAM, subjects=subjects,
                retention=RetentionPolicy.WORK_QUEUE, storage=StorageType.FILE,
                discard=DiscardPolicy.NEW, max_bytes=1024 ** 3, max_msg_size=256 * 1024,
                duplicate_window=600))
        else:
            if set(info.config.subjects) != set(subjects) or info.config.retention != RetentionPolicy.WORK_QUEUE:
                raise RuntimeError("existing connector stream has incompatible configuration")
        for platform in self.platforms:
            for direction in ("inbound", "outbound", "delivery"):
                name = f"{direction}-{platform}"
                subject = f"{PREFIX}.{direction}.{platform}"
                try:
                    info = await self.js.consumer_info(STREAM, name)
                except NotFoundError:
                    await self.js.add_consumer(STREAM, config=ConsumerConfig(
                        durable_name=name, filter_subject=subject, ack_policy=AckPolicy.EXPLICIT,
                        ack_wait=120, max_ack_pending=16 if direction == "outbound" else 1))
                else:
                    if info.config.filter_subject != subject:
                        raise RuntimeError("existing consumer filter incompatible")
                    if direction == "outbound" and info.config.max_ack_pending != 16:
                        info.config.max_ack_pending = 16
                        await self.js.add_consumer(STREAM, config=info.config)
            await self.nc.subscribe(f"{PREFIX}.rpc.{platform}.>", cb=self.handle_rpc)
            await self.nc.subscribe(f"{PREFIX}.health.{platform}", cb=self.handle_health)
        if recreated:
            # После создания потока восстанавливаем задания из базы.
            await self.run_db(self._reset_broker_sequences)
        await self.nc.flush()

    def _reset_broker_sequences(self):
        transport.reset_sequences(self.platforms)

    @staticmethod
    def _rpc(platform, operation, payload):
        with SessionLocal() as db:
            db.info["gateway_runtime"] = True
            if operation in {"endpoint.bind", "account.bind", "account.unlinked_notice",
                             "account.invalid_code_notice"}:
                begin_serialized_write(db)
            return rpc(db, platform, operation, payload)

    def _consume_event(self, platform, direction, payload):
        with SessionLocal() as db:
            begin_serialized_write(db)
            if direction == "inbound":
                receive_message(db, platform, payload, self.platforms, media_path)
                if platform == "telegram" and payload.get("pending_topic") is True and payload.get("channel") == "group":
                    # Подтверждаем только актуальную привязку.
                    endpoint = db.execute(select(ExternalEndpoint.chat_id, ExternalEndpoint.thread_id)
                        .join(MessengerAccount, (MessengerAccount.platform == ExternalEndpoint.platform)
                              & (MessengerAccount.user_id == ExternalEndpoint.user_id))
                        .where(ExternalEndpoint.platform == platform, MessengerAccount.status == "linked",
                               MessengerAccount.external_user_id == payload.get("actor"))).one_or_none()
                    return {"route_confirmed": endpoint == (payload.get("chat_id"), payload.get("thread_id"))}
            else:
                job = get_job(db, identifier(payload.get("id")), for_update=True)
                status = payload.get("status")
                if not job or job.platform != platform:
                    return False
                if status not in {"delivered", "failed", "unknown", "cancelled"}:
                    raise ValueError("invalid result")
                ids = payload.get("external_message_ids")
                if ids is not None:
                    if not isinstance(ids, list) or not 0 < len(ids) <= 32 or isinstance(job, ConnectorDeletion):
                        raise ValueError("invalid delivery parts")
                    ids = list(dict.fromkeys(identifier(ident) for ident in ids))
                external_id = ids[0] if ids else (
                    identifier(payload.get("external_message_id")) if status == "delivered" else None)
                record_result(db, job, status, external_id, external_ids=ids)
        if direction == "delivery":
            transport.forget(payload["id"])
        return True

    def _candidates(self, project):
        with SessionLocal() as db:
            if project:
                self._projection_cursors, self._projection_more = transport.project_pending(
                    db, self.platforms, self._projection_cursors)
            return transport.candidates(db, self.platforms)

    _mark_published_batch = staticmethod(transport.mark_published_batch)

    def _queue_stats(self):
        stats = {}
        with SessionLocal() as db:
            for model, name in ((ConnectorDelivery, "send"), (ConnectorDeletion, "delete")):
                rows = db.execute(select(model.platform, model.status, func.count(), func.min(model.created_at))
                    .where(model.platform.in_(self.platforms)).group_by(model.platform, model.status)).all()
                for platform, status, count, oldest in rows:
                    data = stats.setdefault(platform, {}).setdefault(name, {})
                    data[status] = {"count": count, "oldest": oldest.isoformat() if oldest else None}
        return stats

    def _panel_targets(self, conversation_id):
        with SessionLocal() as db:
            chat = db.get(Conversation, conversation_id)
            if not chat:
                return []
            actors = db.scalars(select(MessengerAccount).where(
                MessengerAccount.user_id == chat.teacher_id,
                MessengerAccount.status == "linked",
                MessengerAccount.platform.in_(self.platforms))).all()
            return [(account.platform, account.external_user_id) for account in actors]

    async def handle_health(self, msg):
        try:
            platform = msg.subject.split(".")[-1]
            payload = decode(msg.data)
            # Диагностика не содержит сообщений и внешних ID.
            stats = {k: int(payload[k]) for k in ("raw_pending", "inbound_pending", "active", "buffered")
                     if isinstance(payload.get(k), int) and 0 <= payload[k] <= 1000000}
            if platform == "max":
                status = payload.get("webhook_status")
                if status in ("starting", "active", "recovering", "degraded"):
                    stats["webhook_status"] = status
                for field in ("webhook_last_check", "webhook_last_success", "webhook_last_event",
                              "webhook_next_check", "webhook_recoveries", "webhook_failures"):
                    value = payload.get(field)
                    if type(value) is int and 0 <= value <= 10000000000:
                        stats[field] = value
                    elif value is None and field in payload:
                        stats[field] = None
            self.connectors[platform] = {**stats, "seen": now_utc().isoformat()}
        except (ValueError, TypeError, KeyError):
            pass

    async def handle_rpc(self, msg):
        parts = msg.subject.split(".")
        platform, operation = parts[3], ".".join(parts[4:])
        try:
            result = await self.run_db(self._rpc, platform, operation, decode(msg.data))
            response = {"ok": True, "result": result}
            data = encode(response)
        except HTTPException as exc:
            data = encode({"ok": False, "code": exc.status_code, "error": str(exc.detail)})
        except (ValueError, TypeError, KeyError):
            data = encode({"ok": False, "code": 400, "error": "invalid request"})
        except Exception as exc:  # noqa: BLE001 - RPC boundary
            logger.warning("Connector RPC failed: %s", type(exc).__name__)
            data = encode({"ok": False, "code": 503, "error": "temporarily unavailable"})
        if msg.reply:
            await msg.respond(data)

    async def consume(self, platform, direction):
        sub = await self.js.pull_subscribe_bind(consumer=f"{direction}-{platform}", stream=STREAM)
        while True:
            try:
                messages = await sub.fetch(1, timeout=2)
            except NatsTimeout:
                continue
            for msg in messages:
                payload = {}
                try:
                    payload = decode(msg.data)
                    result = await self.run_db(self._consume_event, platform, direction, payload)
                    if not result:
                        await msg.term()
                        continue
                    self.outbox_wakeup.set()
                    if direction == "inbound":
                        await self.nc.publish(f"{PREFIX}.accepted.{platform}", encode({
                            "id": payload["id"], "ok": True, **(result if isinstance(result, dict) else {})}))
                    await msg.ack_sync()
                except (HTTPException, ValueError, TypeError, KeyError) as exc:
                    logger.warning("Rejected connector event platform=%s type=%s", platform, type(exc).__name__)
                    if direction == "inbound" and isinstance(payload.get("id"), str):
                        await self.nc.publish(f"{PREFIX}.accepted.{platform}", encode({"id": payload["id"], "ok": False}))
                    await msg.term()
                except Exception as exc:  # noqa: BLE001 - retry transient broker/DB failures
                    logger.warning("Connector event processing will retry: %s", type(exc).__name__)
                    await msg.nak(delay=5)

    async def publish_route_batch(self, entries):
        """Publish independent destinations concurrently, in order within a route."""
        routes = {}
        for entry in entries:
            _, platform, chat, thread, *_ = entry
            routes.setdefault((platform, chat, thread), []).append(entry)
        slots = asyncio.Semaphore(8)

        async def publish_route(route_entries):
            acknowledged = []
            async with slots:
                for job_id, platform, chat, thread, status, heavy, previous_seq in route_entries:
                    dedup = job_id if status == "queued" else f"{job_id}:recover:{int(now_utc().timestamp()) // 60}"
                    try:
                        if status != "queued" and previous_seq is not None:
                            try:
                                previous = await self.js.get_msg(STREAM, seq=previous_seq)
                            except NotFoundError:
                                previous = None
                            if previous and previous.subject == f"{PREFIX}.outbound.{platform}" and decode(previous.data).get("id") == job_id:
                                acknowledged.append((job_id, None))
                                continue
                        ack = await self.js.publish(f"{PREFIX}.outbound.{platform}",
                            encode({"id": job_id, "route": [chat, thread], "heavy": heavy}),
                            headers={"Nats-Msg-Id": dedup})
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001 - isolate route failures, retry durable outbox
                        # Оставляем адрес в очереди; остальные продолжаем.
                        logger.warning("Outbox publication delayed platform=%s endpoint=%s error=%s",
                                       platform, "group" if thread else "private", type(exc).__name__)
                        break
                    acknowledged.append((job_id, ack.seq))
            return acknowledged

        batches = await asyncio.gather(*(publish_route(items) for items in routes.values()))
        return [ack for batch in batches for ack in batch]

    async def publish_outbox(self):
        project = True
        last_scan = 0.0
        loop = asyncio.get_running_loop()
        while True:
            project = project or self.outbox_wakeup.is_set() or self._projection_more or loop.time() - last_scan >= 60
            self.outbox_wakeup.clear()
            if project:
                last_scan = loop.time()
            entries = await self.run_db(self._candidates, project)
            project = False
            acknowledgements = await self.publish_route_batch(entries)
            if acknowledgements:
                await self.run_db(self._mark_published_batch, acknowledgements)
            if entries and len(acknowledgements) < len(entries):
                # При перегрузке брокера ждём, не повторяя готовые отправки.
                try:
                    await asyncio.wait_for(self.outbox_wakeup.wait(), 1)
                except TimeoutError:
                    pass
            elif not entries and self._projection_more:
                await asyncio.sleep(.05)
            elif not entries:
                try:
                    await asyncio.wait_for(self.outbox_wakeup.wait(), 10)
                except TimeoutError:
                    pass

    async def collect_diagnostics(self):
        while True:
            stats = await self.run_db(self._queue_stats, read_only=True)
            self.diagnostics = stats
            for platform in self.platforms:
                pending = sum(v["count"] for d in stats.get(platform, {}).values() for k, v in d.items() if k in PENDING)
                if pending:
                    logger.info("Connector queue platform=%s pending=%d", platform, pending)
            await asyncio.sleep(60)

    async def refresh_panels(self):
        # События интерфейса необязательны; задания хранятся в JetStream.
        queue = subscribe_chat_updates({"role": "admin"})
        try:
            while True:
                event = json.loads(await queue.get())
                if event.get("conversation_type") != "conversation" or event.get("action") not in {"upsert", "delete", "read"}:
                    continue
                targets = await self.run_db(self._panel_targets, event["conversation_id"], read_only=True)
                for platform, actor in targets:
                    await self.nc.publish(f"{PREFIX}.ui.{platform}", encode({"actor": actor}))
        finally:
            unsubscribe_chat_updates(queue)

    async def run(self):
        while True:
            workers = []
            try:
                await self.setup()
                workers = [asyncio.create_task(self.consume(p, direction))
                           for p in self.platforms for direction in ("inbound", "delivery")]
                workers.append(asyncio.create_task(self.publish_outbox()))
                workers.append(asyncio.create_task(self.refresh_panels()))
                workers.append(asyncio.create_task(self.collect_diagnostics()))
                self.ready = True
                done, _ = await asyncio.wait(workers, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - Core stays online when broker unavailable
                logger.warning("NATS gateway unavailable: %s", type(exc).__name__)
            finally:
                self.ready = False
                for task in workers:
                    task.cancel()
                await asyncio.gather(*workers, return_exceptions=True)
                if self.nc:
                    await self.nc.close()
                self.nc = None
            await asyncio.sleep(3)


def require_connector(request, platform):
    gateway = getattr(request.app.state, "bots_gateway", None)
    if not gateway or platform not in gateway.platforms:
        raise HTTPException(403)
    expected = os.getenv("BOTS_MEDIA_SECRET_" + platform.upper().replace("-", "_"), "")
    received = request.headers.get("authorization", "")
    if len(expected) < 32 or not compare_digest(received.encode(), ("Bearer " + expected).encode()):
        raise HTTPException(403)


@router.put("/media/{platform}/inbound/{event_id}")
async def upload_media(request: Request, platform: str, event_id: str):
    require_connector(request, platform)
    if not event_id or len(event_id) > 200:
        raise HTTPException(400)
    target, _ = media_path(platform, event_id)
    if target.is_file():
        return {"size": target.stat().st_size}
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = target.with_name(target.name + "." + uuid4().hex + ".part")
    count = 0
    limit = provider_attachment_limit(platform)
    try:
        with staging.open("xb") as stream:
            async for chunk in request.stream():
                count += len(chunk)
                if count > limit:
                    raise HTTPException(413)
                await asyncio.to_thread(stream.write, chunk)
        if count == 0:
            raise HTTPException(400)
        # Не заменяем файл, уже сохранённый предыдущей попыткой.
        try:
            os.link(staging, target)
        except FileExistsError:
            pass
        return {"size": target.stat().st_size}
    finally:
        staging.unlink(missing_ok=True)


def _download_media(platform, job_id):
    with SessionLocal() as db:
        job = db.get(ConnectorDelivery, job_id)
        if not job or job.platform != platform or job.status not in PENDING:
            raise HTTPException(404)
        row = authorized_job(db, job)
        if row is None:
            raise HTTPException(404)
        key = (json.loads(row.metadata_json or "{}").get("media") or {}).get("local_path")
    if not key:
        raise HTTPException(404)
    root = MEDIA_DIR.resolve()
    path = (root / key).resolve()
    if root not in path.parents or not path.is_file() or path.stat().st_size > MAX_ATTACHMENT_BYTES:
        raise HTTPException(404)
    if path.stat().st_size > provider_attachment_limit(platform):
        raise HTTPException(413, "attachment exceeds provider limit")
    return FileResponse(path, media_type="application/octet-stream")


@router.get("/media/{platform}/outbound/{job_id}")
async def download_media(request: Request, platform: str, job_id: str):
    require_connector(request, platform)
    return await request.app.state.bots_gateway.run_db(_download_media, platform, job_id)
