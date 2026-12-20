"""Данные переписок и счётчики непрочитанных."""

from sqlalchemy import and_, literal_column, select
from sqlalchemy.orm import Session

from app.event_hub import publish_chat_update
from app.infrastructure.storage.media import decode_attachment_metadata
from app.models import Conversation, Message
from app.modules.messaging import inbox
from app.modules.users.service import user_dict


def conversation_dicts(
    db: Session,
    conversations: list[Conversation],
    include_messenger_accounts: bool = True,
    viewer_role: str = "teacher",
    principal=None,
) -> list[dict]:
    if not conversations:
        return []

    conversation_ids = [item.id for item in conversations]
    summaries = _summary_rows(db, conversation_ids)
    counts = inbox.counts(db,principal,conversations,False)

    result = []
    for conversation in conversations:
        _, message_count, teacher_unread, student_unread, admin_unread, observer_unread, last_message = summaries[conversation.id]
        unread_count = {"teacher": teacher_unread, "student": student_unread, "admin": admin_unread}.get(viewer_role, teacher_unread)
        result.append({
            "id": conversation.id,
            "status": conversation.status,
            "created_at": conversation.created_at.isoformat(),
            "teacher": user_dict(conversation.teacher, include_messenger_accounts=include_messenger_accounts),
            "student": user_dict(conversation.student, include_messenger_accounts=include_messenger_accounts),
            "last_message": message_preview(last_message),
            "last_message_at": last_message.created_at.isoformat() if last_message else None,
            "message_count": message_count,
            "unread_count": unread_count,
            **({"admin_unread_count": counts.get(conversation.id,observer_unread)} if viewer_role == "admin" else {}),
        })
    return result


def conversation_dict(
    db: Session, conversation: Conversation, include_messenger_accounts: bool = True,
) -> dict:
    return conversation_dicts(db, [conversation], include_messenger_accounts)[0]



def message_preview(item: Message | None) -> str:
    if item is None:
        return "Переписка пока пуста"
    if item.content_type == "text":
        return item.text or "Сообщение"
    metadata = decode_attachment_metadata(item.metadata_json)
    media_name = (metadata.get("media") or {}).get("file_name")
    label = {
        "photo": "🖼 Фотография",
        "voice": "🎤 Голосовое сообщение",
        "audio": "🎵 Аудио",
        "video": "🎬 Видео",
        "video_note": "⭕ Видеосообщение",
        "document": "📎 Документ",
        "sticker": "Стикер",
        "animation": "GIF-анимация",
    }.get(item.content_type, "📎 Вложение")
    return (media_name or label) + ((": " + item.text) if item.text else "")


def unread_condition(db, role: str):
    teacher_unread = and_(
        Message.sender_role.in_((literal_column("'student'"), literal_column("'admin'"))),
        Message.teacher_read_at.is_(None),
    )
    student_unread = and_(
        Message.sender_role.in_((literal_column("'teacher'"), literal_column("'admin'"))),
        Message.student_read_at.is_(None),
    )
    if role == "admin":
        return and_(Message.sender_role.in_((literal_column("'teacher'"), literal_column("'student'"))), Message.admin_read_at.is_(None))
    return student_unread if role == "student" else teacher_unread


def read_cursor(conversation_id, role):
    column = Conversation.student_last_read_id if role == "student" else Conversation.teacher_last_read_id
    return select(column).where(Conversation.id == conversation_id).scalar_subquery()


def _summary_rows(db, conversation_ids):
    # Читаем актуальные столбцы: триггер мог изменить объект в ORM-кеше.
    rows = db.execute(
        select(Conversation.id, Conversation.message_count, Conversation.teacher_unread_count,
               Conversation.student_unread_count, Conversation.admin_unread_count,
               Conversation.admin_observer_unread_count, Message)
        .outerjoin(Message, Message.id == Conversation.last_message_id)
        .where(Conversation.id.in_(conversation_ids))
    ).all()
    return {row[0]: row for row in rows}


def conversation_event_summaries(db: Session, conversation: Conversation) -> dict[str, dict]:
    """Constant-size indexed summary for all roles."""
    _, total, teacher_unread, student_unread, admin_unread, observer_unread, last_message = _summary_rows(db, [conversation.id])[conversation.id]
    last_message_preview = message_preview(last_message)
    if len(last_message_preview) > 240:
        last_message_preview = last_message_preview[:237] + "…"
    common = {
        "id": conversation.id,
        "status": conversation.status,
        "created_at": conversation.created_at.isoformat(),
        "teacher": user_dict(conversation.teacher, include_messenger_accounts=False),
        "student": user_dict(conversation.student, include_messenger_accounts=False),
        "last_message": last_message_preview,
        "last_message_at": last_message.created_at.isoformat() if last_message else None,
        "message_count": int(total),
    }
    return {
        "teacher": {**common, "unread_count": int(teacher_unread)},
        "student": {**common, "unread_count": int(student_unread)},
        "admin": {**common, "unread_count": int(admin_unread), "admin_unread_count": int(observer_unread)},
    }


def publish_conversation_update(
    db: Session,
    conversation: Conversation,
    *,
    message_id: int | None = None,
    action: str = "upsert",
    actor_role: str | None = None,
    message_ids: list[int] | None = None,
    sender_role: str | None = None,
    read_at: str | None = None,
    admin_message_status: dict | None = None,
) -> None:
    """Передать событие чата с актуальными счётчиками."""
    publish_chat_update(
        conversation.id,
        message_id=message_id,
        action=action,
        actor_role=actor_role,
        message_ids=message_ids,
        sender_role=sender_role,
        read_at=read_at,
        # Статусы внешней доставки видит только администратор.
        audience=None if action == "delivery" or (action == "read" and actor_role == "admin") else {
            "teacher_id": conversation.teacher_id,
            "student_id": conversation.student_id,
        },
        # Статус доставки не меняет счётчики и превью диалога.
        summary_by_role=None if action == "delivery" else conversation_event_summaries(db, conversation),
        db=db,
        admin_message_status=admin_message_status,
    )
