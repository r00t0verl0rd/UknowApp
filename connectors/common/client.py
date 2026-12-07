"""Shared connector client: NATS RPC, JetStream, delivery receipts and HTTP media."""

import asyncio
import json
import logging
import os
import sqlite3
import time
from collections import deque
from typing import Protocol
from urllib.parse import quote

import aiohttp
import nats
from nats.errors import Error as NatsError
from nats.errors import TimeoutError as NatsTimeout

from .contracts import PREFIX, STREAM, encode

logger = logging.getLogger(__name__)


class ProviderAdapter(Protocol):
    async def send(self, job, gateway): ...
    async def delete(self, job): ...
    def inbound_route(self, update): ...
    async def handle(self, event_id, update, gateway, spool): ...
    async def refresh_panel(self, actor, gateway, spool, background=False): ...


class RetryLater(Exception):
    """A temporary failure known to have created no external message."""

    def __init__(self, seconds):
        super().__init__("provider rate limit")
        self.seconds = seconds


class DeliveryRejected(Exception):
    """Provider definitively refused the requested operation."""


class RpcError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def select_heads(pending, active):
    """Choose up to four independent routes, reserve worker slots for light work."""
    busy = set()
    heavy_count = 0
    slots = 8
    for route, _, heavy in active:
        slots -= 1
        busy.add(route)
        heavy_count += heavy
    if slots <= 0 or not pending:
        return []
    slots = min(slots, 4)
    heads = []
    for item in list(pending):
        if len(heads) >= slots:
            break
        _, _, route, heavy = item
        if route in busy:
            continue
        # Не пропускаем ожидающее тяжёлое сообщение на том же адресе.
        busy.add(route)
        if heavy and heavy_count >= 2:
            continue
        heavy_count += bool(heavy)
        heads.append(item)
        pending.remove(item)
    return heads


class GatewayClient:
    def __init__(self, platform, http, spool):
        self.platform = platform
        self.http = http
        self.spool = spool
        self.nc = None
        self.js = None
        self.media_slots = asyncio.Semaphore(2)
        self.ui_pending = set()
        self.ui_wakeup = asyncio.Event()
        self.active_count = 0
        self.buffered_count = 0
        self.inbound_subscription = None
        self.base = os.environ["BOTS_MEDIA_URL"].rstrip("/")
        self.headers = {"Authorization": "Bearer " + os.environ["BOTS_MEDIA_SECRET"]}

    async def connect(self):
        self.nc = await nats.connect(
            servers=[os.environ["BOTS_NATS_URL"]],
            user=os.environ["BOTS_NATS_USER"],
            password=os.environ["BOTS_NATS_PASSWORD"],
            inbox_prefix=("_INBOX." + self.platform).encode(),
            max_reconnect_attempts=-1,
            connect_timeout=3,
        )
        self.js = self.nc.jetstream(timeout=10)
        self.inbound_subscription = await self.nc.subscribe(
            f"{PREFIX}.accepted.{self.platform}", cb=self.accepted
        )
        await self.nc.flush()

    async def close(self):
        if self.nc:
            await self.nc.close()

    async def rpc(self, operation, **payload):
        msg = await self.nc.request(
            f"{PREFIX}.rpc.{self.platform}.{operation}", encode(payload), timeout=10
        )
        response = json.loads(msg.data)
        if not isinstance(response, dict):
            raise TypeError("Invalid Core RPC response")
        if not response.get("ok"):
            raise RpcError(response.get("code", 503), response.get("error", "Core unavailable"))
        return response["result"]

    async def accepted(self, msg):
        try:
            receipt = json.loads(msg.data)
            ident = receipt["id"]
            if not isinstance(ident, str) or not isinstance(receipt.get("ok"), bool):
                return
            if self.spool.accept_inbound(
                ident,
                route_confirmed=receipt["ok"] and receipt.get("route_confirmed") is True,
                accepted=receipt["ok"],
            ):
                self.ui_wakeup.set()
            if not receipt["ok"]:
                logger.warning("Core rejected normalized inbound event")
        except (ValueError, KeyError, TypeError):
            logger.warning("Invalid inbound acknowledgement")

    async def inbound(self, event):
        # Сохраняем событие до подтверждения провайдеру; PubAck недостаточно.
        self.spool.remember_inbound(event)

    async def publish_inbound(self):
        while True:
            self.spool.inbound_changed.clear()
            items = self.spool.pending_inbound()
            for ident, event, previous in items:
                dedup = self.platform + ":" + ident
                if previous is not None:
                    dedup += ":recover:" + str(int(time.time()) // 60)
                try:
                    await self.js.publish(
                        f"{PREFIX}.inbound.{self.platform}",
                        encode(event),
                        headers={"Nats-Msg-Id": dedup},
                    )
                    self.spool.mark_published(ident)
                except asyncio.CancelledError:
                    raise
                except (NatsError, OSError, sqlite3.Error) as exc:
                    logger.warning("Inbound publication delayed: %s", type(exc).__name__)
                    await asyncio.sleep(5)
                    break
            if not items:
                try:
                    await asyncio.wait_for(self.spool.inbound_changed.wait(), 30)
                except TimeoutError:
                    pass

    async def report_health(self, extra=None):
        while True:
            try:
                await self.nc.publish(
                    f"{PREFIX}.health.{self.platform}",
                    encode(
                        {
                            "raw_pending": self.spool.count(),
                            "inbound_pending": self.spool.inbound_count(),
                            "active": self.active_count,
                            "buffered": self.buffered_count,
                            **(extra() if extra is not None else {}),
                        }
                    ),
                )
            except (NatsError, OSError, sqlite3.Error) as exc:
                logger.debug("Connector diagnostics unavailable: %s", type(exc).__name__)
            await asyncio.sleep(15)

    async def upload(self, event_id, chunks):
        async with self.http.put(
            f"{self.base}/internal/bots/media/{self.platform}/inbound/{quote(event_id, safe='')}",
            headers=self.headers,
            data=chunks,
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=1800, connect=30, sock_read=120),
        ) as response:
            response.raise_for_status()

    def media_url(self, job):
        return f"{self.base}/internal/bots/media/{self.platform}/outbound/{job}"

    @staticmethod
    async def extend_ack(msg):
        while True:
            await asyncio.sleep(30)
            await msg.in_progress()

    async def execute_delivery(self, adapter, job_id, job):
        # Повторяем только при явном ограничении скорости.
        self.spool.begin_delivery(job_id)
        try:
            if job.get("media"):
                async with self.media_slots:
                    external_id = await self.provider_call(adapter, job)
            else:
                external_id = await self.provider_call(adapter, job)
            receipt = {"id": job_id, "status": "delivered"}
            if isinstance(external_id, list):
                receipt["external_message_ids"] = external_id
                receipt["external_message_id"] = external_id[0]
            else:
                receipt["external_message_id"] = str(external_id)
        except asyncio.CancelledError:
            raise
        except RetryLater:
            # Повторяем отказ, только если ни одна часть ещё не доставлена.
            if not self.spool.delivery(job_id).get("external_message_ids"):
                self.spool.retry_rejected_delivery(job_id)
                raise
            receipt = {"id": job_id, "status": "failed"}
        except DeliveryRejected:
            logger.warning(
                "External delivery refused platform=%s endpoint=%s",
                self.platform,
                "group" if job.get("thread_id") else "private",
            )
            receipt = {"id": job_id, "status": "failed"}
        except Exception as exc:  # noqa: BLE001 - do not resend on an unknown provider outcome
            logger.warning("External delivery outcome uncertain: %s", type(exc).__name__)
            receipt = {"id": job_id, "status": "unknown"}
        if receipt["status"] != "delivered":
            known = self.spool.delivery(job_id).get("external_message_ids")
            if known:
                receipt["external_message_ids"] = known
                receipt["external_message_id"] = known[0]
        self.spool.finish_delivery(job_id, receipt)
        return receipt

    async def provider_call(self, adapter, job):
        if job.get("operation") == "delete":
            await adapter.delete(job)
            return job["external_message_id"]
        return await adapter.send(job, self)

    async def complete(self, adapter, msg, job_id, authorized):
        try:
            receipt = self.spool.delivery(job_id)
            if receipt is None:
                if not authorized.get("ok"):
                    code = authorized.get("code")
                    if code in {400, 403, 404, 413}:
                        self.spool.forget_claim(job_id)
                        await msg.ack_sync()
                        return
                    if code == 409:
                        # Core освободил задание, но локальной квитанции уже нет.
                        receipt = {"id": job_id, "status": "unknown"}
                        self.spool.forget_claim(job_id)
                    else:
                        await msg.nak(delay=5)
                        return
                else:
                    receipt = await self.execute_delivery(adapter, job_id, authorized["result"])
            await self.js.publish(
                f"{PREFIX}.delivery.{self.platform}",
                encode(receipt),
                headers={"Nats-Msg-Id": "result:" + job_id},
            )
            await msg.ack_sync()
        except asyncio.CancelledError:
            raise
        except RetryLater as exc:
            logger.info("Temporary delivery failure platform=%s; retrying route", self.platform)
            await self._retry_delivery(msg, max(1, exc.seconds))
        except Exception as exc:  # noqa: BLE001 - keep independent delivery routes running
            logger.warning("Delivery will retry transport: %s", type(exc).__name__)
            await self._retry_delivery(msg, 5)

    @staticmethod
    async def _retry_delivery(msg, delay):
        try:
            await msg.nak(delay=delay)
        except Exception:  # noqa: BLE001 - leave the message unacked for broker redelivery
            logger.warning("Delivery NAK unavailable; broker will redeliver")

    async def refresh_pending_panels(self, adapter):
        durable = self.spool.pending_panel_refreshes()
        actors = self.ui_pending | durable.keys()
        self.ui_pending.clear()
        for actor in actors:
            try:
                await adapter.refresh_panel(actor, self, self.spool, background=True)
            except Exception as exc:  # noqa: BLE001 - retry durable own-message refreshes
                logger.debug("Panel refresh unavailable: %s", type(exc).__name__)
            else:
                if actor in durable:
                    self.spool.finish_panel_refresh(actor, durable[actor])

    async def deliveries(self, adapter: ProviderAdapter):
        # UI events are coalesced. Own-message updates also survive missed
        # broadcast events and connector restarts via the inbound acknowledgement.
        async def refresh(msg):
            try:
                actor = json.loads(msg.data)["actor"]
                self.ui_pending.add(actor)
                self.ui_wakeup.set()
            except (ValueError, KeyError, TypeError):
                return

        async def refresh_loop():
            while True:
                if not self.spool.pending_panel_refreshes():
                    await self.ui_wakeup.wait()
                self.ui_wakeup.clear()
                await asyncio.sleep(0.1)
                await self.refresh_pending_panels(adapter)
                if self.spool.pending_panel_refreshes() and not self.ui_wakeup.is_set():
                    # Back off on transient UI failures without blocking delivery.
                    try:
                        await asyncio.wait_for(self.ui_wakeup.wait(), 2)
                    except TimeoutError:
                        pass

        subscription = await self.nc.subscribe(f"{PREFIX}.ui.{self.platform}", cb=refresh)
        ui_task = asyncio.create_task(refresh_loop())
        pending = deque()
        active = {}
        heartbeats = {}
        try:
            sub = await self.js.pull_subscribe_bind(
                consumer="outbound-" + self.platform,
                stream=STREAM,
                inbox_prefix=("_INBOX." + self.platform + ".").encode(),
            )
            while True:
                for task, (route, msg, heavy) in list(active.items()):
                    if task.done():
                        active.pop(task)
                        heartbeat = heartbeats.pop(id(msg))
                        heartbeat.cancel()
                        await asyncio.gather(heartbeat, return_exceptions=True)
                        task.result()
                heads = select_heads(pending, active.values())
                if heads:
                    jobs = [
                        {"id": job_id, "claim": self.spool.prepare_delivery(job_id)}
                        for _, job_id, _, _ in heads
                        if self.spool.delivery(job_id) is None
                    ]
                    try:
                        results = (
                            await self.rpc("delivery.authorize_batch", jobs=jobs) if jobs else {}
                        )
                    except (NatsError, OSError, RpcError, ValueError, KeyError, TypeError) as exc:
                        logger.warning("Batch authorization unavailable: %s", type(exc).__name__)
                        results = {}
                    for msg, job_id, route, heavy in heads:
                        task = asyncio.create_task(
                            self.complete(adapter, msg, job_id, results.get(job_id, {}))
                        )
                        active[task] = (route, msg, heavy)
                self.active_count = len(active)
                self.buffered_count = len(pending)
                capacity = 16 - len(pending) - len(active)
                if capacity > 0:
                    try:
                        # Короткое чтение добавляет лёгкие задания, не ожидая загрузки файла.
                        busy = bool(active or pending)
                        msgs = await sub.fetch(
                            min(capacity, 4) if busy else 1, timeout=0.15 if busy else 2
                        )
                    except NatsTimeout:
                        msgs = []
                    for msg in msgs:
                        try:
                            envelope = json.loads(msg.data)
                            job_id = envelope["id"]
                            route = tuple(envelope.get("route") or ["legacy", job_id])
                            if (
                                not isinstance(job_id, str)
                                or len(route) != 2
                                or not all(isinstance(x, str) for x in route)
                            ):
                                raise ValueError("invalid job envelope")
                        except (ValueError, KeyError, TypeError):
                            await msg.term()
                            continue
                        heartbeats[id(msg)] = asyncio.create_task(self.extend_ack(msg))
                        pending.append((msg, job_id, route, envelope.get("heavy") is True))
                elif active:
                    await asyncio.wait(active, return_when=asyncio.FIRST_COMPLETED)
                else:
                    await asyncio.sleep(0.1)
        finally:
            tasks = list(active) + list(heartbeats.values()) + [ui_task]
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await subscription.unsubscribe()
