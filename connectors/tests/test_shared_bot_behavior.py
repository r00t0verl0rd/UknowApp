import pytest

from connectors.common.commands import callback_action, panel_revision, recipient_ready
from connectors.common.media_formats import (
    delivery_text,
    max_inbound_kind,
    max_upload_kind,
    telegram_upload_kind,
)
from connectors.common.panel_text import input_placeholder, message_count_text, teacher_panel_text
from connectors.common.spool import EventSpool


@pytest.mark.parametrize("kind,mime,name,expected", [
    ("image", "image/gif", "a.gif", "animation"),
    ("audio", "audio/ogg", "a.ogg", "voice"),
    ("sticker", "image/png", "a.png", "sticker"),
    ("video", "video/mp4", "a.mp4", "video"),
])
def test_max_inbound_types(kind, mime, name, expected):
    assert max_inbound_kind(kind, mime, name) == expected


@pytest.mark.parametrize("kind,mime,name,max_kind,tg_kind", [
    ("voice", "audio/ogg", "a.ogg", "file", "voice"),
    ("voice", "audio/mpeg", "a.mp3", "audio", "voice"),
    ("sticker", "image/webp", "a.webp", "file", "document"),
    ("sticker", "image/png", "a.png", "image", "photo"),
    ("sticker", "application/octet-stream", "a.tgs", "file", "document"),
    ("video_note", "video/mp4", "a.mp4", "video", "video"),
    ("animation", "image/gif", "a.gif", "image", "animation"),
    ("animation", "video/mp4", "a.mp4", "video", "animation"),
])
def test_portable_media(kind, mime, name, max_kind, tg_kind):
    media = {"mime_type": mime, "file_name": name}
    assert max_upload_kind(kind, media) == max_kind
    assert telegram_upload_kind(kind, media) == tg_kind
    assert delivery_text({"kind": kind, "text": "Teacher", "media": media}) == "Teacher"
    assert delivery_text({"kind": kind, "text": "Teacher\n[My caption]", "media": media}) == "Teacher\n[My caption]"


def test_revision_and_recipient_guard(tmp_path):
    spool = EventSpool(tmp_path / "spool.db", "bot")
    try:
        actions = ["open:1", "open:2", "back", "refresh"]
        rev, state = panel_revision({}, 0, {"id": 1}, actions)
        panel = {"revision": rev, "navigation_state": state, "actions": actions, "role": "teacher", "recipient": 1}
        spool.save_panel("42", panel)
        spool.select_conversation("42", 1)
        assert recipient_ready(spool, "42", [{"id": 1}, {"id": 2}])
        assert callback_action(rev + ":open:2", panel) == "open:2"
        assert callback_action(rev + ":open:99", panel) is None
        assert panel_revision(panel, 0, {"id": 1}, actions)[0] == rev
        new_rev, _ = panel_revision(panel, 0, {"id": 2}, actions)
        assert new_rev != rev
        spool.select_conversation("42", 2)
        assert not recipient_ready(spool, "42", [{"id": 1}, {"id": 2}])
        assert callback_action(rev + ":open:2", {**panel, "revision": new_rev}) is None
    finally:
        spool.close()


def test_panel_keeps_recipient_and_latest_history():
    chat = {"id": 1, "name": "Ученик", "total": 12,
            "messages": [{"name": "Вы", "preview": "😀" * 400} for _ in range(11)] +
                        [{"name": "Ученик", "preview": "Последнее сообщение"}]}
    text = teacher_panel_text(chat, [], 0, 1)
    assert text.startswith("🔸 Ученик\n")
    assert text.endswith("Последнее сообщение")
    assert len(text.encode("utf-16-le")) <= 7800


@pytest.mark.parametrize("text,page", [("/menu", 0), ("Menu", 0), ("меню", 0), ("/menu 2", 1), ("/start", 0), ("hello", None)])
def test_shared_menu_commands(text, page):
    from connectors.common.commands import menu_page
    assert menu_page(text) == page


def test_unavailable_special_attachment_is_marked():
    assert "файл недоступен" in delivery_text({"kind": "sticker", "text": "Teacher"})


def test_main_panel_format_and_safe_html():
    assert input_placeholder(None) == "Сперва выберите ученика"
    chat = {"id": 1, "name": "Аня <&>", "total": 13,
            "messages": [{"name": "Вы", "preview": "📎 Документ: <текст> & фото"}]}
    assert input_placeholder(chat) == "Кому: Аня <&>"
    assert len(input_placeholder({"name": "А" * 100})) == 64
    text = teacher_panel_text(chat, [], 0, 1)
    assert text == ("🔸 Аня &lt;&amp;&gt;\nПоказано сообщений: 1 из 13.\n\n"
                    "Вы: 📎 Документ: &lt;текст&gt; &amp; фото")
    assert "Кому: Аня &lt;&amp;&gt;" in teacher_panel_text(chat, [], 0, 1, show_placeholder=True)
    visible = [{"name": "Аня", "unread": 4, "unread_previews": ["1", "2", "3"],
                "last_message": "Администратор: 4", "show_last_message": True},
               {"name": "Борис", "unread": 0, "last_message": "", "show_last_message": False}]
    menu = teacher_panel_text(None, visible, 0, 2, show_placeholder=True)
    assert menu.startswith("<b>▫️ <u>Ваша группа:</u></b>\nСперва выберите ученика")
    assert "…ещё 1 сообщение" in menu
    assert "Администратор: 4" in menu
    assert "Страница 1 из 2." in menu

@pytest.mark.parametrize("text,expected", [
    ("abcd-2345", "ABCD2345"),
    (" ABCD\t2345\n", "ABCD2345"),
    ("ABCD2345 extra", None),
    ("", None),
    ("12345678", None),
])
def test_shared_connection_code_detection(text, expected):
    from connectors.common.commands import connection_code
    assert connection_code(text) == expected


@pytest.mark.parametrize("count,expected", [(1, "1 сообщение"), (2, "2 сообщения"), (5, "5 сообщений"),
    (11, "11 сообщений"), (21, "21 сообщение"), (24, "24 сообщения"), (111, "111 сообщений")])
def test_panel_message_count_grammar(count, expected):
    assert message_count_text(count) == expected



def test_unlinked_notice_requires_core_permission_and_survives_ambiguous_send(tmp_path):
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from connectors.common.panel_text import notify_unlinked

    async def run():
        first = EventSpool(tmp_path / "first.db", "bot")
        second = EventSpool(tmp_path / "second.db", "bot")
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"send_notice": True}, {"send_notice": False},
        ]))
        send = AsyncMock(side_effect=TimeoutError)
        try:
            # The provider might have sent the message even if its response was lost.
            with pytest.raises(TimeoutError):
                await notify_unlinked(first, "42", send, gateway=gateway, explicit=True)
            await notify_unlinked(first, "42", send, gateway=gateway, explicit=True)
            await notify_unlinked(second, "42", send, gateway=gateway, explicit=True)
            send.assert_awaited_once()
            assert gateway.rpc.await_count == 2
        finally:
            first.close()
            second.close()

    asyncio.run(run())
