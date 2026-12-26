"""Durable, leased, per-device Web Push queue in the technical Runtime DB."""

import asyncio
import json
import logging
import random
import time
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from hashlib import sha256
from secrets import token_hex
from urllib.parse import parse_qs, urlsplit

from pywebpush import WebPushException, webpush
from requests.exceptions import RequestException
from sqlalchemy import delete, func, or_, select, text, update
from sqlalchemy.exc import OperationalError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.core import config, database, runtime_database
from app.models import PanelSession, PushJob, PushSubscription
from app.modules.notifications.preferences import enabled, reminder_is_current, settings_for
from app.modules.notifications import vapid
from app.modules.notifications.endpoints import is_safe_push_endpoint
from app.modules.notifications.reset import (
    forget_subscriptions,
    prune_inactive_subscriptions,
    remember_expired,
    statistics_since,
)

logger = logging.getLogger(__name__)
MAX_ATTEMPTS = 6
TTL = timedelta(hours=24)
LEASE = timedelta(minutes=2)
RETENTION = timedelta(days=10)
RECEIPTS = frozenset({"received", "displayed", "generic", "active_chat", "access_denied", "invalid_payload", "display_failed"})
_PUSH_POOL = ThreadPoolExecutor(max_workers=10, thread_name_prefix="web-push")


def _utc(value):
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value


def schedule_push(
    db: Session,
    user_ids: Iterable[int],
    title: str,
    body: str,
    url: str = "/",
    include_admin: bool = False,
    admin_body: str | None = None,
    admin_id: int | None = None,
    *,
    category: str = "chat",
    role_bodies: dict[str, str] | None = None,
    participants: tuple[int, ...] = (),
    reminder: dict | None = None,
    admin_url: str | None = None,
    exclude_actor: tuple[str, int] | None = None,
    lesson_start: int | None = None,
) -> None:
    """Commit the delivery intent before returning. Main message data is separate."""
    if not vapid.VAPID_PRIVATE_KEY:
        return
    ids = {int(user_id) for user_id in user_ids if user_id}
    conditions = [(PushSubscription.role.in_(("teacher", "student"))) &
                  PushSubscription.user_id.in_(ids)] if ids else []
    if include_admin:
        conditions.append((PushSubscription.role == "admin") &
                          (PushSubscription.user_id == admin_id if admin_id is not None else
                           PushSubscription.user_id.is_not(None)))
    if not conditions:
        return
    query = parse_qs(urlsplit(url).query)
    try:
        conversation_id = int(query.get("openConversation", ["0"])[0]) or None
    except (TypeError, ValueError):
        conversation_id = None
    data = {"title": title[:80], "body": body[:160],
            "url": url if url.startswith("/") else "/",
            "tag": url if url.startswith("/") else "uknowapp-message",
            "conversation_id": conversation_id,
            "conversation_type": query.get("type", ["conversation"])[0]}
    data.update(category=category, participants=list(participants))
    if lesson_start is not None:
        data["lesson_start"] = lesson_start
    if reminder:
        data["reminder"] = reminder
    now = datetime.now(UTC)
    expires = datetime.fromtimestamp(reminder["starts_at"], UTC) if reminder else now+TTL
    for retry in range(3):
        try:
            # A brief write transaction also serializes enqueue with subscription edits.
            with runtime_database.RuntimeSessionLocal() as runtime:
                runtime.execute(text("BEGIN IMMEDIATE"))
                targets = runtime.scalars(select(PushSubscription).where(or_(*conditions),
                    PushSubscription.session_hash.is_not(None), PushSubscription.revision.is_not(None),
                    or_(PushSubscription.delivery_state.is_(None), PushSubscription.delivery_state.not_in(("expired", "reset"))))).all()
                settings = settings_for(db, [(item.role, item.user_id) for item in targets], category)
                for item in targets:
                    if (item.role, item.user_id) == exclude_actor:
                        continue
                    setting = settings[(item.role, item.user_id)]
                    if not enabled(setting, participants):
                        continue
                    if reminder and setting.get("minutes") != reminder["minutes"]:
                        continue
                    # The device revision is random and private. The derived token
                    # deduplicates a reminder across worker restarts and scans.
                    token = token_hex(32)
                    if reminder:
                        identity = (item.auth, item.revision, item.id, reminder["id"],
                                    reminder["revision"], reminder["minutes"])
                        token = sha256(":".join(map(str, identity)).encode()).hexdigest()
                    if reminder and runtime.get(PushJob, token) is not None:
                        continue
                    payload = {**data, "receipt_token": token}
                    if role_bodies is not None:
                        if item.role not in role_bodies:
                            continue
                        payload["body"] = role_bodies[item.role][:160]
                    if item.role == "admin" and admin_url:
                        payload["url"] = admin_url
                    if category != "chat":
                        payload["tag"] = "uknowapp-" + sha256(token.encode()).hexdigest()[:32]

                    if item.role == "admin" and admin_body is not None:
                        payload["body"] = admin_body[:160]
                    runtime.add(PushJob(token=token, subscription_id=item.id, revision=item.revision,
                        recipient_role=item.role, recipient_user_id=item.user_id,
                        payload=json.dumps(payload, ensure_ascii=False), state="queued", attempts=0,
                        created_at=now, expires_at=expires, next_attempt_at=now))
                runtime.commit()
                return
        except OperationalError as exc:
            # A short lock conflict is recoverable; other Runtime errors are not.
            if "locked" not in str(exc.orig).lower() or retry == 2:
                logger.error("Push enqueue failed (%s); message remains in Main DB", type(exc).__name__)
                return
            time.sleep(.05*(retry+1))
        except (SQLAlchemyError, OSError) as exc:
            logger.error("Push enqueue failed (%s); message remains in Main DB", type(exc).__name__)
            return


def _claim(now):
    """SQLite serializes claims across workers; a crashed lease is reclaimable."""
    with runtime_database.RuntimeSessionLocal() as db:
        db.execute(text("BEGIN IMMEDIATE"))
        due = or_(PushJob.state.in_(("queued", "retry")),
                  (PushJob.state == "sending") & (PushJob.lease_until <= now))
        db.execute(update(PushJob).where(due, PushJob.received_at.is_not(None)).values(
            state="accepted", payload=None, lease=None, lease_until=None))
        db.execute(update(PushJob).where(due, or_(PushJob.expires_at <= now,
            PushJob.attempts >= MAX_ATTEMPTS)).values(state="failed", payload=None, lease=None, lease_until=None))
        db.execute(delete(PushJob).where(PushJob.expires_at < now-RETENTION))
        jobs = db.scalars(select(PushJob).where(due, PushJob.next_attempt_at <= now,
            PushJob.expires_at > now, PushJob.attempts < MAX_ATTEMPTS)
            .order_by(PushJob.next_attempt_at, PushJob.created_at).limit(10)).all()
        for job in jobs:
            job.state = "sending"
            job.attempts += 1
            job.lease = token_hex(16)
            job.lease_until = now+LEASE
        db.commit()
        return jobs


def _target(job):
    """Revalidate ownership, revision and expiry before every network attempt."""
    with runtime_database.RuntimeSessionLocal() as db:
        current = db.get(PushJob, job.token)
        if not current or current.lease != job.lease or current.received_at is not None:
            return None
        sub = db.get(PushSubscription, job.subscription_id)
        if not sub or sub.revision != job.revision or sub.delivery_state in {"expired", "reset"} or not sub.session_hash:
            return None
        target = {"id": sub.id, "role": sub.role, "user_id": sub.user_id, "revision": sub.revision,
                  "session_hash": sub.session_hash, "endpoint": sub.endpoint,
                  "keys": {"p256dh": sub.p256dh, "auth": sub.auth}}
    with database.SessionLocal() as main:
        active = main.scalar(select(PanelSession).where(PanelSession.token_hash == target["session_hash"],
            PanelSession.expires_at > datetime.now(UTC)))
        owner_id = active.admin_id if active and active.role == "admin" else active.user_id if active else None
        if not active or (active.role, owner_id) != (target["role"], target["user_id"]):
            return None
        payload = json.loads(job.payload or "{}")
        category = payload.get("category", "chat")
        account = (active.role, owner_id)
        setting = settings_for(main, [account], category)[account]
        if not enabled(setting, payload.get("participants", ())):
            return None
        reminder = payload.get("reminder")
        if reminder and not reminder_is_current(main, account, setting, reminder):
            return None
    return target


def _retry_after(response, now):
    raw = (getattr(response, "headers", None) or {}).get("Retry-After")
    if not raw:
        return 0
    try:
        return max(0, int(raw))
    except (ValueError, TypeError):
        try:
            return max(0, (_utc(parsedate_to_datetime(raw))-now).total_seconds())
        except (ValueError, TypeError, OverflowError):
            return 0


def _classify(status):
    if status is not None and 200 <= status < 300:
        return "accepted"
    if status in {404, 410}:
        return "expired"
    if status is None or status in {408, 425, 429} or 500 <= status < 600:
        return "retry"
    return "failed"


def _send_one(target, payload, expires_at):
    attempted = datetime.now(UTC)
    response = None
    status = None
    ttl = int((_utc(expires_at)-attempted).total_seconds())
    if ttl <= 0:
        return attempted, "failed", None, 0
    try:
        if not is_safe_push_endpoint(target["endpoint"], raise_dns_errors=True):
            return attempted, "invalid_endpoint", None, 0
        response = webpush(subscription_info={"endpoint": target["endpoint"], "keys": target["keys"]},
            data=payload, vapid_private_key=vapid.VAPID_PRIVATE_KEY,
            vapid_claims={"sub": config.VAPID_SUBJECT}, ttl=ttl, timeout=8)
        status = getattr(response, "status_code", None)
        state = _classify(status)
    except WebPushException as exc:
        response = exc.response
        status = getattr(response, "status_code", None)
        state = _classify(status)
    except (RequestException, OSError):
        state = "retry"
    except Exception as exc:  # noqa: BLE001 - malformed subscription or provider
        logger.warning("Web Push attempt failed id=%s type=%s", target["id"], type(exc).__name__)
        state = "failed"
    return attempted, state, status, _retry_after(response, attempted)


def _record_result(db, target, attempted, state, status):
    conditions = (PushSubscription.id == target["id"], PushSubscription.revision == target["revision"])
    db.execute(update(PushSubscription).where(*conditions,
        or_(PushSubscription.last_attempt_at.is_(None), PushSubscription.last_attempt_at <= attempted),
        or_(PushSubscription.delivery_state.is_(None), PushSubscription.delivery_state.not_in(("expired", "reset")))
    ).values(last_attempt_at=attempted, delivery_state=state, last_http_status=status))
    if state == "accepted":
        db.execute(update(PushSubscription).where(*conditions,
            or_(PushSubscription.last_success_at.is_(None), PushSubscription.last_success_at <= attempted),
            or_(PushSubscription.delivery_state.is_(None), PushSubscription.delivery_state != "reset")
        ).values(last_success_at=attempted))


def _finish(job, target, result):
    attempted, state, status, retry_after = result
    now = datetime.now(UTC)
    delay = max(retry_after, (15, 60, 300, 900, 3600, 3600)[job.attempts-1] + random.uniform(0, 10))
    # Cap before timedelta construction (an untrusted Retry-After can be huge).
    next_attempt = now+timedelta(seconds=min(delay, TTL.total_seconds()+1))
    if state == "retry" and (job.attempts >= MAX_ATTEMPTS or next_attempt >= _utc(job.expires_at)):
        state = "failed"
    provider_state = state
    with runtime_database.RuntimeSessionLocal() as db:
        db.execute(text("BEGIN IMMEDIATE"))
        current = db.get(PushJob, job.token)
        if not current or current.lease != job.lease:
            return  # Lease expired/reclaimed or receipt already completed this delivery.
        if current.received_at is not None:
            state = "accepted"
        current.state = state
        current.http_status = status
        current.next_attempt_at = next_attempt
        current.lease = None
        current.lease_until = None
        if state != "retry":
            current.payload = None
        if target:
            _record_result(db, target, attempted, provider_state, status)
            if provider_state == "expired":
                sub = db.get(PushSubscription, target["id"])
                if sub and sub.revision == target["revision"] and sub.delivery_state == "expired":
                    # Preserve the final attempt before cancelling other queued jobs.
                    db.flush()
                    remember_expired(db, sub)
                    forget_subscriptions(db, [sub])
        db.commit()


def _send_claimed(job, target):
    """Check that the job is still leased immediately before starting network work."""
    try:
        with runtime_database.RuntimeSessionLocal() as db:
            current = db.get(PushJob, job.token)
            if not current or current.lease != job.lease or current.received_at is not None:
                return None, (datetime.now(UTC), "cancelled", None, 0)
    except (SQLAlchemyError, OSError):
        return None, (datetime.now(UTC), "retry", None, 0)
    return target, _send_one(target, job.payload, job.expires_at)


def process_queue():
    """Only network requests and the final Runtime lease check use the pool."""
    if not vapid.VAPID_PRIVATE_KEY:
        return 0
    jobs = _claim(datetime.now(UTC))
    pending = []
    for job in jobs:
        try:
            target = _target(job)
        except (SQLAlchemyError, OSError):
            _finish(job, None, (datetime.now(UTC), "retry", None, 0))
            continue
        if target is None:
            _finish(job, None, (datetime.now(UTC), "cancelled", None, 0))
        else:
            pending.append((job, _PUSH_POOL.submit(_send_claimed, job, target)))
    for job, future in pending:
        target, result = future.result()
        _finish(job, target, result)
    return len(jobs)


async def run_push_queue(stop):
    from app.modules.notifications.schedule import enqueue_due_reminders

    next_cleanup = 0.0
    next_reminders = 0.0
    while not stop.is_set():
        try:
            if time.monotonic() >= next_cleanup:
                try:
                    await asyncio.to_thread(prune_inactive_subscriptions)
                except (SQLAlchemyError, OSError):
                    logger.warning("Push subscription cleanup will retry")
                next_cleanup = time.monotonic() + 60
            if time.monotonic() >= next_reminders:
                next_reminders = time.monotonic() + 20
                await asyncio.to_thread(enqueue_due_reminders)
            count = await asyncio.to_thread(process_queue)
        except (SQLAlchemyError, OSError, RuntimeError) as exc:  # recover after temporary infrastructure failures
            logger.warning("Push queue will retry (%s)", type(exc).__name__)
            count = 0
        try:
            await asyncio.wait_for(stop.wait(), timeout=.2 if count else 2)
        except TimeoutError:
            pass


def acknowledge(token, status):
    """A 256-bit capability can ACK one job only, even without a logged-in cookie."""
    now = datetime.now(UTC)
    with runtime_database.RuntimeSessionLocal() as db:
        db.execute(text("BEGIN IMMEDIATE"))
        job = db.get(PushJob, token)
        if not job or job.attempts == 0 or _utc(job.expires_at)+RETENTION < now:
            return
        if job.received_at is None:
            job.received_at = now
        if status != "received" and job.receipt_status is None:
            job.receipt_status = status
            job.receipt_at = now
        # A late ACK rules out another retry. Preserve a sending lease so the
        # provider response can still be recorded by its owner.
        if job.state in {"queued", "retry", "failed"}:
            job.state = "accepted"
            job.payload = None
        db.commit()


def queue_diagnostics(db):
    since = statistics_since(db)
    historical = (PushJob.created_at >= since,) if since else ()
    # Always report the real in-flight queue. Completed-delivery counters start
    # at the reporting cutoff and do not resurrect old statistics on a late ACK.
    states_filter = (or_(PushJob.created_at >= since, PushJob.state.in_(("queued", "retry", "sending"))),) if since else ()
    counts = dict(db.execute(select(PushJob.state, func.count()).where(*states_filter).group_by(PushJob.state)).all())
    receipts = dict(db.execute(select(PushJob.receipt_status, func.count()).where(
        *historical, PushJob.receipt_status.is_not(None)).group_by(PushJob.receipt_status)).all())
    counts["received"] = db.scalar(select(func.count()).select_from(PushJob).where(
        *historical, PushJob.received_at.is_not(None)))
    counts["accepted_without_receipt"] = db.scalar(select(func.count()).select_from(PushJob).where(
        *historical, PushJob.state == "accepted", PushJob.received_at.is_(None)))
    # Most recent receipt for each current device revision. No tokens or bodies.
    ranked = select(PushJob.subscription_id, PushJob.revision, PushJob.received_at,
        PushJob.receipt_status, PushJob.receipt_at,
        func.row_number().over(partition_by=(PushJob.subscription_id, PushJob.revision),
                              order_by=PushJob.received_at.desc()).label("rank")).where(PushJob.received_at.is_not(None)).subquery()
    latest = {(r.subscription_id, r.revision): r for r in db.execute(select(ranked).where(ranked.c.rank == 1))}
    return {"states": counts, "receipts": receipts, "statistics_since": since}, latest
