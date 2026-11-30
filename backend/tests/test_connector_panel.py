"""Core supplies bounded, authorized, read-aware panel data; provider UI is outside Core."""
from app.bots_gateway.gateway import media_path
from app.bots_gateway.operations import receive_message, rpc
from app.models import Message
from app.modules.communication.accounts import sync_messenger_account
from helpers import create_conversation


def test_panel_preview_and_bounded_history(api):
    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        sync_messenger_account(db, chat.teacher_id, "alpha", "teacher")
        sync_messenger_account(db, chat.student_id, "alpha", "student")
        db.commit()
        for i in range(15):
            receive_message(db, "alpha", {"id":f"event-{i}", "actor":"student", "chat_id":"student",
                "channel":"private", "kind":"text", "text":f"message {i}"}, (), media_path)
        menu = rpc(db, "alpha", "conversation.list", {"actor":"teacher"})
        assert menu["conversations"][0]["unread"] == 15
        assert menu["conversations"][0]["unread_previews"] == ["message 12","message 13","message 14"]
        view = rpc(db, "alpha", "panel.sync", {"actor":"teacher","conversation_id":chat.id})
        assert view["chat"]["total"] == 15
        assert len(view["chat"]["messages"]) == 12
        assert view["conversations"][0]["unread"] == 15
        rpc(db, "alpha", "conversation.open", {"actor":"teacher","conversation_id":chat.id})
        assert rpc(db, "alpha", "conversation.list", {"actor":"teacher"})["conversations"][0]["unread"] == 3
        assert db.query(Message).count() == 15


def test_panel_attachment_preview_matches_main():
    import json
    from types import SimpleNamespace

    from app.bots_gateway.operations import panel_message_preview

    def preview(kind, text="", **media):
        return panel_message_preview(SimpleNamespace(content_type=kind, text=text,
            metadata_json=json.dumps({"media": media})))

    assert preview("voice") == "🎤 Голосовое сообщение"
    assert preview("video_note") == "🎥 Видеокружок"
    assert preview("photo", "  моя   подпись ") == "🖼 Фотография: моя подпись"
    assert preview("document", "ДЗ", file_name="lesson.pdf") == "lesson.pdf: ДЗ"
    assert preview("animation") == "🎞 Анимация"
    assert preview("sticker", file_name="sticker.webp") == "😊 Стикер"
    assert preview("sticker", file_name="sticker.tgs") == "✨ Анимированный стикер"
    assert preview("sticker", file_name="sticker.webm") == "🎞 Видео-стикер"
    assert preview("location") == "📍 Геопозиция"
    assert preview("contact") == "Контакт"
    assert preview("poll") == "Опрос"
    assert preview("text", "a" * 116) == "a" * 112 + "…"


def test_own_attachment_previews_use_actions_and_keep_original_text():
    import json
    from types import SimpleNamespace

    from app.bots_gateway.operations import panel_message_preview

    def preview(kind, text="", own=True, **media):
        return panel_message_preview(SimpleNamespace(content_type=kind, text=text,
            metadata_json=json.dumps({"media": media})), own=own)

    assert preview("photo") == "отправили картинку."
    assert preview("document", file_name="image.webp", mime_type="image/webp") == "отправили картинку."
    assert preview("voice", file_name="audio.ogg") == "отправили голосовое сообщение."
    assert preview("video_note") == "отправили видеокружок."
    assert preview("video") == "отправили видео."
    assert preview("audio") == "отправили аудио."
    assert preview("document", file_name="lesson.pdf") == "отправили документ «lesson.pdf»."
    assert preview("photo", "Это ДЗ") == "отправили картинку. Это ДЗ"
    assert preview("text", "Отправь картинку") == "Отправь картинку"
    assert preview("photo", own=False, file_name="image.webp") == "🖼 Фотография"
    assert preview("voice", own=False, file_name="audio.ogg") == "🎤 Голосовое сообщение"
