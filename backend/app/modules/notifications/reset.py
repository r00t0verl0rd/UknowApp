"""Administrative revocation and cleanup without retaining old subscriptions."""
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from uuid import uuid4

from sqlalchemy import String, cast, delete, select, text, update

from app.core import database, runtime_database
from app.models import PanelSession, PushControl, PushJob, PushSubscription


def account_key(role, user_id):
    return f"account:admin:{user_id}" if role == "admin" else f"account:user:{user_id}"


def installation_key(role, user_id, installation):
    return f"device:{account_key(role, user_id)}:{installation}"


def _value(db, key):
    row = db.get(PushControl, key)
    return row.value if row else None


def _set(db, key, value):
    row = db.get(PushControl, key)
    if row:
        row.value = value
    else:
        db.add(PushControl(key=key, value=value))


def _digest(*values):
    return sha256(repr(values).encode()).hexdigest()


def required_generation(db, role, user_id, installation, endpoint=None):
    """Invalidate the previous acknowledgement after any applicable reset."""
    keys = ["global", account_key(role, user_id)]
    if installation:
        keys.append(installation_key(role, user_id, installation))
    elif endpoint:
        # Legacy client has no installation identifier. Never retain the address itself.
        legacy = "legacy-reset:" + _digest(account_key(role, user_id), endpoint)
        if _value(db, legacy):
            keys.append(legacy)
    values = [_value(db, key) for key in keys]
    if not any(values):
        return None
    return sha256(repr((keys, values, installation)).encode()).hexdigest()


def _legacy_reset(db, sub):
    _set(db, "legacy-reset:" + _digest(account_key(sub.role, sub.user_id), sub.endpoint), uuid4().hex)


def _expired_key(endpoint, p256dh, auth):
    return "expired:" + _digest(endpoint, p256dh, auth)


def expired_subscription(db, endpoint, p256dh, auth):
    expiry = _value(db, _expired_key(endpoint, p256dh, auth))
    return bool(expiry and expiry > datetime.now(UTC).isoformat())


def remember_expired(db, sub):
    # No address or credentials retained. Thirty days covers the panel session lifetime.
    _set(db, _expired_key(sub.endpoint, sub.p256dh, sub.auth),
         (datetime.now(UTC) + timedelta(days=30)).isoformat())


def bound_devices(db):
    return {int(key.removeprefix("binding:")) for key in db.scalars(
        select(PushControl.key).where(PushControl.key.like("binding:%")))}


def bind_installation(db, subscription_id, installation):
    if installation:
        _set(db, f"binding:{subscription_id}", installation)


def forget_subscriptions(db, rows, all_jobs=False):
    """Remove endpoints/keys, cancel leases, keep only delivery history."""
    ids = [row.id for row in rows]
    if ids:
        # Backfill any older jobs that can still be attributed safely.
        for sub in rows:
            db.execute(update(PushJob).where(
                PushJob.subscription_id == sub.id, PushJob.revision == sub.revision,
                PushJob.recipient_role.is_(None)
            ).values(recipient_role=sub.role, recipient_user_id=sub.user_id))
        db.execute(delete(PushControl).where(PushControl.key.in_([f"binding:{id}" for id in ids])))
        for sub in rows:
            db.delete(sub)
    jobs = update(PushJob).where(PushJob.state.in_(("queued", "retry", "sending")))
    if not all_jobs:
        jobs = jobs.where(PushJob.subscription_id.in_(ids))
    return db.execute(jobs.values(state="cancelled", payload=None, lease=None,
                                  lease_until=None)).rowcount if ids or all_jobs else 0


def replace_installation(db, sub, installation):
    """One current endpoint per account and browser installation."""
    if not installation:
        return
    bindings = db.scalars(select(PushControl.key).where(
        PushControl.key.like("binding:%"), PushControl.value == installation)).all()
    ids = [int(key.removeprefix("binding:")) for key in bindings]
    owner = (PushSubscription.role == sub.role) & (PushSubscription.user_id == sub.user_id)
    old = db.scalars(select(PushSubscription).where(owner, PushSubscription.id.in_(ids),
                                                   PushSubscription.id != sub.id)).all()
    forget_subscriptions(db, old)


def reset_subscriptions(scope, role=None, user_id=None, subscription_id=None, expected_revision=None):
    """Serialize reset with registration and enqueue, invalidate pending leases."""
    with runtime_database.RuntimeSessionLocal() as db:
        db.execute(text("BEGIN IMMEDIATE"))
        query = select(PushSubscription)
        if scope == "all":
            _set(db, "global", uuid4().hex)
        elif scope == "account":
            _set(db, account_key(role, user_id), uuid4().hex)
            query = query.where(PushSubscription.role == role, PushSubscription.user_id == user_id)
        elif scope == "device":
            sub = db.get(PushSubscription, subscription_id)
            if not sub or sub.revision != expected_revision:
                return None
            installation = _value(db, f"binding:{sub.id}")
            if not installation:
                return None
            _set(db, installation_key(sub.role, sub.user_id, installation), uuid4().hex)
            bindings = db.scalars(select(PushControl.key).where(
                PushControl.key.like("binding:%"), PushControl.value == installation)).all()
            ids = [int(key.removeprefix("binding:")) for key in bindings]
            owner = (PushSubscription.role == sub.role) & (PushSubscription.user_id == sub.user_id)
            query = query.where(owner, PushSubscription.id.in_(ids))
        else:
            raise ValueError("Invalid reset scope")
        rows = db.scalars(query).all()
        if scope == "device":
            for row in rows:
                _legacy_reset(db, row)
        cancelled = forget_subscriptions(db, rows, all_jobs=scope == "all")
        db.commit()
        return len(rows), cancelled


def prune_inactive_subscriptions():
    """Remove invalid sessions and pre-upgrade inactive rows without racing a new sync."""
    with runtime_database.RuntimeSessionLocal() as runtime:
        candidates = runtime.scalars(select(PushSubscription)).all()
    now = datetime.now(UTC)
    with database.SessionLocal() as main:
        active = {r.token_hash: (r.role, r.admin_id if r.role == "admin" else r.user_id)
                  for r in main.execute(select(PanelSession.token_hash, PanelSession.role,
                                               PanelSession.user_id, PanelSession.admin_id)
                                        .where(PanelSession.expires_at > now))}
    def inactive(row):
        return (not row.revision or row.delivery_state in {"expired", "reset"} or
                active.get(row.session_hash) != (row.role, row.user_id))
    candidates = [row for row in candidates if inactive(row)]
    with runtime_database.RuntimeSessionLocal() as runtime:
        runtime.execute(text("BEGIN IMMEDIATE"))
        retired = []
        for previous in candidates:
            row = runtime.get(PushSubscription, previous.id)
            if not row or (row.revision, row.session_hash, row.synced_at, row.delivery_state) != (
                    previous.revision, previous.session_hash, previous.synced_at, previous.delivery_state):
                continue  # Registration or send result changed since the read.
            if row.delivery_state == "expired":
                remember_expired(runtime, row)
            elif row.delivery_state == "reset":
                _legacy_reset(runtime, row)
            retired.append(row)
        forget_subscriptions(runtime, retired)
        runtime.execute(delete(PushControl).where(PushControl.key.like("expired:%"),
                                                  PushControl.value <= now.isoformat()))
        # Normal logout can remove a subscription independently.
        runtime.flush()
        runtime.execute(delete(PushControl).where(PushControl.key.like("binding:%"),
            PushControl.key.not_in(select("binding:" + cast(PushSubscription.id, String)))))
        runtime.commit()
        return len(retired)


def statistics_since(db):
    value = _value(db, "statistics:since")
    return datetime.fromisoformat(value) if value else None


def reset_statistics():
    """Set a reporting cutoff, without touching actual queue jobs or history."""
    with runtime_database.RuntimeSessionLocal() as db:
        db.execute(text("BEGIN IMMEDIATE"))
        now = datetime.now(UTC)
        _set(db, "statistics:since", now.isoformat())
        db.commit()
        return now


def full_reset_push():
    """Erase the complete push registry/history and require explicit opt-in again."""
    with runtime_database.RuntimeSessionLocal() as db:
        db.execute(text("BEGIN IMMEDIATE"))
        subscriptions = db.execute(delete(PushSubscription)).rowcount
        jobs = db.execute(delete(PushJob)).rowcount
        db.execute(delete(PushControl))
        # History and all device references are gone; only here may IDs restart.
        if db.scalar(text("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence' AND type='table'")):
            db.execute(text("DELETE FROM sqlite_sequence WHERE name='push_subscriptions'"))
        # Never erase the reset gate itself: old browser clients could otherwise
        # auto-register immediately with the previous, still valid permission.
        _set(db, "global", uuid4().hex)
        _set(db, "statistics:since", datetime.now(UTC).isoformat())
        db.commit()
        return subscriptions, jobs
