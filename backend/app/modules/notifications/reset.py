"""Administrative push revocation. Runtime DB only; never delete delivery history."""
from hashlib import sha256
from uuid import uuid4

from sqlalchemy import String, cast, delete, select, text, update

from app.core import runtime_database
from app.models import PushControl, PushJob, PushSubscription


def account_key(role, user_id):
    return "account:admin" if role == "admin" else f"account:user:{user_id}"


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


def required_generation(db, role, user_id, installation):
    """An old acknowledgement is invalid after any applicable reset."""
    keys = ["global", account_key(role, user_id)]
    if installation:
        keys.append(installation_key(role, user_id, installation))
    values = [_value(db, key) for key in keys]
    if not any(values):
        return None
    # Bind the acknowledgement to the account AND installation.
    return sha256(repr((keys, values, installation)).encode()).hexdigest()


def bound_devices(db):
    return {int(key.removeprefix("binding:")) for key in db.scalars(
        select(PushControl.key).where(PushControl.key.like("binding:%")))}


def bind_installation(db, subscription_id, installation):
    if installation:
        _set(db, f"binding:{subscription_id}", installation)


def reset_subscriptions(scope, role=None, user_id=None, subscription_id=None):
    """Serialize reset with registration and enqueue, invalidate pending leases."""
    with runtime_database.RuntimeSessionLocal() as db:
        db.execute(text("BEGIN IMMEDIATE"))
        # Drop orphan bindings left by normal logout/endpoint replacement;
        # reset generations themselves must remain durable.
        db.execute(delete(PushControl).where(PushControl.key.like("binding:%"),
            PushControl.key.not_in(select("binding:" + cast(PushSubscription.id, String)))))
        query = select(PushSubscription)
        if scope == "all":
            _set(db, "global", uuid4().hex)
        elif scope == "account":
            _set(db, account_key(role, user_id), uuid4().hex)
            query = query.where(PushSubscription.role == "admin" if role == "admin" else PushSubscription.user_id == user_id)
        elif scope == "device":
            sub = db.get(PushSubscription, subscription_id)
            if not sub:
                return None
            installation = _value(db, f"binding:{sub.id}")
            if not installation:
                # A legacy endpoint alone cannot reliably identify a rotated device.
                return None
            _set(db, installation_key(sub.role, sub.user_id, installation), uuid4().hex)
            # Retired endpoints on the same installation must not deliver either.
            bindings = db.scalars(select(PushControl.key).where(
                PushControl.key.like("binding:%"), PushControl.value == installation)).all()
            ids = [int(key.removeprefix("binding:")) for key in bindings]
            owner = PushSubscription.role == "admin" if sub.role == "admin" else PushSubscription.user_id == sub.user_id
            query = query.where(owner, PushSubscription.id.in_(ids))
        else:
            raise ValueError("Invalid reset scope")
        rows = db.scalars(query).all()
        reset_count = sum(row.delivery_state != "reset" for row in rows)
        ids = [row.id for row in rows]
        for row in rows:
            row.delivery_state = "reset"
            # Logout must not remove the reset marker or historical device identity.
            row.session_hash = None
        cancelled = 0
        jobs = update(PushJob).where(PushJob.state.in_(("queued", "retry", "sending")))
        if scope != "all":
            jobs = jobs.where(PushJob.subscription_id.in_(ids))
        if ids or scope == "all":
            cancelled = db.execute(jobs.values(
                state="cancelled", payload=None, lease=None, lease_until=None)).rowcount
        db.commit()
        return reset_count, cancelled
