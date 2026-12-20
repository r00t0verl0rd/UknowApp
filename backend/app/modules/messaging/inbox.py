"""The migrated account keeps physical receipts. Other inboxes hold disjoint unread runs."""

import json
from datetime import UTC, datetime

from sqlalchemy import select, update
from sqlalchemy.orm import object_session

from app.event_hub import publish_chat_update
from app.models import AdminInbox, Administrator, PersonalConversation, PersonalMessage


def subtract(runs, ids):
    output = []
    for a, b in runs:
        for i in sorted(i for i in ids if a <= i <= b):
            if a < i:
                output.append([a, i - 1])
            a = i + 1
        if a <= b:
            output.append([a, b])
    return output


def values(runs):
    return {"ranges": json.dumps(runs), "unread": sum(b - a + 1 for a, b in runs)}


def distribute(conn, row, add):
    personal = isinstance(row, PersonalMessage)
    if row.sender_role == "admin" and not personal:
        return
    if row.sender_role == "admin":
        pair = conn.execute(
            select(PersonalConversation.participant_id, PersonalConversation.peer_id).where(
                PersonalConversation.id == row.conversation_id
            )
        ).one()
        if not pair.peer_id:
            return
        owners = [i for i in pair if i != row.sender_id]
    else:
        owners = conn.scalars(
            select(Administrator.user_id)
            .where(Administrator.admin_number > 1)
            .order_by(Administrator.user_id)
        ).all()
    table = AdminInbox.__table__
    if not owners:
        return
    if conn.dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert
    else:
        from sqlalchemy.dialects.sqlite import insert
    # Ensure a row exists before locking. Concurrent first messages may arrive out of ID order.
    conn.execute(
        insert(table)
        .values(
            [
                {
                    "owner": owner,
                    "personal": personal,
                    "chat": row.conversation_id,
                    "unread": 0,
                    "ranges": "[]",
                }
                for owner in owners
            ]
        )
        .on_conflict_do_nothing()
    )
    for owner in owners:
        key = {"owner": owner, "personal": personal, "chat": row.conversation_id}
        stmt = select(table.c.ranges).filter_by(**key).with_for_update()
        raw = conn.scalar(stmt)
        runs = json.loads(raw or "[]")
        if add:
            if runs and runs[-1][1] == row.id - 1:
                runs[-1][1] = row.id
            else:
                runs.append([row.id, row.id])
                if len(runs) > 1 and runs[-2][1] > row.id:
                    runs.sort()
        else:
            runs = subtract(runs, [row.id])
        conn.execute(table.update().filter_by(**key).values(**values(runs)))


def independent(principal, item=None):
    return (
        principal
        and principal.get("role") == "admin"
        and (principal.get("admin_number", 1) > 1 or bool(getattr(item, "peer_id", None)))
    )


def counts(db, principal, items, personal):
    if not items or not principal or principal["role"] != "admin":
        return {}
    ids = [i.id for i in items if independent(principal, i)]
    if not ids:
        return {}
    result = dict.fromkeys(ids, 0)
    result.update(
        dict(
            db.execute(
                select(AdminInbox.chat, AdminInbox.unread).where(
                    AdminInbox.owner == principal["user_id"],
                    AdminInbox.personal == personal,
                    AdminInbox.chat.in_(ids),
                )
            ).all()
        )
    )
    return result


def read(db, item, principal, after, visible):
    personal = isinstance(item, PersonalConversation)
    owner = principal["user_id"]
    key = {"owner": owner, "personal": personal, "chat": item.id}
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(AdminInbox).filter_by(**key).values(unread=AdminInbox.unread))
    state = db.scalar(select(AdminInbox).filter_by(**key).with_for_update())
    if not state:
        return
    runs = json.loads(state.ranges)
    ids = {i for i in (visible or []) if i > after}
    if visible is None:
        runs = [[a, min(b, after)] for a, b in runs if a <= after]
    else:
        runs = subtract(runs, ids)
    for k, v in values(runs).items():
        setattr(state, k, v)
    db.commit()
    db.info.pop("inbox", None)
    publish_chat_update(
        item.id,
        "personal" if personal else "conversation",
        action="read",
        actor_role="admin",
        audience={"admin_ids": [owner]},
        message_ids=sorted(ids),
        read_at=datetime.now(UTC).isoformat(),
    )


def runs_for(db, principal, personal, chat):
    cache = db.info.setdefault("inbox", {})
    key = (principal["user_id"], personal, chat)
    if key not in cache:
        state = db.get(AdminInbox, key)
        cache[key] = json.loads(state.ranges) if state else []
    return cache[key]


def receipt(row, principal, original, personal=False):
    if not principal or principal.get("role") != "admin":
        return original
    db = object_session(row)
    if not db:
        return original
    chat = row.conversation_id
    if personal and row.sender_role == "admin":
        if row.sender_id == principal.get("user_id"):
            return original
        if not db.get(PersonalConversation, chat).peer_id:
            return original
    elif not independent(principal):
        return original
    if any(a <= row.id <= b for a, b in runs_for(db, principal, personal, chat)):
        return None
    return True
