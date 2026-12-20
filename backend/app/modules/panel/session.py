"""Сессия и поток событий веб-панели."""

import asyncio
import json
import logging

from fastapi import (
    APIRouter,
    HTTPException,
    Request,
)
from fastapi.responses import StreamingResponse
from sqlalchemy import func, select
from sqlalchemy.orm import joinedload

from app.core.chat_read_limits import run_chat_read
from app.core.database import SessionLocal
from app.event_hub import (
    current_event_id,
    replay_ram_updates,
    subscribe_chat_updates,
    unsubscribe_chat_updates,
)
from app.infrastructure.storage.media import panel_attachment_limit
from app.models import Message, PersonalMessage, User
from app.modules.auth.permissions import ROLE_PERMISSIONS
from app.modules.auth.service import load_panel_identity
from app.modules.dependencies import PanelUser
from app.modules.messaging.service import panel_message_dict, panel_visible_conversation
from app.modules.personal_chat.operations import personal_message_dict
from app.modules.personal_chat.service import personal_conversation

logger = logging.getLogger(__name__)
router = APIRouter()


@router.get("/panel/me")
def panel_me(principal: PanelUser):
    permissions = sorted(ROLE_PERMISSIONS[principal["role"]])
    max_attachment_bytes = panel_attachment_limit()
    # Роль, пароль и имя уже проверены при входе.
    return {"permissions": permissions, "role": principal["role"],
            **({"admin_number": principal["admin_number"]} if principal.get("admin_number") else {}),
            "id": principal.get("user_id"), "full_name": principal.get("full_name","Администратор"),
            "max_attachment_bytes": max_attachment_bytes}


def visible_payload(db, principal, payload):
    event = json.loads(payload)
    if event.get("resync"):
        return json.dumps({"resync": True})
    if event.get("conversation_type") == "schedule":
        return json.dumps({"action":"schedule"})
    lookup = {"conversation": panel_visible_conversation, "personal": personal_conversation}.get(event.get("conversation_type"))
    if lookup:
        try:
            item=lookup(db, principal, event["conversation_id"])
            from app.modules.messaging.inbox import counts, independent
            if independent(principal,item):
                personal=event["conversation_type"]=="personal"
                if event.get("action")=="read" and event.get("actor_role")=="admin" and event.get("summary"):
                    return json.dumps({"action":"other_admin_read"})
                if event.get("summary"):
                    key="unread_count" if personal else "admin_unread_count"
                    event["summary"][key]=counts(db,principal,[item],personal)[item.id]
                    payload=json.dumps(event,ensure_ascii=False)
            # Проверяем доступ перед отправкой снимка; в RAM хранятся только подсказки.
            if event.get("action") == "upsert" and event.get("message_id"):
                model = PersonalMessage if event["conversation_type"] == "personal" else Message
                chat_id, message_id = event["conversation_id"], event["message_id"]
                previous = select(func.max(model.id)).where(
                    model.conversation_id == chat_id, model.id < message_id,
                ).correlate(None).scalar_subquery()
                result = db.execute(
                    select(model, previous).options(joinedload(model.sender).load_only(User.id, User.full_name))
                    .where(model.conversation_id == chat_id, model.id == message_id)
                ).one_or_none()
                if result:
                    row, event["previous_message_id"] = result
                    event["message"] = (
                        personal_message_dict(row, principal) if model is PersonalMessage else
                        panel_message_dict(row, expose_internal_metadata=principal["role"] == "admin",
                                           principal=principal)
                    )
                    return json.dumps(event, ensure_ascii=False, separators=(",", ":"))
            return payload
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
    return json.dumps({"resync": True})


@router.get("/panel/events")
async def panel_events(request: Request, principal: PanelUser):
    """Передавать события и восстанавливать пропущенные."""
    queue = subscribe_chat_updates(principal)
    try:
        cursor = int(request.headers.get("last-event-id", "0") or 0)
    except ValueError:
        cursor = 0
    # Сначала подписываемся, затем читаем снимок; дубликаты отфильтрует клиент.
    checkpoint = current_event_id()
    replay = replay_ram_updates(principal, cursor)

    def authorized_payload(payload=None):
        current = load_panel_identity(request)
        if not current or (current["role"], current["user_id"]) != (principal["role"], principal["user_id"]):
            return None
        if payload is None:
            return True
        if json.loads(payload).get("resync"):
            return json.dumps({"resync": True})
        with SessionLocal() as session:
            return visible_payload(session, principal, payload)

    async def event_stream():
        try:
            yield "retry: 1500\n\n"
            if not cursor:
                yield f"id: {checkpoint}\nevent: checkpoint\ndata: {{}}\n\n"
            for event_id, payload in replay:
                payload = await run_chat_read(authorized_payload, payload)
                if payload is None:
                    return
                yield f"id: {event_id}\nevent: update\ndata: {payload}\n\n"
            while not await request.is_disconnected():
                try:
                    payload = await asyncio.wait_for(queue.get(), timeout=15)
                except TimeoutError:
                    if not await run_chat_read(authorized_payload):
                        return
                    # Heartbeat не меняет курсор событий.
                    yield "event: heartbeat\ndata: {}\n\n"
                    continue
                try:
                    event_id = json.loads(payload).get("event_id")
                except (TypeError, ValueError):
                    event_id = None
                payload = await run_chat_read(authorized_payload, payload)
                if payload is None:
                    return
                # Отправляем каждый SSE-кадр одним блоком.
                prefix = f"id: {event_id}\n" if event_id is not None else ""
                yield prefix + "event: update\ndata: " + payload + "\n\n"
        finally:
            unsubscribe_chat_updates(queue)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
