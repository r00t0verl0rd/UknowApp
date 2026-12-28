"""Operations for personal chats, independent of HTTP routing."""

import logging
import shutil

from fastapi import HTTPException, UploadFile
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from app.core.database import SessionLocal, begin_serialized_write
from app.event_hub import publish_chat_update
from app.infrastructure.storage.attachment_groups import (
    attachment_group_metadata,
    group_zip_response,
)
from app.infrastructure.storage.media import (
    MEDIA_DIR,
    annotate_media_availability,
    decode_attachment_metadata,
    delete_message_media,
    stored_media_path,
)
from app.infrastructure.storage.message_metadata import encode_message_metadata
from app.infrastructure.storage.personal_counters import personal_unread_condition
from app.infrastructure.storage.uploads import (
    store_panel_attachment,
    uploaded_attachment_dimensions,
)
from app.models import (
    PersonalConversation,
    PersonalMediaCleanup,
    PersonalMessage,
    User,
)
from app.modules.messaging.history import history_page
from app.modules.messaging.read_state import mark_personal_read
from app.modules.notifications.content import PUSH_TITLE, push_body
from app.modules.notifications.service import schedule_push
from app.modules.personal_chat.service import (
    personal_conversation,
    personal_conversation_dict,
    personal_stats,
    publish_personal_update,
)
from app.request_validation import message_payload, personal_conversation_payload

logger = logging.getLogger(__name__)


def personal_conversations(principal: dict, db: Session):
    statement = select(PersonalConversation).options(
        joinedload(PersonalConversation.participant),
        joinedload(PersonalConversation.admin),
    ).order_by(PersonalConversation.created_at.desc(), PersonalConversation.id.desc())
    if principal["role"] == "admin":
        statement = statement.where(PersonalConversation.admin_id == principal["admin_id"])
    else:
        statement = statement.where(PersonalConversation.participant_id == principal["user_id"])
    # Список уже содержит счётчики и участника.
    items = db.scalars(statement.execution_options(populate_existing=True)).all()
    role = principal["role"]
    return [
        personal_conversation_dict(
            item, role,
            item.admin_unread_count if role == "admin" else item.participant_unread_count,
            item.last_message_at,
        )
        for item in items
    ]


def personal_summaries(db: Session, items: list[PersonalConversation], role: str) -> list[dict]:
    if not items:
        return []
    stats = personal_stats(db, [item.id for item in items])
    return [personal_conversation_dict(item, role,
                stats[item.id].admin_unread_count if role == "admin" else stats[item.id].participant_unread_count,
                stats[item.id].last_message_at) for item in items]


def create_personal_conversation(payload: dict, principal: dict, db: Session):
    payload = personal_conversation_payload(payload)
    if principal["role"] != "admin":
        raise HTTPException(status_code=403, detail="Создавать личные диалоги может только администратор")
    begin_serialized_write(db)
    participant = db.get(User, payload["user_id"], with_for_update=True)
    if not participant or participant.archived_at or participant.role not in {"teacher", "student"}:
        raise HTTPException(status_code=404, detail="Участник не найден")
    item = db.scalar(select(PersonalConversation).where(
        PersonalConversation.participant_id == participant.id,
        PersonalConversation.admin_id == principal["admin_id"]))
    if not item:
        item = PersonalConversation(participant_id=participant.id, admin_id=principal["admin_id"])
        db.add(item)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            item = db.scalar(select(PersonalConversation).where(
                PersonalConversation.participant_id == participant.id,
                PersonalConversation.admin_id == principal["admin_id"]))
            if item is None:
                raise
        else:
            publish_personal_update(db, item)
            return personal_conversation_dict(item, principal["role"])
    return personal_summaries(db, [item], principal["role"])[0]


def delete_personal_conversation(conversation_id: int, principal: dict, db: Session):
    """Навсегда удалить личный чат, его сообщения и локальные вложения."""
    if principal["role"] != "admin":
        raise HTTPException(status_code=403, detail="Удалять личные диалоги может только администратор")
    begin_serialized_write(db)
    item = personal_conversation(db, principal, conversation_id)
    _require_active_participant(db, item)
    participant_id = item.participant_id

    # Сначала удаляем дочерние записи: внешний ключ не использует CASCADE.
    db.add(PersonalMediaCleanup(conversation_id=conversation_id))
    result = db.execute(delete(PersonalMessage).where(PersonalMessage.conversation_id == conversation_id))
    db.delete(item)
    db.commit()
    publish_chat_update(
        conversation_id, conversation_type="personal", action="delete_conversation",
        audience={"participant_id": participant_id, "admin_id": item.admin_id}, db=db,
    )
    cleaned = clean_personal_media(db, conversation_id)
    return {"ok": True, "deleted_conversation_id": conversation_id,
            "deleted_messages": result.rowcount, "media_cleanup_pending": not cleaned}


def clean_personal_media(db: Session, conversation_id: int) -> bool:
    directory = MEDIA_DIR / "personal" / str(conversation_id)
    try:
        if directory.parent.is_symlink():
            raise OSError("Unexpected symlink for personal media root")
        if directory.is_symlink():
            directory.unlink()
        else:
            shutil.rmtree(directory)
    except FileNotFoundError:
        # Другой процесс мог уже удалить каталог.
        if directory.exists() or directory.is_symlink():
            return False
    except OSError:
        logger.exception("Personal media cleanup pending: conversation_id=%s", conversation_id)
        return False
    db.execute(delete(PersonalMediaCleanup).where(PersonalMediaCleanup.conversation_id == conversation_id))
    db.commit()
    return True


def retry_personal_media_cleanup():
    with SessionLocal() as db:
        for conversation_id in db.scalars(select(PersonalMediaCleanup.conversation_id)).all():
            clean_personal_media(db, conversation_id)


def personal_conversation_summary(conversation_id: int, principal: dict, db: Session):
    item = personal_conversation(db, principal, conversation_id)
    return personal_summaries(db, [item], principal["role"])[0]


def personal_message_dict(row: PersonalMessage, principal: dict, *, read_only: bool = False) -> dict:
    metadata = annotate_media_availability(decode_attachment_metadata(row.metadata_json), MEDIA_DIR)
    if row.client_message_id:
        metadata["client_message_id"] = row.client_message_id
    if metadata.get("media"):
        metadata["media"] = {key: value for key, value in metadata["media"].items() if key != "local_path"}
    return {
        "id": row.id,
        "sender": (row.sender_admin.name if row.sender_admin else "Администратор")
            if row.sender_role == "admin" else row.sender.full_name,
        "sender_role": row.sender_role,
        "can_delete": not read_only and row.sender_role == principal["role"] and (
            row.sender_admin_id == principal.get("admin_id") if principal["role"] == "admin"
             else row.sender_id == principal.get("user_id")
        ),
        "content_type": metadata.get("media", {}).get("kind", "text"),
        "text": row.text,
        "metadata": metadata,
        "delivery_status": "delivered",
        "panel_read_at": (
            row.admin_read_at.isoformat() if row.sender_role != "admin"
            and row.admin_read_at else
            row.participant_read_at.isoformat() if row.sender_role == "admin"
            and row.participant_read_at else None
        ),
        "created_at": row.created_at.isoformat(),
    }


def personal_message_status_dict(row: PersonalMessage) -> dict:
    read_at = (
        row.admin_read_at if row.sender_role != "admin"
        else row.participant_read_at
    )
    return {"id": row.id, "panel_read_at": read_at.isoformat() if read_at else None}


def personal_messages(conversation_id: int, principal: dict, db: Session, after_id: int = 0,
                   limit: int | None = None, before_id: int | None = None,
                   mark_read: bool = True, forward: bool = False,
                   around_id: int | None = None, first_unread: bool = False):
    item = personal_conversation(db, principal, conversation_id)
    query = select(PersonalMessage).options(
        joinedload(PersonalMessage.sender).load_only(User.id, User.full_name),
        joinedload(PersonalMessage.sender_admin),
    ).where(
        PersonalMessage.conversation_id == item.id, PersonalMessage.id > after_id,
    )
    if first_unread and around_id is None:
        around_id = db.scalar(select(PersonalMessage.id).where(
            PersonalMessage.conversation_id == item.id,
            personal_unread_condition(principal["role"]),
        ).order_by(PersonalMessage.id).limit(1))
    if around_id is not None:
    # Ответ сразу содержит соседние страницы и якорное сообщение.
        size = limit or 50
        before = list(db.scalars(query.where(PersonalMessage.id < around_id)
                                 .order_by(PersonalMessage.id.desc()).limit(size)).all())
        following = list(db.scalars(query.where(PersonalMessage.id >= around_id)
                                    .order_by(PersonalMessage.id).limit(size)).all())
        rows = list(reversed(before)) + following
        return {"messages": [personal_message_dict(row, principal, read_only=bool(item.participant.archived_at)) for row in rows],
                "anchor_id": around_id, "has_older": len(before) == size,
                "has_newer": len(following) == size}
    if first_unread:
        size = limit or 50
        rows = list(reversed(db.scalars(query.order_by(PersonalMessage.id.desc()).limit(size)).all()))
        return {"messages": [personal_message_dict(row, principal, read_only=bool(item.participant.archived_at)) for row in rows],
                "anchor_id": None, "has_older": len(rows) == size, "has_newer": False}
    if before_id is not None:
        query = query.where(PersonalMessage.id < before_id)
    rows = history_page(db, query, PersonalMessage, limit, after_id, forward)
    if mark_read:
        mark_personal_read(db, item, principal, after_id, [row.id for row in rows])
    return [personal_message_dict(row, principal, read_only=bool(item.participant.archived_at)) for row in rows]


def personal_message(message_id: int, principal: dict, db: Session):
    row = db.get(PersonalMessage, message_id)
    if not row:
        raise HTTPException(status_code=404, detail="Сообщение не найдено")
    item = personal_conversation(db, principal, row.conversation_id)
    return personal_message_dict(row, principal, read_only=bool(item.participant.archived_at))


def _require_active_participant(db, item):
    participant = db.get(User, item.participant_id, with_for_update=True, populate_existing=True)
    if not participant or participant.archived_at:
        raise HTTPException(409, "Участник в архиве. Переписка доступна только для чтения.")
    return participant


def _personal_sender_id(db, principal, item):
    """Автор сообщения: администратор — без пользователя, остальные — только владелец диалога."""
    participant = _require_active_participant(db, item)
    if principal["role"] == "admin":
        return None
    sender = participant
    if not sender or sender.id != item.participant_id:
        raise HTTPException(status_code=403, detail="Нет доступа к личному диалогу")
    return sender.id


def _find_personal_message(db, principal, conversation_id, client_message_id):
    """Ищет уже сохранённое сообщение с тем же client_message_id (защита от повторной отправки)."""
    return db.scalar(
        select(PersonalMessage).where(
            PersonalMessage.conversation_id == conversation_id,
            PersonalMessage.sender_role == principal["role"],
            PersonalMessage.client_message_id == client_message_id,
        ).limit(1),
    )


def _commit_personal_message(db, row, principal, item, client_message_id, on_failure=None):
    """Сохраняет сообщение. При гонке по client_message_id возвращает существующее, иначе None."""
    db.add(row)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        if on_failure:
            on_failure()
        existing = client_message_id and _find_personal_message(db, principal, item.id, client_message_id)
        if existing:
            return existing
        raise
    except Exception:
        db.rollback()
        if on_failure:
            on_failure()
        raise
    db.refresh(row)
    return None


def _notify_personal(db, item, principal, row, preview, *, kind="text"):
    """Личные сообщения: только имя отправителя и короткий текст."""
    is_admin = principal["role"] == "admin"
    sender_name = principal["full_name"] if is_admin else item.participant.full_name
    schedule_push(
        db,
        [item.participant_id] if is_admin else [],
        PUSH_TITLE,
        push_body(sender_name, preview, kind=kind),
        f"/?openConversation={item.id}&type=personal",
        include_admin=not is_admin,
        admin_id=item.admin_id if not is_admin else None,
    )
    publish_personal_update(db, item, message_id=row.id, sender_role=principal["role"])


def send_personal_message(
    conversation_id: int,
    payload: dict,
    principal: dict,
    db: Session,
):
    payload = message_payload(payload)
    begin_serialized_write(db)
    item = personal_conversation(db, principal, conversation_id)
    if principal["role"] not in {"admin", "teacher", "student"}:
        raise HTTPException(status_code=403, detail="Недостаточно прав")
    sender_id = _personal_sender_id(db, principal, item)
    client_message_id = payload.get("client_message_id")
    if client_message_id:
        existing = _find_personal_message(db, principal, item.id, client_message_id)
        if existing:
            return personal_message_dict(existing, principal)

    row = PersonalMessage(
        conversation_id=item.id,
        sender_id=sender_id,
        sender_role=principal["role"],
        sender_admin_id=principal.get("admin_id") if principal["role"] == "admin" else None,
        text=payload["text"].strip(),
        client_message_id=client_message_id,
    )
    if not row.text:
        raise HTTPException(status_code=400, detail="Введите сообщение")
    existing = _commit_personal_message(db, row, principal, item, client_message_id)
    if existing:
        return personal_message_dict(existing, principal)
    _notify_personal(db, item, principal, row, row.text)
    return personal_message_dict(row, principal)


def personal_message_media(message_id: int, principal: dict, db: Session):
    """Только администратор и участник диалога могут получить его вложение."""
    row = db.get(PersonalMessage, message_id)
    if not row:
        raise HTTPException(status_code=404, detail="Сообщение не найдено")
    personal_conversation(db, principal, row.conversation_id)
    media = decode_attachment_metadata(row.metadata_json).get("media") or {}
    path = stored_media_path(media, MEDIA_DIR)
    if path is None:
        raise HTTPException(status_code=404, detail="Вложение недоступно")
    return path, media


def send_personal_attachment(
    conversation_id: int,
    principal: dict,
    db: Session,
    file: UploadFile,
    text: str = "",
    client_message_id: str | None = None,
):
    begin_serialized_write(db)
    item = personal_conversation(db, principal, conversation_id)
    if principal["role"] not in {"admin", "teacher", "student"}:
        raise HTTPException(status_code=403, detail="Недостаточно прав")
    if len(text or "") > 3900:
        raise HTTPException(status_code=400, detail="Текст к вложению слишком длинный")
    sender_id = _personal_sender_id(db, principal, item)
    client_message_id = (client_message_id or "").strip() or None
    if client_message_id and len(client_message_id) > 64:
        raise HTTPException(status_code=400, detail="Некорректный ID отправки")
    if client_message_id:
        existing = _find_personal_message(db, principal, conversation_id, client_message_id)
        if existing:
            return personal_message_dict(existing, principal)

    group_metadata = attachment_group_metadata(client_message_id, conversation_id, sender_id, principal["role"])
    if group_metadata and group_metadata["attachment_group"]["index"] and (text or "").strip():
        raise HTTPException(status_code=400, detail="Подпись указывается только у первого вложения")
    size, name, relative, mime_type, kind = store_panel_attachment(
        file, conversation_id, personal=True,
    )
    media = {
        "kind": kind,
        "file_name": name,
        "mime_type": mime_type,
        "file_size": size,
        "local_path": relative.as_posix(),
        "archive_status": "stored",
        **uploaded_attachment_dimensions(relative, mime_type),
    }
    metadata_json = encode_message_metadata({
        "media": media,
        **group_metadata,
    })
    row = PersonalMessage(
        conversation_id=item.id,
        sender_id=sender_id,
        sender_role=principal["role"],
        sender_admin_id=principal.get("admin_id") if principal["role"] == "admin" else None,
        text=(text or "").strip(),
        metadata_json=metadata_json,
        client_message_id=client_message_id,
    )
    existing = _commit_personal_message(
        db, row, principal, item, client_message_id,
        on_failure=lambda: delete_message_media(metadata_json),
    )
    if existing:
        return personal_message_dict(existing, principal)
    _notify_personal(db, item, principal, row, row.text, kind=kind)
    return personal_message_dict(row, principal)


def delete_personal_message(message_id: int, principal: dict, db: Session):
    begin_serialized_write(db)
    row = db.get(PersonalMessage, message_id)
    if not row:
        raise HTTPException(status_code=404, detail="Сообщение не найдено")
    item = personal_conversation(db, principal, row.conversation_id)
    if row.sender_role != principal["role"] or (
        row.sender_admin_id != principal.get("admin_id") if principal["role"] == "admin"
         else row.sender_id != principal.get("user_id")
    ):
        raise HTTPException(status_code=403, detail="Можно удалить только собственное сообщение")
    _require_active_participant(db, item)
    media_metadata = row.metadata_json
    db.delete(row)
    db.commit()
    delete_message_media(media_metadata)
    publish_personal_update(db, item, message_id=message_id, action="delete")
    return {"ok": True, "deleted_message_id": message_id}

def personal_attachment_group(message_id: int, principal: dict, db: Session, tz_offset=0):
    row = db.get(PersonalMessage, message_id)
    if not row:
        raise HTTPException(status_code=404, detail="Сообщение не найдено")
    personal_conversation(db, principal, row.conversation_id)
    return group_zip_response(db, row, PersonalMessage, tz_offset)
