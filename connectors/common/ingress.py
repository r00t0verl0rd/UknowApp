"""Bounded provider-neutral inbound dispatch, ordered by actor, no idle polling."""
import asyncio
import logging

from .client import DeliveryRejected, RetryLater, RpcError

logger = logging.getLogger(__name__)


async def forward(adapter, gateway, spool):
    active = {}
    retries = {}

    async def process(ident, update):
        try:
            await adapter.handle(ident, update, gateway, spool)
        except RpcError as exc:
            if exc.code >= 500 or exc.code == 425:
                return 5
            logger.warning("Core rejected provider event: %s", exc.code)
        except RetryLater as exc:
            return max(1, exc.seconds)
        except DeliveryRejected:
            logger.warning("Provider permanently rejected inbound event")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - Keep unexpected adapter failures queued for retry.
            logger.warning("Provider event will retry: %s", type(exc).__name__)
            return 5
        spool.ack(ident)
        return None

    try:
        while True:
            spool.changed.clear()
            now = asyncio.get_running_loop().time()
            for task, (ident, _, _) in list(active.items()):
                if task.done():
                    active.pop(task)
                    delay = task.result()
                    if delay is None:
                        retries.pop(ident, None)
                    else:
                        retries[ident] = now + delay
            busy = {actor for _, actor, _ in active.values()}
            heavy_count = sum(heavy for _, _, heavy in active.values())
            for ident, update in spool.batch():
                if len(active) >= 4:
                    break
                actor, heavy = adapter.inbound_route(update)
                if actor in busy:
                    continue
                busy.add(actor)
                if retries.get(ident, 0) > now or heavy and heavy_count >= 2:
                    continue
                heavy_count += bool(heavy)
                task = asyncio.create_task(process(ident, update))
                active[task] = (ident, actor, heavy)
            delay = min((t - now for t in retries.values() if t > now), default=None)
            changed = asyncio.create_task(spool.changed.wait())
            try:
                await asyncio.wait([changed, *active], timeout=delay, return_when=asyncio.FIRST_COMPLETED)
            finally:
                changed.cancel()
                await asyncio.gather(changed, return_exceptions=True)
    finally:
        for task in active:
            task.cancel()
        await asyncio.gather(*active, return_exceptions=True)
