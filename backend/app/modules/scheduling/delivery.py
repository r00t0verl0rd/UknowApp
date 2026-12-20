"""Private notification jobs reuse the gateway's authorization and claim protocol."""

import json
import os
import time

from sqlalchemy import select

from app.bots_gateway.contracts import platforms
from app.models import ConnectorDelivery, Lesson, LessonEvent, MessengerAccount
from app.modules.communication.accounts import identity_accounts

from .calendar import policy


def current(db, e, now):
    if not e:
        return False
    if not e.version:
        return True
    lesson = db.get(Lesson, e.lesson)
    return bool(
        lesson
        and lesson.status == "scheduled"
        and lesson.version == e.version
        and (not e.request.startswith("reminder:") or lesson.start > now)
    )


def address(account):
    return (
        account.external_user_id
        if account.platform == "max"
        else (account.external_chat_id or account.external_user_id)
    )


def enqueue(db, e, config):
    allowed = [
        p
        for p in platforms(os.getenv("BOTS_PLATFORMS", ""))
        if config.get(p) and p in ("telegram", "max")
    ]
    if not allowed:
        return
    existing = set(
        db.scalars(
            select(ConnectorDelivery.id).where(
                ConnectorDelivery.id.in_(
                    [
                        f"schedule:{e.id}:{platform}:{uid}"
                        for platform in allowed
                        for uid in json.loads(e.recipients)
                    ]
                )
            )
        )
    )
    for a in db.scalars(
        select(MessengerAccount).where(
            MessengerAccount.status == "linked",
            MessengerAccount.platform.in_(allowed),
            MessengerAccount.user_id.in_(json.loads(e.recipients)),
        )
    ):
        key = f"schedule:{e.id}:{a.platform}:{a.user_id}"
        if key not in existing:
            db.add(
                ConnectorDelivery(
                    id=key,
                    platform=a.platform,
                    recipient_id=a.user_id,
                    chat_id=address(a),
                    external_user_id=a.external_user_id,
                )
            )


def payload(db, job):
    e = db.get(LessonEvent, int(job.id.split(":")[1]))
    if not current(db, e, time.time()) or not policy(db, e.student).get(job.platform):
        return None
    if job.recipient_id not in json.loads(e.recipients):
        return None
    accounts = identity_accounts(db, job.platform, job.external_user_id)
    if len(accounts) != 1:
        return None
    a = accounts[0]
    if a.status != "linked" or a.user_id != job.recipient_id or address(a) != job.chat_id:
        return None
    return {
        "id": job.id,
        "operation": "send",
        "chat_id": job.chat_id,
        "thread_id": None,
        "recipient": job.external_user_id,
        "kind": "text",
        "endpoint_type": "private",
        "text": "Расписание\n" + e.reason,
        "media": None,
    }
