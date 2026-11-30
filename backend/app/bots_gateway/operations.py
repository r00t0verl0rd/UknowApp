"""School business operations exposed through a provider-neutral authenticated transport."""

import hashlib
import json
import logging
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError

from app.core.database import begin_serialized_write
from app.infrastructure.storage.media import provider_attachment_limit, safe_media_type
from app.infrastructure.storage.message_metadata import encode_message_metadata
from app.models import (
    Assignment,
    BotEventReceipt,
    Conversation,
    ExternalEndpoint,
    Message,
    MessengerAccount,
    User,
)
from app.modules.communication.accounts import (
    claim_messenger_connection_code,
    get_messenger_user,
    unlinked_notice_key,
)
from app.modules.communication.outbox import (
    PENDING,
    claim_is_recent,
    earlier_send_pending,
    enqueue_web_delivery,
    get_job,
    job_payload,
    now_utc,
    record_result,
)
from app.modules.conversations.service import (
    conversation_dicts,
    publish_conversation_update,
    unread_condition,
)
from app.modules.messaging.read_state import mark_conversation_read
from app.modules.notifications.content import PUSH_TITLE, push_body
from app.modules.notifications.service import schedule_push
from app.rate_limit import SlidingWindowLimiter

from .contracts import encode, identifier

logger = logging.getLogger(__name__)
_bind_limit = SlidingWindowLimiter()
KINDS = frozenset(("text", "photo", "video", "audio", "voice", "document", "animation",
                   "sticker", "location", "contact", "video_note", "poll", "unsupported"))


def identity(user):
    return {"id": user.id, "name": user.full_name, "role": user.role}


def available(db, user, limit=None):
    query = select(Conversation).join(Assignment, Conversation.assignment_id == Assignment.id).where(
        Assignment.active.is_(True), Conversation.status == "active")
    if user.role == "teacher":
        query = query.where(Conversation.teacher_id == user.id)
    elif user.role == "student":
        query = query.where(Conversation.student_id == user.id)
    else:
        return []
    return db.scalars(query.order_by(Conversation.id.desc()).limit(limit)).all()


def visible(db, user, conversation_id):
    if not isinstance(conversation_id, int) or isinstance(conversation_id, bool):
        raise TypeError("conversation id required")
    row = db.get(Conversation, conversation_id)
    if (row is None or row.status != "active" or not row.assignment or not row.assignment.active or
        (user.role == "teacher" and row.teacher_id != user.id) or
        (user.role == "student" and row.student_id != user.id) or user.role not in {"teacher", "student"}):
        raise HTTPException(403, "conversation unavailable")
    return row


def group_route_allowed(platform, endpoint, chat, thread):
    # Политику доступа проверяет Core.
    same_route = endpoint is None or (endpoint.chat_id, endpoint.thread_id) == (chat, thread)
    if platform == "telegram":
        return bool(thread and thread != "1") and (same_route or endpoint.chat_id != chat)
    return same_route


def bind_endpoint(db, platform, user, chat, thread):
    # Оба вызывающих метода уже проверили ученика и назначение.
    occupied = db.scalar(select(ExternalEndpoint).where(
        ExternalEndpoint.platform == platform, ExternalEndpoint.chat_id == chat,
        ExternalEndpoint.thread_id == thread))
    if occupied and occupied.user_id != user.id:
        raise HTTPException(409, "endpoint already linked")
    endpoint = db.get(ExternalEndpoint, (platform, user.id))
    if endpoint is None:
        endpoint = ExternalEndpoint(platform=platform, user_id=user.id)
        db.add(endpoint)
    endpoint.chat_id, endpoint.thread_id = chat, thread
    return endpoint


def panel_message_preview(row, *, own=False):
    """Human-readable bot history; never rewrite user-authored text."""
    if not row:
        return "Сообщений пока нет"
    body = " ".join((row.text or "").strip().split())
    media = (json.loads(row.metadata_json or "{}").get("media") or {})
    kind = media.get("kind") or row.content_type
    labels = {
        "voice": "🎤 Голосовое сообщение",
        "video_note": "🎥 Видеокружок",
        "photo": "🖼 Фотография",
        "video": "🎬 Видео",
        "audio": "🎵 Аудио",
        "document": "📎 Документ",
        "sticker": "😊 Стикер",
        "video_sticker": "🎞 Видео-стикер",
        "animated_sticker": "✨ Анимированный стикер",
        "animation": "🎞 Анимация",
        "location": "📍 Геопозиция",
        "contact": "Контакт",
        "poll": "Опрос",
    }
    if kind == "sticker":
        # test stores all sticker variants under one kind; recover only the display label.
        mime = media.get("mime_type") or ""
        filename = (media.get("file_name") or "").lower()
        if mime == "application/x-tgsticker" or filename.endswith(".tgs"):
            kind = "animated_sticker"
        elif mime.startswith("video/") or filename.endswith(".webm"):
            kind = "video_sticker"
    if row.content_type != "text":
        # Media sent as a document still has a useful human-readable type.
        mime = (media.get("mime_type") or "").lower()
        filename = media.get("file_name") or ""
        suffix = filename.lower().rsplit(".", 1)[-1] if "." in filename else ""
        if kind == "document":
            if mime == "image/gif" or suffix == "gif":
                kind = "animation"
            elif mime.startswith("image/") or suffix in {"jpg", "jpeg", "png", "webp", "heic", "bmp", "tiff", "avif"}:
                kind = "photo"
            elif mime.startswith("audio/") or suffix in {"ogg", "opus", "mp3", "m4a", "wav", "flac", "aac"}:
                kind = "voice" if mime in {"audio/ogg", "audio/opus"} or suffix in {"ogg", "opus"} else "audio"
            elif mime.startswith("video/") or suffix in {"mp4", "mov", "mkv", "webm", "avi"}:
                kind = "video"
        if own:
            action = {
                "voice": "отправили голосовое сообщение",
                "video_note": "отправили видеокружок",
                "photo": "отправили картинку",
                "video": "отправили видео",
                "audio": "отправили аудио",
                "document": "отправили документ",
                "sticker": "отправили стикер",
                "video_sticker": "отправили видеостикер",
                "animated_sticker": "отправили анимированный стикер",
                "animation": "отправили анимацию",
                "location": "отправили геопозицию",
                "contact": "отправили контакт",
                "poll": "отправили опрос",
            }.get(kind, "отправили вложение")
            if kind == "document" and filename:
                action += " «" + filename + "»"
            if media.get("archive_status") in {"download_failed", "too_large_for_telegram_download"}:
                action += " (файл недоступен)"
            body = action + "." + (" " + body if body else "")
            return body if len(body) <= 115 else body[:112] + "…"
        if kind in {"sticker", "video_sticker", "animated_sticker"}:
            label = labels[kind]
        else:
            label = (media.get("file_name") if kind == "document" else None) or labels.get(kind, "Вложение")
        body = label + (": " + body if body else "")
    return (body if len(body) <= 115 else body[:112] + "…") or "Сообщение"


def summaries(db, user):
    items = conversation_dicts(db, available(db, user), include_messenger_accounts=False, viewer_role=user.role)
    previews = {}
    latest_by_id = {}
    last_unread_id = {}
    if items:
        ids = [i["id"] for i in items]
        # Only the indexed last-message pointers are needed, never the history.
        latest_by_id = dict(db.execute(select(Conversation.id, Message)
            .outerjoin(Message, Message.id == Conversation.last_message_id)
            .where(Conversation.id.in_(ids))).all())
        ranked = select(Message.id.label("id"), Message.conversation_id,
            func.row_number().over(partition_by=Message.conversation_id, order_by=Message.id.desc()).label("rank")
        ).where(Message.conversation_id.in_([i["id"] for i in items]),
                unread_condition(db, user.role)).subquery()
        rows = db.scalars(select(Message).join(ranked, Message.id == ranked.c.id)
                          .where(ranked.c.rank <= 3).order_by(Message.id)).all()
        for row in rows:
            label = "Администратор: " if row.sender_role == "admin" else ""
            previews.setdefault(row.conversation_id, []).append(label + panel_message_preview(row))
            last_unread_id[row.conversation_id] = row.id
    result = []
    for item in items:
        latest = latest_by_id.get(item["id"])
        unread = previews.get(item["id"], [])
        own = bool(latest and latest.sender_id == user.id)
        label = "Администратор: " if latest and latest.sender_role == "admin" else "Вы: " if own else ""
        show_latest = bool(latest and (not unread or (
            latest.sender_role == "admin" and latest.id > last_unread_id[item["id"]]
        )))
        result.append({"id": item["id"], "name": item["student" if user.role == "teacher" else "teacher"]["full_name"],
                       "unread": item["unread_count"],
                       "last_message": label + panel_message_preview(latest, own=own) if latest else "",
                       "last_at": item["last_message_at"] or item["created_at"],
                       "unread_previews": unread, "show_last_message": show_latest})
    return sorted(result, key=lambda i: (i["unread"] > 0, i["last_at"]), reverse=True)


def chat_view(db, user, conversation, read=False):
    rows = list(reversed(db.scalars(select(Message).where(
        Message.conversation_id == conversation.id).order_by(Message.id.desc()).limit(12)).all()))
    if read:
        mark_conversation_read(db, conversation, {"role": user.role, "user_id": user.id}, 0, [r.id for r in rows])
    total = db.scalar(select(Conversation.message_count).where(Conversation.id == conversation.id))
    return {"id": conversation.id, "name": (conversation.student if user.role == "teacher" else conversation.teacher).full_name,
            "total": total,
            "messages": [{"id": r.id, "name": ("Администратор" if r.sender_role == "admin" else
                                   "Вы" if r.sender_id == user.id else r.sender.full_name),
                          "text": r.text[:1000], "preview": panel_message_preview(r, own=r.sender_id == user.id),
                          "kind": r.content_type} for r in rows]}


def authorize_delivery(db, platform, job_id, claim=None):
    if claim is not None and (not isinstance(claim, str) or len(claim) != 32 or not all(c in "0123456789abcdef" for c in claim)):
        raise HTTPException(400, "invalid claim")
    if db.info.get("gateway_runtime"):
        begin_serialized_write(db)
    job = get_job(db, identifier(job_id), for_update=True)
    if not job or job.platform != platform or job.status not in PENDING:
        raise HTTPException(404, "job unavailable")
    same_claim = bool(claim and job.claim_id == claim)
    if job.status == "sending" and not same_claim:
        # Не повторяем отправку, если журнал коннектора потерян.
        raise HTTPException(425 if claim_is_recent(job) else 409, "delivery already claimed")
    if earlier_send_pending(db, job):
        raise HTTPException(425, "earlier delivery pending")
    result = job_payload(db, job)
    if result is None:
        record_result(db, job, "cancelled")
        raise HTTPException(403, "job no longer authorized")
    size = (result.get("media") or {}).get("file_size")
    if isinstance(size, int) and size > provider_attachment_limit(platform):
        record_result(db, job, "failed")
        raise HTTPException(413, "attachment exceeds provider limit")
    # Пакет из четырёх заданий должен помещаться в сообщение NATS.
    if len(encode(result)) > 60 * 1024:
        record_result(db, job, "failed")
        raise HTTPException(413, "delivery payload too large")
    job.status = "sending"
    job.started_at = now_utc()
    job.claim_id = claim
    db.commit()
    return result


def claim_unlinked_notice(db, platform, actor, explicit):
    """Reserve a noncritical notice before sending it, across connector processes."""
    if platform not in {"telegram", "max"}:
        raise HTTPException(403, "operation unavailable")
    if get_messenger_user(db, platform, actor) is not None:
        return {"send_notice": False}
    scope, key = unlinked_notice_key(platform, actor)
    now = datetime.now(UTC)
    # An explicit menu request may remind the user after a minute.
    # Atomic conditional update also handles concurrent PostgreSQL requests.
    if explicit:
        changed = db.execute(update(BotEventReceipt).where(
            BotEventReceipt.platform == scope, BotEventReceipt.event_id == key,
            BotEventReceipt.created_at <= now - timedelta(seconds=60),
        ).values(created_at=now)).rowcount
        if changed:
            db.commit()
            return {"send_notice": True}
    if db.get(BotEventReceipt, (scope, key)) is not None:
        return {"send_notice": False}
    db.add(BotEventReceipt(platform=scope, event_id=key, created_at=now))
    try:
        db.commit()
    except IntegrityError:
        # Another process reserved this notice first.
        db.rollback()
        return {"send_notice": False}
    return {"send_notice": True}


def claim_invalid_code_notice(db, platform, actor, event_id):
    """Reserve only an error for an account that is still unlinked."""
    if platform not in {"telegram", "max"}:
        raise HTTPException(403, "operation unavailable")
    if get_messenger_user(db, platform, actor) is not None:
        return {"send_notice": False}
    _, actor_key = unlinked_notice_key(platform, actor)
    key = hashlib.sha256(f"{actor_key}:{event_id}".encode()).hexdigest()
    scope = f"code:{platform}"
    if db.get(BotEventReceipt, (scope, key)) is not None:
        return {"send_notice": False}
    db.add(BotEventReceipt(platform=scope, event_id=key))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        return {"send_notice": False}
    return {"send_notice": True}


def rpc(db, platform, operation, payload):
    if operation == "delivery.authorize_batch":
        items = payload.get("jobs")
        if not isinstance(items, list) or not 1 <= len(items) <= 4:
            raise HTTPException(400, "invalid batch")
        result = {}
        for item in items:
            if not isinstance(item, dict):
                raise HTTPException(400, "invalid batch item")
            job_id = identifier(item.get("id"))
            try:
                result[job_id] = {"ok": True, "result": authorize_delivery(db, platform, job_id, item.get("claim"))}
            except HTTPException as exc:
                # Ошибка могла оставить занятой запись.
                db.rollback()
                result[job_id] = {"ok": False, "code": exc.status_code}
        return result

    if operation == "endpoint.student_candidates":
        # Telegram нужны ID учеников для проверки участников группы.
        if platform != "telegram":
            raise HTTPException(403, "operation unavailable")
        after = payload.get("after", 0)
        if isinstance(after, bool) or not isinstance(after, int) or after < 0:
            raise HTTPException(400, "invalid cursor")
        rows = db.execute(select(MessengerAccount.id, MessengerAccount.external_user_id)
                          .join(User, User.id == MessengerAccount.user_id)
                          .where(MessengerAccount.platform == platform, MessengerAccount.status == "linked",
                                 User.role == "student", MessengerAccount.id > after)
                          .order_by(MessengerAccount.id).limit(201)).all()
        return {"actors": [row[1] for row in rows[:200]],
                "next": rows[199][0] if len(rows) > 200 else None}

    actor = identifier(payload.get("actor"))
    if operation == "account.unlinked_notice":
        return claim_unlinked_notice(db, platform, actor, payload.get("explicit") is True)
    if operation == "account.invalid_code_notice":
        return claim_invalid_code_notice(db, platform, actor, identifier(payload.get("event_id")))
    user = get_messenger_user(db, platform, actor)
    if operation == "account.bind":
        if not _bind_limit.allow_and_record((platform, actor), 5, 900):
            raise HTTPException(429, "too many attempts")
        if payload.get("code"):
            bound_user, result = claim_messenger_connection_code(
                db, str(payload.get("code", ""))[:32], platform, actor,
                identifier(payload.get("chat_id")), str(payload.get("username") or "")[:255] or None)
            if bound_user is None:
                # The attempted code and the current authenticated account are
                # separate facts. Preserve genuine conflicts without switching profiles.
                if result not in {"identity_already_linked", "account_already_linked"}:
                    current = get_messenger_user(db, platform, actor)
                    if current is not None:
                        return {"account": identity(current), "conversations": summaries(db, current),
                                "reason": "already_linked"}
                return {"account": None, "reason": result}
            user = bound_user
        if user is None:
            return {"account": None, "conversations": []}
    if operation in {"account.resolve", "account.bind", "conversation.list"}:
        account = identity(user) if user else None
        if operation == "account.resolve" and payload.get("group") is True:
            # Для входящего сообщения проверяем участника и его назначение.
            items = available(db, user, limit=1) if user and user.role == "student" else []
            result = {"account": account, "conversations": [{"id": item.id} for item in items]}
            if platform == "telegram" and "chat_id" in payload and "thread_id" in payload:
                chat = identifier(payload["chat_id"])
                thread = identifier(payload["thread_id"])
                endpoint = db.get(ExternalEndpoint, (platform, user.id)) if items else None
                result["route_allowed"] = bool(items) and group_route_allowed(platform, endpoint, chat, thread)
                if not result["route_allowed"]:
                    result["route_reason"] = "stored topic mismatch" if items else "student or assignment unavailable"
            if platform == "max" and items and payload.get("chat_id"):
                endpoint = db.get(ExternalEndpoint, (platform, user.id))
                result["route_allowed"] = endpoint is not None and endpoint.chat_id == identifier(payload["chat_id"])
            return result
        if (operation == "account.resolve" and payload.get("for_message") is True
                and user and user.role == "student"):
            # Sending must not depend on formatting old message previews.
            return {"account": account, "conversations": [
                {"id": item.id} for item in available(db, user, limit=1)
            ]}
        return {"account": account, "conversations": summaries(db, user) if user else []}
    if user is None:
        raise HTTPException(403, "account not linked")
    if operation == "endpoint.bind":
        chat = identifier(payload.get("chat_id"))
        thread = identifier(payload["thread_id"]) if payload.get("thread_id") else ""
        if user.role != "student" or not available(db, user, limit=1):
            raise HTTPException(403, "endpoint unavailable")
        if platform == "telegram":
            if not thread or thread == "1":
                raise HTTPException(403, "endpoint unavailable")
            existing = db.get(ExternalEndpoint, (platform, user.id))
            if not group_route_allowed(platform, existing, chat, thread):
                return {"bound": False, "reason": "topic_locked"}
        if platform == "max":
            existing = db.get(ExternalEndpoint, (platform, user.id))
            if existing and existing.chat_id != chat:
                return {"bound": False, "reason": "group_locked"}
        bind_endpoint(db, platform, user, chat, thread)
        db.commit()
        return {"bound": True}
    if operation == "conversation.open":
        conversation = visible(db, user, payload.get("conversation_id"))
        return chat_view(db, user, conversation, read=True)
    if operation == "panel.sync":
        items = summaries(db, user)
        selected = payload.get("conversation_id")
        current = next((i for i in items if i["id"] == selected), None)
        return {"account": identity(user), "conversations": items,
                "chat": chat_view(db, user, visible(db, user, selected)) if current else None}
    raise HTTPException(404, "unknown operation")


def receive_message(db, platform, payload, enabled_platforms, media_path):
    event_id = identifier(payload.get("id"))
    if len(event_id) > 200:
        raise ValueError("event ID too long")
    if db.get(BotEventReceipt, (platform, event_id)):
        return
    user = get_messenger_user(db, platform, identifier(payload.get("actor")))
    if not user or user.role not in {"teacher", "student"}:
        raise HTTPException(403, "account unavailable")
    if user.role == "student":
        choices = available(db, user, limit=1)
        if not choices:
            raise HTTPException(403, "no assigned conversation")
        conversation = choices[0]
    else:
        conversation = visible(db, user, payload.get("conversation_id"))
    chat = identifier(payload.get("chat_id"))
    thread = identifier(payload["thread_id"]) if payload.get("thread_id") else ""
    group = payload.get("channel") == "group"
    if group:
        if user.role != "student" or (platform == "telegram" and (not thread or thread == "1")):
            raise HTTPException(403, "group sender unavailable")
    elif payload.get("channel") != "private":
        raise ValueError("unknown channel type")
    external_message_id = identifier(payload.get("external_message_id", event_id))
    source_event = f"{platform}:{chat}:{external_message_id}"
    if len(source_event) > 255:
        raise ValueError("source event too long")
    if db.scalar(select(Message.id).where(Message.sender_id == user.id,
                 Message.source_platform == platform, Message.source_event_id == source_event)):
        db.add(BotEventReceipt(platform=platform, event_id=event_id))
        db.commit()
        return
    kind = payload.get("kind", "text")
    if kind not in KINDS:
        raise ValueError("unknown message kind")
    text = payload.get("text", "")
    if not isinstance(text, str) or len(text) > 12000:
        raise ValueError("invalid message text")
    if kind == "text" and not text.strip():
        raise ValueError("empty text")
    route_changed = False
    if group:
        endpoint = db.get(ExternalEndpoint, (platform, user.id))
        same_route = endpoint is not None and endpoint.chat_id == chat and endpoint.thread_id == thread
        if not same_route:
            if platform == "max":
                raise HTTPException(403, "group not linked")
            if not group_route_allowed(platform, endpoint, chat, thread):
                raise HTTPException(403, "group not linked")
            bind_endpoint(db, platform, user, chat, thread)
            route_changed = True
    metadata = {"source_mode": "group_topic" if payload.get("channel") == "group" else "private",
                "source_chat_id": chat, "source_thread_id": thread or None, "source_platform": platform}
    media = payload.get("media")
    if media:
        path, storage_key = media_path(platform, event_id)
        if not path.is_file():
            raise ValueError("media not uploaded")
        filename = str(media.get("file_name") or "attachment").replace("\\", "/").rsplit("/", 1)[-1]
        metadata["media"] = {"kind": kind, "file_name": filename[:180],
            "mime_type": safe_media_type(media.get("mime_type")), "file_size": path.stat().st_size,
            "local_path": storage_key, "archive_status": "stored"}
        for key in ("width", "height"):
            dimension = media.get(key)
            if isinstance(dimension, int) and not isinstance(dimension, bool) and 0 < dimension <= 32768:
                metadata["media"][key] = dimension
    if payload.get("media_unavailable") and not media:
        metadata["media"] = {"kind": kind, "archive_status": "download_failed"}
    reference = payload.get("telegram_file")
    if platform == "telegram" and kind in {"photo", "document", "audio", "video", "voice", "video_note", "sticker", "animation"} and isinstance(reference, dict):
        bot_id, file_id = reference.get("bot_id"), reference.get("file_id")
        if (isinstance(bot_id, str) and bot_id.isascii() and bot_id.isdecimal() and len(bot_id) <= 20
                and isinstance(file_id, str) and 0 < len(file_id) <= 1024
                and file_id.isascii() and all(c.isalnum() or c in "_-" for c in file_id)
                and reference.get("kind") == kind):
            metadata["telegram_file"] = {"bot_id": bot_id, "file_id": file_id, "kind": kind}
    reference = payload.get("max_file")
    if platform == "max" and kind in {"photo", "document", "audio", "video", "voice", "animation"} and isinstance(reference, dict):
        bot, token, native_type = reference.get("bot"), reference.get("token"), reference.get("type")
        if (isinstance(bot, str) and len(bot) == 64 and all(c in "0123456789abcdef" for c in bot)
                and isinstance(token, str) and 0 < len(token) <= 2048 and not any(c.isspace() for c in token)
                and native_type in {"image", "video", "audio", "file"}):
            metadata["max_file"] = {"bot": bot, "token": token, "type": native_type}
    if kind == "location" and isinstance(payload.get("location"), dict):
        metadata["location"] = payload["location"]
    if kind == "poll" and isinstance(payload.get("poll"), dict):
        metadata["poll"] = payload["poll"]
    row = Message(conversation_id=conversation.id, sender_id=user.id, sender_role=user.role,
        content_type=kind, text=text,
        metadata_json=encode_message_metadata(metadata), delivery_status="delivered",
        source_platform=platform, source_event_id=source_event)
    db.add(row)
    db.add(BotEventReceipt(platform=platform, event_id=event_id))
    student_read_at = None
    student_read_ids = []
    try:
        db.flush()
        if user.role == "student":
            student_read_at = datetime.now(UTC).isoformat()
            student_read_ids = db.scalars(
                update(Message)
                .where(
                    Message.conversation_id == conversation.id,
                    Message.sender_role == "teacher",
                    Message.id < row.id,
                    Message.student_read_at.is_(None),
                )
                .values(student_read_at=student_read_at)
                .returning(Message.id),
                execution_options={"synchronize_session": "fetch"},
            ).all()
        enqueue_web_delivery(db, row, enabled_platforms)
        db.commit()
    except IntegrityError:
        db.rollback()
        if db.get(BotEventReceipt, (platform, event_id)):
            return
        raise
    if route_changed:
        logger.info("Connector forum route saved platform=%s conversation_id=%s", platform, conversation.id)
    publish_conversation_update(db, conversation, message_id=row.id, sender_role=user.role)
    if student_read_ids:
        publish_conversation_update(
            db,
            conversation,
            action="read",
            actor_role="student",
            message_ids=sorted(student_read_ids),
            read_at=student_read_at,
        )
    receiver = conversation.teacher if user.role == "student" else conversation.student
    schedule_push(db, [receiver.id], PUSH_TITLE, push_body(user.full_name, row.text, kind=kind),
                  f"/?openConversation={conversation.id}", include_admin=True,
                  admin_body=push_body(user.full_name, row.text, recipient_name=receiver.full_name, kind=kind))
