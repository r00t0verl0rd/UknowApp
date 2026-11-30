"""Preview requests are authorized against the stored message, not arbitrary URLs."""
from fastapi import APIRouter, HTTPException, Response

from app.core.chat_read_limits import run_chat_read
from app.infrastructure.storage.link_preview import first_url, preview_for, PreviewBusy
from app.models import Message
from app.modules.dependencies import Db, PanelUser
from app.modules.messaging.service import panel_visible_conversation
from app.modules.personal_chat.operations import personal_message

router = APIRouter()


def message_url(message_id, principal, db, personal):
    if personal:
        text = personal_message(message_id, principal, db)["text"]
    else:
        item = db.get(Message, message_id)
        if not item:
            raise HTTPException(404, "Сообщение не найдено")
        panel_visible_conversation(db, principal, item.conversation_id)
        text = item.text
    url = first_url(text)
    db.rollback()
    return url


async def response_for(message_id, principal, db, personal):
    url = await run_chat_read(message_url, message_id, principal, db, personal)
    if not url:
        return Response(status_code=204)
    try:
        result = await preview_for(url)
    except PreviewBusy:
        return Response(status_code=503, headers={"Retry-After": "2"})
    return {**result, "url": url} if result else Response(status_code=204)


@router.get("/panel/messages/{message_id}/link-preview")
async def conversation_link_preview(message_id: int, principal: PanelUser, db: Db):
    return await response_for(message_id, principal, db, False)


@router.get("/panel/personal-messages/{message_id}/link-preview")
async def personal_link_preview(message_id: int, principal: PanelUser, db: Db):
    return await response_for(message_id, principal, db, True)
