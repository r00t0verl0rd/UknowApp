"""Отметки прочтения: помечают входящие сообщения прочитанными и публикуют событие."""

from datetime import UTC, datetime

from sqlalchemy import select, update

from app.infrastructure.storage.personal_counters import personal_unread_condition
from app.models import Message, PersonalMessage
from app.modules.conversations.service import (
    publish_conversation_update,
    read_cursor,
    unread_condition,
)
from app.modules.personal_chat.service import publish_personal_update

from . import inbox


def mark_conversation_read(db, conversation, principal, after_id: int, visible_ids=None) -> None:
    """Store independent visible-message receipts for each role."""
    role = principal["role"]
    if role not in {"teacher", "student", "admin"} or (visible_ids is not None and not visible_ids):
        return
    if role == "admin" and visible_ids is None:
        return
    if inbox.independent(principal):
        return inbox.read(db,conversation,principal,after_id,visible_ids)
    read_column = {"teacher": Message.teacher_read_at, "student": Message.student_read_at,
                   "admin": Message.admin_read_at}[role]
    filters = (
        Message.conversation_id == conversation.id,
        unread_condition(db, role),
        *([Message.id > read_cursor(conversation.id, role)] if role != "admin" else []),
        Message.id > after_id,
        *([Message.id.in_(visible_ids)] if visible_ids is not None else []),
    )
    # Не блокируем запись в SQLite при открытии уже прочитанного диалога.
    if db.scalar(select(Message.id).where(*filters).limit(1)) is None:
        return
    read_at = datetime.now(UTC).isoformat()
    ids = db.scalars(update(Message).where(*filters)
      .values({read_column.key: read_at})
      .returning(Message.id), execution_options={"synchronize_session": "fetch"}).all()
    if not ids:
        db.rollback()
        return
    db.commit()
    publish_conversation_update(
        db, conversation, action="read", actor_role=role,
        message_ids=sorted(ids), read_at=read_at,
    )


def mark_personal_read(db, item, principal, after_id: int, visible_ids=None) -> None:
    """Помечает прочитанными новые сообщения собеседника в личном диалоге."""
    role = principal["role"]
    if visible_ids is not None and not visible_ids:
        return
    if inbox.independent(principal,item):
        return inbox.read(db,item,principal,after_id,visible_ids)
    read_column = PersonalMessage.admin_read_at if role == "admin" else PersonalMessage.participant_read_at
    filters = (
        PersonalMessage.conversation_id == item.id,
        personal_unread_condition(role),
        PersonalMessage.id > after_id,
        *([PersonalMessage.id.in_(visible_ids)] if visible_ids is not None else []),
    )
    if db.scalar(select(PersonalMessage.id).where(*filters).limit(1)) is None:
        return
    read_at = datetime.now(UTC)
    read_ids = db.scalars(update(PersonalMessage)
        .where(*filters)
        .values({read_column.key: read_at})
        .returning(PersonalMessage.id), execution_options={"synchronize_session": "fetch"}).all()
    if not read_ids:
        db.rollback()
        return
    db.commit()
    publish_personal_update(
        db, item, action="read", actor_role=role,
        message_ids=read_ids, read_at=read_at.isoformat(),
    )
