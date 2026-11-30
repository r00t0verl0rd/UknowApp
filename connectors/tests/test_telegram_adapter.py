import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from aiogram.exceptions import TelegramForbiddenError
from aiogram.methods import GetChatMember
from aiogram.types import ReplyKeyboardMarkup, ReplyKeyboardRemove

from connectors.common.client import RpcError
from connectors.common.spool import EventSpool
from connectors.telegram.adapter import TelegramAdapter
from connectors.telegram.teacher_panel import TeacherPanel


@pytest.mark.parametrize("mode,base", [("cloud","https://api.telegram.org"), ("local","http://local-api:8081")])
def test_api_modes(mode, base, monkeypatch):
    monkeypatch.setenv("TELEGRAM_API_MODE", mode)
    monkeypatch.setenv("TELEGRAM_API_URL", "http://local-api:8081")
    adapter = TelegramAdapter(None, "123:" + "a" * 32)
    try:
        assert adapter.max_attachment_bytes == (20 if mode == "cloud" else 888) * 1024 ** 2
        assert adapter.base == base
        assert adapter.bot.session.api.is_local == (mode == "local")
    finally:
        asyncio.run(adapter.close())


def test_local_streams_large_file(tmp_path, monkeypatch):
    monkeypatch.setenv("TELEGRAM_API_MODE", "local")
    monkeypatch.setenv("TELEGRAM_FILES_DIR", str(tmp_path))
    source = tmp_path / "file.bin"
    with source.open("wb") as f:
        f.truncate(21 * 1024 * 1024)
    async def run():
        adapter = TelegramAdapter(None, "123:" + "a" * 32)
        try:
            count = 0
            async for chunk in adapter.chunks(str(source)):
                assert len(chunk) <= 65536
                count += len(chunk)
            assert count == source.stat().st_size
        finally:
            await adapter.close()
    asyncio.run(run())


def test_private_and_topic_calls_and_delete():
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(message_id=12)),
                                     delete_message=AsyncMock())
        for chat, thread in [("200", None), ("-1001","7")]:
            assert await adapter.send({"chat_id":chat,"thread_id":thread,"kind":"text","text":"hello"}, None) == 12
            await adapter.delete({"chat_id":chat,"external_message_id":"12"})
        assert adapter.bot.send_message.await_args_list[0].kwargs == {"chat_id":200,"text":"hello"}
        assert adapter.bot.send_message.await_args_list[1].kwargs["message_thread_id"] == 7
        assert adapter.bot.delete_message.await_count == 2
    asyncio.run(run())


def test_old_teacher_reply_buttons_are_removed_and_not_forwarded(tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(message_id=8)))
        adapter.teacher_panel = TeacherPanel(adapter.bot)
        spool = EventSpool(tmp_path / "tg-spool.db", "bot")
        spool.save_panel("42", {"message_id": 7, "role": "teacher", "text": "🔸 Старый ученик",
                                 "signature": json.dumps([[['Старый ученик']], "placeholder"], ensure_ascii=False)})
        view = {"account": {"role": "student"}, "conversations": [{"id": 2, "name": "Учитель"}]}
        gateway = SimpleNamespace(rpc=AsyncMock(return_value=view), inbound=AsyncMock())
        try:
            await adapter._handle_message("evt", {"from": {"id": 42}, "chat": {"id": 42, "type": "private"},
                "message_id": 9, "text": "Старый ученик"}, {"id": 42, "username": "student"},
                gateway, spool)
            gateway.inbound.assert_not_awaited()
            reply_markup = adapter.bot.send_message.await_args.kwargs["reply_markup"]
            assert isinstance(reply_markup, ReplyKeyboardRemove)
            assert spool.panel("42")["stale_buttons"] == ["Старый ученик"]
        finally:
            spool.close()
    asyncio.run(run())


def test_teacher_panel_edits_background_without_extra_message(tmp_path):
    view = {"account":{"role":"teacher"}, "conversations":[{"id":1,"name":"Student","unread":1,
            "last_message":"hi","unread_previews":["hi"]}]}
    async def run():
        spool = EventSpool(tmp_path / "spool.db", "bot")
        bot = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(message_id=123)),
                              edit_message_text=AsyncMock(), delete_message=AsyncMock())
        panel = TeacherPanel(bot)
        gateway = SimpleNamespace(rpc=AsyncMock(return_value=view))
        try:
            await panel.refresh("42", gateway, spool, view=view)
            assert spool.panel("42")["message_id"] == 123
            view["conversations"][0]["unread"] = 2
            await panel.refresh("42", gateway, spool, background=True)
            assert bot.send_message.await_count == 1
            assert bot.edit_message_text.await_count == 1
            assert "reply_markup" not in bot.edit_message_text.await_args.kwargs
            assert bot.edit_message_text.await_args.kwargs["parse_mode"] == "HTML"
            markup = bot.send_message.await_args.kwargs["reply_markup"]
            assert isinstance(markup, ReplyKeyboardMarkup)
            assert markup.is_persistent and not markup.one_time_keyboard
            assert markup.input_field_placeholder == "Сперва выберите ученика"
            assert bot.delete_message.await_count == 0
        finally:
            spool.close()
    asyncio.run(run())



def test_parallel_fanout_reuses_file_id():
    from collections import OrderedDict

    from aiogram.types import URLInputFile

    async def run():
        bot = SimpleNamespace(
            send_photo=AsyncMock(return_value=SimpleNamespace(message_id=123, photo=[SimpleNamespace(file_id="cached-photo")])),
            send_video=AsyncMock(), send_voice=AsyncMock(), send_audio=AsyncMock(),
            send_animation=AsyncMock(), send_document=AsyncMock())
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = bot
        adapter.file_ids = OrderedDict()
        adapter.media_locks = {}
        gateway = SimpleNamespace(media_url=lambda job_id: "http://backend/media/" + job_id, headers={})
        media = {"file_name":"one.jpg", "key":"immutable"}
        a = {"id":"a","chat_id":"10","kind":"photo","text":"hi","media":media}
        b = {**a,"id":"b","chat_id":"20"}
        assert await asyncio.gather(adapter.send(a, gateway), adapter.send(b, gateway)) == [123,123]
        calls = bot.send_photo.await_args_list
        assert isinstance(calls[0].kwargs["photo"], URLInputFile)
        assert calls[1].kwargs["photo"] == "cached-photo"
        assert not adapter.media_locks

    asyncio.run(run())


@pytest.mark.parametrize("mode,mib", [("cloud", 20), ("local", 888)])
def test_oversize_outbound_rejected_before_provider_call(mode, mib, monkeypatch):
    from connectors.common.client import DeliveryRejected
    monkeypatch.setenv("TELEGRAM_API_MODE", mode)
    async def run():
        adapter = TelegramAdapter(None, "123:" + "a" * 32)
        try:
            job = {"chat_id": "10", "text": "", "kind": "document",
                   "media": {"file_size": mib * 1024 ** 2 + 1}}
            with pytest.raises(DeliveryRejected):
                await adapter.send(job, None)
        finally:
            await adapter.close()
    asyncio.run(run())


def test_local_oversize_rejected_before_read(tmp_path, monkeypatch):
    monkeypatch.setenv("TELEGRAM_API_MODE", "local")
    monkeypatch.setenv("TELEGRAM_FILES_DIR", str(tmp_path))
    source = tmp_path / "big.bin"
    with source.open("wb") as f:
        f.truncate(888 * 1024 ** 2 + 1)
    async def run():
        adapter = TelegramAdapter(None, "123:" + "a" * 32)
        try:
            with pytest.raises(ValueError, match="invalid local media"):
                async for _ in adapter.chunks(str(source)):
                    pytest.fail("oversized file read")
        finally:
            await adapter.close()
    asyncio.run(run())


@pytest.mark.parametrize("mode,mib", [("cloud", 20), ("local", 888)])
@pytest.mark.parametrize("declared_size", [True, False])
def test_inbound_oversize_marked_unavailable(mode, mib, declared_size, monkeypatch):
    monkeypatch.setenv("TELEGRAM_API_MODE", mode)
    limit = mib * 1024 ** 2
    async def run():
        adapter = TelegramAdapter(None, "123:" + "a" * 32)
        original_bot = adapter.bot
        adapter.bot = SimpleNamespace(
            get_file=AsyncMock(return_value=SimpleNamespace(file_size=limit + 1, file_path="file.bin")))
        gateway = SimpleNamespace(
            rpc=AsyncMock(return_value={"account": {"role": "student"}, "conversations": [{"id": 1}]}),
            upload=AsyncMock(), inbound=AsyncMock())
        try:
            document = {"file_id": "x"}
            if declared_size:
                document["file_size"] = limit + 1
            update = {"message": {"from": {"id": 10}, "chat": {"id": 10, "type": "private"},
                                  "message_id": 1, "document": document, "caption": " \t "}}
            await adapter.handle("event", update, gateway, None)
            gateway.upload.assert_not_awaited()
            assert gateway.inbound.await_args.args[0]["media_unavailable"] is True
            assert adapter.bot.get_file.await_count == (0 if declared_size else 1)
        finally:
            await original_bot.session.close()
    asyncio.run(run())


@pytest.mark.parametrize("role", ["student", "teacher", None])
def test_forum_message_uses_actual_sender_and_topic(role):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock(), get_chat_member=AsyncMock(), me=AsyncMock())
        gateway = SimpleNamespace(
            rpc=AsyncMock(return_value={"account": {"role": role} if role else None,
                                        "conversations": [{"id": 1}]}),
            inbound=AsyncMock(),
        )
        message = {"from": {"id": 10}, "chat": {"id": -1001, "type": "supergroup", "is_forum": True},
                   "message_thread_id": 47, "is_topic_message": True, "message_id": 48, "text": "Домашнее задание"}
        await adapter.handle("message", {"message": message}, gateway, None)
        gateway.rpc.assert_awaited_once_with("account.resolve", actor="10", group=True, chat_id="-1001", thread_id="47")
        adapter.bot.get_chat_member.assert_not_awaited()
        adapter.bot.me.assert_not_awaited()
        adapter.bot.send_message.assert_not_awaited()
        if role == "student":
            event = gateway.inbound.await_args.args[0]
            assert (event["actor"], event["chat_id"], event["thread_id"], event["channel"]) == (
                "10", "-1001", "47", "group")
            assert event["text"] == "Домашнее задание"
        else:
            gateway.inbound.assert_not_awaited()
    asyncio.run(run())


def test_forum_join_without_known_topic_and_old_command_are_silent():
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock())
        gateway = SimpleNamespace(rpc=AsyncMock(), inbound=AsyncMock())
        chat = {"id": -1001, "type": "supergroup", "is_forum": True}
        message = {"from": {"id": 50}, "chat": chat, "message_thread_id": 7, "message_id": 8}
        updates = [
            {"my_chat_member": {"chat": chat, "new_chat_member": {"status": "administrator"}}},
            {"chat_member": {"chat": chat, "new_chat_member": {"status": "member"}}},
            {"message": {**message, "new_chat_members": [{"id": 10}]}},
            {"message": {**message, "text": "/bind_group", "is_topic_message": True}},
            {"message": {**message, "text": "/bind_student"}},
            {"message": {**message, "text": " \t ", "is_topic_message": True}},
            {"message": {**message, "text": "anonymous", "sender_chat": chat}},
            {"message": {**message, "text": "no topic", "message_thread_id": None}},
        ]
        for index, update in enumerate(updates):
            await adapter.handle(str(index), update, gateway, None)
        gateway.rpc.assert_not_awaited()
        gateway.inbound.assert_not_awaited()
        adapter.bot.send_message.assert_not_awaited()
    asyncio.run(run())


@pytest.mark.parametrize("bot_status", ["administrator", "member"])
@pytest.mark.parametrize("thread,is_topic,inviter,added,expected", [
    (47, True, 50, 99, True),
    (None, False, 50, 99, False),
    (1, False, 50, 99, False),
    (47, True, 10, 99, False),
    (47, True, 50, 98, False),
])
def test_only_admin_invitation_of_this_bot_in_specific_topic_binds(thread, is_topic, inviter, added, expected, bot_status, tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        async def member(chat, actor):
            return SimpleNamespace(status={99: bot_status, 50: "administrator", 10: "member", 11: "left"}[actor])
        adapter.bot = SimpleNamespace(
            me=AsyncMock(return_value=SimpleNamespace(id=99, can_read_all_group_messages=True)),
            get_chat_member=AsyncMock(side_effect=member),
            get_chat_administrators=AsyncMock(return_value=[SimpleNamespace(user=SimpleNamespace(id=50))]),
            send_message=AsyncMock(),
        )
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"actors": ["10", "11"], "next": None}, {"bound": True},
        ]), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "forum.db", "bot")
        try:
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            await adapter.handle("join", {"my_chat_member": {"chat": chat,
                "new_chat_member": {"status": bot_status}}}, gateway, spool)
            for name in ("Бот", "English"):
                await adapter.handle(name, {"message": {"from": {"id": 50}, "chat": chat,
                    "message_id": 7, "message_thread_id": 7, "forum_topic_created": {"name": name}}},
                    gateway, spool)
            gateway.rpc.assert_not_awaited()
            await adapter.handle("invite", {"message": {"from": {"id": inviter}, "chat": chat,
                "message_id": 8, "message_thread_id": thread, "is_topic_message": is_topic,
                "new_chat_members": [{"id": added, "is_bot": True}]}}, gateway, spool)
            if expected:
                gateway.rpc.assert_any_await("endpoint.bind", actor="10", chat_id="-1001",
                                             thread_id="47")
            else:
                gateway.rpc.assert_not_awaited()
            assert spool.forum_topic("-1001") is None
            adapter.bot.send_message.assert_not_awaited()
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()
    asyncio.run(run())


@pytest.mark.parametrize("event_type", ["chat_member", "new_chat_members"])
def test_pending_invited_topic_binds_when_student_joins(tmp_path, event_type):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(me=AsyncMock(), get_chat_member=AsyncMock(),
                                      send_message=AsyncMock())
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            RpcError(403, "account unavailable"), {"bound": True},
        ]), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "forum.db", "bot")
        try:
            spool.remember_forum_topic("-1001", "7")
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            def joined(actor):
                user = {"id": actor, "is_bot": False}
                if event_type == "chat_member":
                    return {"chat_member": {"chat": chat,
                        "old_chat_member": {"status": "left", "user": user},
                        "new_chat_member": {"status": "member", "user": user}}}
                return {"message": {"chat": chat, "from": {"id": actor},
                                    "message_id": actor, "new_chat_members": [user]}}
            await adapter.handle("other", joined(11), gateway, spool)
            assert spool.forum_topic("-1001") == "7"
            spool.close()
            spool = EventSpool(tmp_path / "forum.db", "bot")
            await adapter.handle("student", joined(10), gateway, spool)
            gateway.rpc.assert_any_await("endpoint.bind", actor="10", chat_id="-1001",
                                         thread_id="7")
            assert gateway.rpc.await_count == 2
            gateway.rpc.assert_any_await("endpoint.bind", actor="11", chat_id="-1001",
                                         thread_id="7")
            assert spool.forum_topic("-1001") is None
            adapter.bot.get_chat_member.assert_not_awaited()
            adapter.bot.me.assert_not_awaited()
            adapter.bot.send_message.assert_not_awaited()
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()
    asyncio.run(run())


def test_regular_bot_unavailable_membership_does_not_block_student_message(tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        denied = TelegramForbiddenError(method=GetChatMember(chat_id=-1001, user_id=10),
                                        message="Forbidden")
        adapter.bot = SimpleNamespace(
            me=AsyncMock(return_value=SimpleNamespace(id=99, can_read_all_group_messages=True)),
            get_chat_member=AsyncMock(side_effect=[SimpleNamespace(status="member"), denied]),
            get_chat_administrators=AsyncMock(return_value=[SimpleNamespace(user=SimpleNamespace(id=50))]),
            send_message=AsyncMock(),
        )
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"actors": ["10"], "next": None},
            {"account": {"role": "student"}, "conversations": [{"id": 1}]},
        ]), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "forum.db", "bot")
        try:
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            await adapter.handle("invite", {"message": {"from": {"id": 50}, "chat": chat,
                "message_id": 8, "message_thread_id": 47, "is_topic_message": True,
                "new_chat_members": [{"id": 99, "is_bot": True}]}}, gateway, spool)
            assert spool.forum_topic("-1001") == "47"
            await adapter.handle("student", {"message": {"from": {"id": 10}, "chat": chat,
                "message_id": 9, "message_thread_id": 47, "is_topic_message": True,
                "text": "Homework"}}, gateway, spool)
            assert gateway.rpc.await_count == 2
            assert gateway.inbound.await_args.args[0]["thread_id"] == "47"
            assert gateway.inbound.await_args.args[0]["actor"] == "10"
            adapter.bot.send_message.assert_not_awaited()
        finally:
            spool.close()
    asyncio.run(run())


@pytest.mark.parametrize("context,expected", [
    ({"message_thread_id": 47}, None),
    ({"message_thread_id": 1, "is_topic_message": True}, None),
    ({"is_topic_message": True, "message_thread_id": 47}, "47"),
    ({"is_topic_message": True, "reply_to_message": {
        "chat": {"id": -1001}, "is_topic_message": True, "message_thread_id": 47,
    }}, "47"),
    ({"is_topic_message": True, "reply_to_message": {
        "chat": {"id": -1002}, "is_topic_message": True, "message_thread_id": 47,
    }}, None),
    ({"is_topic_message": True}, None),
    ({"pinned_message": {"message_thread_id": 47}}, None),
])
def test_first_forum_text_needs_no_pin_and_never_guesses_topic(context, expected):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock(), get_chat_member=AsyncMock())
        gateway = SimpleNamespace(rpc=AsyncMock(return_value={
            "account": {"role": "student"}, "conversations": [{"id": 1}],
        }), inbound=AsyncMock())
        chat = {"id": -1001, "type": "supergroup"}
        if not context.get("is_topic_message"):
            chat["is_forum"] = True
        message = {"from": {"id": 10}, "chat": chat, "message_id": 48,
                   "text": "1", **context}
        await adapter.handle("first", {"message": message}, gateway, None)
        if expected:
            assert gateway.inbound.await_args.args[0]["thread_id"] == expected
            assert gateway.inbound.await_args.args[0]["text"] == "1"
            gateway.rpc.assert_awaited_once_with("account.resolve", actor="10", group=True, chat_id="-1001", thread_id="47")
        else:
            gateway.inbound.assert_not_awaited()
            gateway.rpc.assert_not_awaited()
        adapter.bot.get_chat_member.assert_not_awaited()
        adapter.bot.send_message.assert_not_awaited()
    asyncio.run(run())


@pytest.mark.parametrize("pending", [True, False])
def test_unrelated_forum_topic_ignored_before_attachment_download(pending, tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(get_file=AsyncMock(), send_message=AsyncMock())
        gateway = SimpleNamespace(
            rpc=AsyncMock(return_value={"account": {"role": "student"},
                "conversations": [{"id": 1}], "route_allowed": False}),
            inbound=AsyncMock(), upload=AsyncMock(),
        )
        spool = EventSpool(tmp_path / "forum.db", "bot")
        try:
            if pending:
                spool.remember_forum_topic("-1001", "47")
            message = {"from": {"id": 10},
                       "chat": {"id": -1001, "type": "supergroup", "is_forum": True},
                       "message_id": 50, "message_thread_id": 99, "is_topic_message": True,
                       "document": {"file_id": "file", "file_size": 5}}
            await adapter.handle("other", {"message": message}, gateway, spool)
            if pending:
                gateway.rpc.assert_not_awaited()
            else:
                gateway.rpc.assert_awaited_once_with("account.resolve", actor="10", group=True,
                                                    chat_id="-1001", thread_id="99")
            adapter.bot.get_file.assert_not_awaited()
            adapter.bot.send_message.assert_not_awaited()
            gateway.upload.assert_not_awaited()
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()
    asyncio.run(run())


def test_locked_topic_discards_pending_invitation(tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bind_forum_student = AsyncMock(return_value="topic_locked")
        spool = EventSpool(tmp_path / "forum.db", "bot")
        try:
            spool.remember_forum_topic("-1001", "99")
            await adapter.bind_invited_topic("-1001", "99", None, spool)
            assert spool.forum_topic("-1001") is None
        finally:
            spool.close()
    asyncio.run(run())


@pytest.mark.parametrize("second_role", ["student", "teacher", None])
def test_join_batch_never_guesses_between_students(tmp_path, second_role):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"account": {"role": "student"}}, {"account": {"role": second_role} if second_role else None},
            {"bound": True},
        ]))
        spool = EventSpool(tmp_path / "forum.db", "bot")
        try:
            spool.remember_forum_topic("-1001", "7")
            await adapter.bind_invited_topic("-1001", "7", gateway, spool,
                                          members=[{"id": 10}, {"id": 11}])
            if second_role == "student":
                assert spool.forum_topic("-1001") == "7"
                assert gateway.rpc.await_count == 2
            else:
                assert spool.forum_topic("-1001") is None
                gateway.rpc.assert_any_await("endpoint.bind", actor="10", chat_id="-1001", thread_id="7")
        finally:
            spool.close()
    asyncio.run(run())


def test_long_caption_and_unicode_text_preserve_every_part(tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(
            send_photo=AsyncMock(return_value=SimpleNamespace(message_id=11)),
            send_message=AsyncMock(side_effect=[SimpleNamespace(message_id=12), SimpleNamespace(message_id=13)]),
            send_video=AsyncMock(), send_voice=AsyncMock(), send_audio=AsyncMock(),
            send_animation=AsyncMock(), send_document=AsyncMock())
        spool = EventSpool(tmp_path / "parts.db", "telegram")
        try:
            gateway = SimpleNamespace(spool=spool, media_url=lambda job_id: "http://backend/media/" + job_id,
                                      headers={})
            spool.begin_delivery("job")
            original = "A" * 1000 + "😀" * 2300
            ids = await adapter.send({"id": "job", "chat_id": "-1001", "thread_id": "7",
                "kind": "photo", "text": original, "media": {"file_name": "one.jpg"}}, gateway)
            caption = adapter.bot.send_photo.await_args.kwargs["caption"]
            texts = [call.kwargs["text"] for call in adapter.bot.send_message.await_args_list]
            assert caption + "".join(texts) == original
            assert len(caption.encode("utf-16-le")) // 2 <= 1024
            assert all(len(part.encode("utf-16-le")) // 2 <= 4096 for part in texts)
            assert all(call.kwargs["message_thread_id"] == 7 for call in adapter.bot.send_message.await_args_list)
            assert ids == ["11", "12", "13"]
            assert spool.delivery("job")["external_message_ids"] == ids
        finally:
            spool.close()
    asyncio.run(run())


def test_membership_rate_limit_resumes_at_same_student(monkeypatch):
    from aiogram.exceptions import TelegramRetryAfter

    async def run():
        adapter = object.__new__(TelegramAdapter)
        limited = TelegramRetryAfter(method=GetChatMember(chat_id=-1001, user_id=11),
                                     message="rate limit", retry_after=2)
        adapter.bot = SimpleNamespace(
            me=AsyncMock(return_value=SimpleNamespace(id=99)),
            get_chat_member=AsyncMock(side_effect=[
                SimpleNamespace(status="administrator"), SimpleNamespace(status="left"),
                limited, SimpleNamespace(status="member"),
            ]))
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"actors": ["10", "11"], "next": None}, {"bound": True},
        ]))
        sleep = AsyncMock()
        monkeypatch.setattr("connectors.telegram.adapter.asyncio.sleep", sleep)
        assert await adapter.bind_forum_student("-1001", "7", gateway) == "bound"
        assert [call.args[1] for call in adapter.bot.get_chat_member.await_args_list] == [99, 10, 11, 11]
        sleep.assert_awaited_once_with(2)
        assert gateway.rpc.await_count == 2
    asyncio.run(run())


def test_stale_teacher_callback_never_changes_selection(tmp_path):
    async def run():
        spool = EventSpool(tmp_path / "stale.db", "telegram")
        bot = SimpleNamespace(answer_callback_query=AsyncMock())
        panel = TeacherPanel(bot)
        gateway = SimpleNamespace(rpc=AsyncMock())
        try:
            spool.select_conversation("42", 1)
            spool.save_panel("42", {"message_id": 9, "revision": "new", "actions": ["open:2"]})
            for message_id, data in [(8, "panel:new:open:2"), (9, "panel:old:open:2")]:
                await panel.callback({"id": "cb", "from": {"id": 42}, "data": data,
                                      "message": {"chat": {"type": "private"}, "message_id": message_id}},
                                     gateway, spool)
            gateway.rpc.assert_not_awaited()
            assert spool.selected_conversation("42") == 1
            assert bot.answer_callback_query.await_count == 2
        finally:
            spool.close()
    asyncio.run(run())


def test_teacher_chat_keeps_navigation_after_rapid_history_updates(tmp_path):
    async def run():
        actor = "42"
        students = [{"id": 1, "name": "Student", "unread": 0, "last_message": ""}]
        view = {"account": {"role": "teacher"}, "conversations": students}
        chat = {"id": 1, "name": "Student", "messages": [], "total": 0}
        spool = EventSpool(tmp_path / "teacher-chat.db", "telegram")
        bot = SimpleNamespace(
            send_message=AsyncMock(side_effect=[SimpleNamespace(message_id=123), SimpleNamespace(message_id=124)]),
            edit_message_text=AsyncMock(),
            delete_message=AsyncMock(),
            answer_callback_query=AsyncMock(),
        )

        async def rpc(method, **kwargs):
            if method == "panel.sync" and kwargs.get("conversation_id") == 1:
                return {**view, "chat": chat}
            return view

        panel = TeacherPanel(bot)
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=rpc))
        try:
            spool.select_conversation(actor, 1)
            await panel.refresh(actor, gateway, spool)
            initial_markup = bot.send_message.await_args.kwargs["reply_markup"]
            assert initial_markup.input_field_placeholder == "Кому: Student"
            back = next(
                button for row in initial_markup.keyboard for button in row
                if button.text == "К списку учеников"
            )
            for preview in ("First", "Second"):
                chat["messages"].append({"name": "Вы", "preview": preview})
                chat["total"] += 1
                await panel.refresh(actor, gateway, spool, background=True)
                edit = bot.edit_message_text.await_args.kwargs
                assert edit["message_id"] == 123
                assert preview in edit["text"]
                assert "reply_markup" not in edit
                assert edit["parse_mode"] == "HTML"
                assert spool.panel(actor)["message_id"] == 123
                assert spool.selected_conversation(actor) == 1

            assert bot.edit_message_text.await_count == 2
            assert bot.send_message.await_count == 1
            bot.delete_message.assert_not_awaited()

            assert await panel.action(actor, 125, back.text, view, gateway, spool)
            assert spool.selected_conversation(actor) is None
            assert spool.panel(actor)["message_id"] == 124
            assert "Ваша группа" in bot.send_message.await_args.args[1]
            assert bot.send_message.await_args.kwargs["reply_markup"].input_field_placeholder == "Сперва выберите ученика"
        finally:
            spool.close()

    asyncio.run(run())


def test_existing_inline_panel_migrates_to_persistent_keyboard(tmp_path):
    async def run():
        actor = "42"
        view = {"account": {"role": "teacher"}, "conversations": []}
        spool = EventSpool(tmp_path / "migration.db", "telegram")
        bot = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(message_id=8)),
                              delete_message=AsyncMock(), edit_message_text=AsyncMock(),
                              answer_callback_query=AsyncMock())
        gateway = SimpleNamespace(rpc=AsyncMock(return_value=view))
        panel = TeacherPanel(bot)
        try:
            spool.save_panel(actor, {"message_id": 7, "role": "teacher", "inline": True,
                                     "revision": "old", "actions": ["back"]})
            await panel.refresh(actor, gateway, spool, background=True)
            assert spool.panel(actor)["message_id"] == 8
            assert spool.panel(actor)["keyboard_mode"] == "reply"
            bot.delete_message.assert_awaited_once_with(42, 7)
            assert isinstance(bot.send_message.await_args.kwargs["reply_markup"], ReplyKeyboardMarkup)
            await panel.callback({"id": "old", "from": {"id": 42}, "data": "panel:old:back",
                                  "message": {"chat": {"type": "private"}, "message_id": 7}},
                                 gateway, spool)
            assert bot.answer_callback_query.await_args.kwargs.get("text")
        finally:
            spool.close()
    asyncio.run(run())


@pytest.mark.parametrize("title", ["Д/З", "дз", "ДЗ", "  д/з  ", "English", "🤖 Бот"])
@pytest.mark.parametrize("is_admin", [True, False])
def test_homework_topic_created_for_existing_student_without_message(tmp_path, title, is_admin):
    async def run():
        adapter = object.__new__(TelegramAdapter)

        async def member(chat, actor):
            assert chat == -1001
            return SimpleNamespace(status={99: "administrator", 10: "member", 11: "left"}[actor])

        adapter.bot = SimpleNamespace(
            me=AsyncMock(return_value=SimpleNamespace(id=99, can_read_all_group_messages=True)),
            get_chat_member=AsyncMock(side_effect=member),
            get_chat_administrators=AsyncMock(return_value=[
                SimpleNamespace(user=SimpleNamespace(id=50 if is_admin else 51))
            ]),
            send_message=AsyncMock(),
        )
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"actors": ["10", "11"], "next": None}, {"bound": True},
        ]), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "homework.db", "telegram")
        try:
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            await adapter.handle("created", {"message": {
                "from": {"id": 50}, "chat": chat, "message_id": 47,
                "message_thread_id": 47, "is_topic_message": True,
                "forum_topic_created": {"name": title},
            }}, gateway, spool)
            if is_admin and title.strip().casefold() in {"д/з", "дз"}:
                gateway.rpc.assert_any_await("endpoint.bind", actor="10", chat_id="-1001",
                                             thread_id="47")
                assert gateway.rpc.await_count == 2
                assert adapter.bot.get_chat_member.await_count == 3
            else:
                gateway.rpc.assert_not_awaited()
                adapter.bot.get_chat_member.assert_not_awaited()
            assert spool.forum_topic("-1001") is None
            gateway.inbound.assert_not_awaited()
            adapter.bot.send_message.assert_not_awaited()
        finally:
            spool.close()

    asyncio.run(run())


@pytest.mark.parametrize("thread,topic,is_admin,expected", [
    (47, True, True, True), (47, True, False, False),
    (1, True, True, False), (None, False, True, False),
])
def test_bind_student_command_for_existing_topic_without_student_message(tmp_path, thread, topic, is_admin, expected):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(
            me=AsyncMock(return_value=SimpleNamespace(id=99, can_read_all_group_messages=True)),
            get_chat_member=AsyncMock(side_effect=[
                SimpleNamespace(status="administrator"), SimpleNamespace(status="member"),
            ]),
            get_chat_administrators=AsyncMock(return_value=[
                SimpleNamespace(user=SimpleNamespace(id=50 if is_admin else 51))
            ]),
            send_message=AsyncMock(),
        )
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"actors": ["10"], "next": None}, {"bound": True},
        ]), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "manual.db", "telegram")
        try:
            await adapter.handle("manual", {"message": {
                "from": {"id": 50}, "chat": {"id": -1001, "type": "supergroup", "is_forum": True},
                "message_id": 48, "message_thread_id": thread, "is_topic_message": topic,
                "text": "/bind_student",
            }}, gateway, spool)
            if expected:
                gateway.rpc.assert_any_await("endpoint.bind", actor="10", chat_id="-1001", thread_id="47")
                assert adapter.bot.send_message.await_args.kwargs["message_thread_id"] == 47
                assert "Тема привязана" in adapter.bot.send_message.await_args.kwargs["text"]
            else:
                gateway.rpc.assert_not_awaited()
                adapter.bot.send_message.assert_not_awaited()
            gateway.inbound.assert_not_awaited()
            assert spool.forum_topic("-1001") is None
        finally:
            spool.close()

    asyncio.run(run())


@pytest.mark.parametrize("result,expected_pending", [
    ("no_student", "47"), ("membership_unavailable", "47"), ("topic_locked", None),
])
def test_homework_binding_failure_preserves_pending_or_locked_route(tmp_path, result, expected_pending):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.forum_admin = AsyncMock(return_value=True)
        adapter.bind_forum_student = AsyncMock(return_value=result)
        adapter.bot = SimpleNamespace(send_message=AsyncMock())
        spool = EventSpool(tmp_path / "pending.db", "telegram")
        try:
            await adapter.bind_homework_topic("-1001", "47", "50", None, spool, manual=True)
            assert spool.forum_topic("-1001") == expected_pending
            text = adapter.bot.send_message.await_args.kwargs["text"]
            assert "Тема привязана к ученику" not in text
        finally:
            spool.close()

    asyncio.run(run())

@pytest.mark.parametrize("event", ["created", "renamed", "anonymous"])
def test_homework_topic_survives_late_student_and_restart(tmp_path, event):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.forum_admin = AsyncMock(return_value=True)
        adapter.bind_forum_student = AsyncMock(side_effect=["no_student", "bound"])
        adapter.bot = SimpleNamespace(send_message=AsyncMock())
        gateway = SimpleNamespace(inbound=AsyncMock())
        path = tmp_path / "late.db"
        spool = EventSpool(path, "telegram")
        try:
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            message = {"chat": chat, "from": {"id": 50}, "message_id": 47,
                       "message_thread_id": 47, "is_topic_message": True}
            if event == "renamed":
                message["forum_topic_edited"] = {"name": "Д/З"}
            else:
                message["forum_topic_created"] = {"name": "дз"}
            if event == "anonymous":
                message["from"]["is_bot"] = True
                message["sender_chat"] = chat
            await adapter.handle("topic", {"message": message}, gateway, spool)
            assert spool.forum_topic("-1001") == "47"
            spool.close()
            spool = EventSpool(path, "telegram")
            assert spool.pending_forum_chats() == ["-1001"]
            assert spool.enqueue_forum_retry("-1001")
            assert spool.enqueue_forum_retry("-1001")
            [(ident, update)] = spool.batch()
            assert adapter.inbound_route(update) == ("group:-1001", False)
            await adapter.handle(ident, update, gateway, spool)
            spool.ack(ident)
            assert spool.forum_topic("-1001") is None
            assert adapter.bind_forum_student.await_count == 2
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()

    asyncio.run(run())


def test_pending_homework_topic_pauses_while_bot_absent_and_retries_on_return(tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bind_forum_student = AsyncMock(return_value="bound")
        spool = EventSpool(tmp_path / "return.db", "telegram")
        try:
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            spool.remember_forum_topic("-1001", "47")
            await adapter.handle("leave", {"my_chat_member": {"chat": chat,
                "new_chat_member": {"status": "left"}}}, None, spool)
            assert spool.forum_topic("-1001") == "47"
            assert spool.pending_forum_chats() == []
            await adapter.handle("retry", {"forum_retry": {"chat": chat}}, None, spool)
            adapter.bind_forum_student.assert_not_awaited()
            await adapter.handle("rejoin", {"my_chat_member": {"chat": chat,
                "new_chat_member": {"status": "administrator"}}}, None, spool)
            adapter.bind_forum_student.assert_awaited_once_with("-1001", "47", None)
            assert spool.forum_topic("-1001") is None
        finally:
            spool.close()

    asyncio.run(run())


def test_reply_to_homework_creation_identifies_old_topic(tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bind_forum_student = AsyncMock(return_value="bound")
        adapter._forward_message = AsyncMock()
        gateway = SimpleNamespace()
        spool = EventSpool(tmp_path / "old.db", "telegram")
        try:
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            message = {"chat": chat, "from": {"id": 50}, "message_id": 48,
                       "message_thread_id": 47, "is_topic_message": True, "text": "test",
                       "reply_to_message": {"chat": chat, "message_id": 47,
                                            "forum_topic_created": {"name": "Д/З"}}}
            await adapter.handle("reply", {"message": message}, gateway, spool)
            adapter.bind_forum_student.assert_awaited_once_with("-1001", "47", gateway)
            assert spool.forum_topic("-1001") is None
        finally:
            spool.close()

    asyncio.run(run())

@pytest.mark.parametrize("order", [
    ("bot", "topic", "student"), ("bot", "student", "topic"),
    ("student", "bot", "topic"), ("student", "topic", "bot"),
    ("topic", "student", "bot"), ("topic", "bot", "student"),
])
def test_homework_binding_order_permutations(tmp_path, order):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.forum_admin = AsyncMock(return_value=True)
        adapter.bot = SimpleNamespace(send_message=AsyncMock())
        present = set()

        async def discover(chat, thread, gateway):
            assert (chat, thread) == ("-1001", "47")
            return "bound" if {"student", "bot"} <= present else "no_student"

        adapter.bind_forum_student = AsyncMock(side_effect=discover)
        gateway = SimpleNamespace(rpc=AsyncMock(return_value={"bound": True}), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "order.db", "telegram")
        try:
            chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            async def topic_event(key):
                await adapter.handle(key, {"message": {
                    "chat": chat, "from": {"id": 50}, "message_id": 47,
                    "message_thread_id": 47, "is_topic_message": True,
                    key: {"name": "Д/З"},
                }}, gateway, spool)
            for part in order:
                present.add(part)
                if part == "topic" and "bot" in present:
                    await topic_event("forum_topic_created")
                elif part == "bot":
                    await adapter.handle("bot", {"my_chat_member": {"chat": chat,
                        "new_chat_member": {"status": "administrator"}}}, gateway, spool)
                    # Telegram does not replay a topic's creation before bot membership.
                    # A rename supplies the missing name and thread without student text.
                    if "topic" in present:
                        await topic_event("forum_topic_edited")
                elif part == "student" and "bot" in present:
                    await adapter.handle("student", {"chat_member": {"chat": chat,
                        "old_chat_member": {"status": "left"},
                        "new_chat_member": {"status": "member", "user": {"id": 10}}}},
                        gateway, spool)
            assert spool.forum_topic("-1001") is None
            assert adapter.bind_forum_student.await_count >= 1
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()

    asyncio.run(run())

def test_background_history_recreates_deleted_panel_with_same_recipient(tmp_path):
    from aiogram.exceptions import TelegramBadRequest
    from aiogram.methods import EditMessageText

    async def run():
        spool = EventSpool(tmp_path / "deleted-panel.db", "bot")
        bot = SimpleNamespace(
            send_message=AsyncMock(side_effect=[SimpleNamespace(message_id=7), SimpleNamespace(message_id=8)]),
            edit_message_text=AsyncMock(side_effect=TelegramBadRequest(
                method=EditMessageText(chat_id=42, message_id=7, text="123"),
                message="message to edit not found",
            )),
            delete_message=AsyncMock(),
        )
        panel = TeacherPanel(bot)
        chat = {"id": 1, "name": "Student", "total": 0, "messages": []}
        view = {"account": {"role": "teacher"}, "chat": chat,
                "conversations": [{"id": 1, "name": "Student", "unread": 0, "last_message": ""}]}
        gateway = SimpleNamespace(rpc=AsyncMock(return_value=view))
        try:
            spool.select_conversation("42", 1)
            await panel.refresh("42", gateway, spool)
            chat["messages"] = [{"name": "Вы", "preview": "123"}]
            chat["total"] = 1
            await panel.refresh("42", gateway, spool, background=True)
            assert spool.panel("42")["message_id"] == 8
            assert spool.panel("42")["recipient"] == 1
            assert spool.selected_conversation("42") == 1
            assert "Вы: 123" in bot.send_message.await_args.args[1]
            assert bot.send_message.await_args.kwargs["reply_markup"].input_field_placeholder == "Кому: Student"
        finally:
            spool.close()

    asyncio.run(run())

@pytest.mark.parametrize("role", ["teacher", "student"])
def test_occupied_telegram_id_reports_conflict_without_forwarding(tmp_path, role):
    from connectors.common.panel_text import IDENTITY_ALREADY_LINKED

    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock())
        adapter.teacher_panel = TeacherPanel(adapter.bot)
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"account": {"role": role}, "conversations": []},
            {"account": None, "reason": "identity_already_linked"},
        ]), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "conflict.db", "bot")
        try:
            await adapter.handle("code", {"message": {"from": {"id": 42},
                "chat": {"id": 42, "type": "private"}, "message_id": 9,
                "text": "ABCD2345"}}, gateway, spool)
            adapter.bot.send_message.assert_awaited_once_with(42, IDENTITY_ALREADY_LINKED)
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()

    asyncio.run(run())


@pytest.mark.parametrize(("account", "text"), [
    (None, "abcd2345"),
    ({"role": "student"}, "abcd-2345"),
    ({"role": "student"}, "ABCD2345"),
    ({"role": "student"}, "/start abcd2345"),
])
def test_student_connection_code_is_bound_without_forwarding(tmp_path, account, text):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock())
        adapter.teacher_panel = TeacherPanel(adapter.bot)
        adapter.show_menu = AsyncMock()
        bound = {"account": {"role": "student"}, "conversations": []}
        gateway = SimpleNamespace(rpc=AsyncMock(side_effect=[
            {"account": account, "conversations": []}, bound,
        ]), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "bind.db", "bot")
        try:
            await adapter.handle("code", {"message": {"from": {"id": 42, "username": "student"},
                "chat": {"id": 42, "type": "private"}, "message_id": 9,
                "text": text}}, gateway, spool)
            gateway.rpc.assert_awaited_with(
                "account.bind", actor="42", chat_id="42", code="ABCD2345", username="student",
            )
            adapter.show_menu.assert_awaited_once_with(42, bound, gateway, spool, force=True)
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()

    asyncio.run(run())


@pytest.mark.parametrize("kind,method", [("photo", "send_photo"), ("voice", "send_voice"), ("video", "send_video"),
    ("audio", "send_audio"), ("document", "send_document"), ("animation", "send_animation")])
def test_original_telegram_file_is_delivered_even_if_archive_unavailable(kind, method):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.token = "123:unused"
        adapter.bot = SimpleNamespace(**{name: AsyncMock(return_value=SimpleNamespace(message_id=55))
            for name in ("send_photo", "send_voice", "send_video", "send_audio", "send_document", "send_animation")})
        gateway = Mock()
        job = {"id": "j", "chat_id": "42", "kind": kind, "text": "Student", "media": None,
               "telegram_file": {"bot_id": "123", "kind": kind, "file_id": "source_file"}}
        assert await adapter.send(job, gateway) == 55
        getattr(adapter.bot, method).assert_awaited_once()
        assert getattr(adapter.bot, method).await_args.kwargs[kind] == "source_file"
        assert getattr(adapter.bot, method).await_args.kwargs["caption"] == "Student"
        gateway.media_url.assert_not_called()
    asyncio.run(run())


def test_telegram_hidden_links_and_preview_are_preserved():
    from connectors.telegram.adapter import preserve_link_urls
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(message_id=1)))
        url = "https://wordwall.net/resource/123"
        text = preserve_link_urls({"entities": [{"type": "text_link", "url": url}]}, "Урок")
        assert text == "Урок\n" + url
        assert preserve_link_urls({"link_preview_options": {"url": url}}, text) == text
        await adapter.send({"chat_id": "42", "text": text, "kind": "text"}, None)
        assert adapter.bot.send_message.await_args.kwargs["text"] == text
        assert adapter.bot.send_message.await_args.kwargs["link_preview_options"].is_disabled is False
    asyncio.run(run())


def test_telegram_missing_local_archive_does_not_block_delivery():
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.token = "123:unused"
        adapter.max_attachment_bytes = 20 * 1024**2
        adapter.bot = SimpleNamespace(get_file=AsyncMock(return_value=SimpleNamespace(file_path="/missing", file_size=5)))
        async def chunks(path):
            raise ValueError("invalid local media")
            yield b""
        adapter.chunks = chunks
        async def upload(ident, stream):
            async for _ in stream:
                pass
        gateway = SimpleNamespace(upload=AsyncMock(side_effect=upload))
        event = {"id": "e"}
        await adapter._attach_media(event, "photo", {"file_id": "source_file", "file_size": 5}, gateway)
        assert event["media_unavailable"]
        assert event["telegram_file"] == {"bot_id": "123", "file_id": "source_file", "kind": "photo"}
    asyncio.run(run())


@pytest.mark.parametrize("kind", ["video_note", "sticker"])
def test_original_telegram_native_media_and_sender_are_both_recorded(kind):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.token = "123:unused"
        native = AsyncMock(return_value=SimpleNamespace(message_id=55))
        adapter.bot = SimpleNamespace(send_video_note=native, send_sticker=native,
                                      send_message=AsyncMock(return_value=SimpleNamespace(message_id=56)))
        gateway = Mock()
        job = {"id": "j", "chat_id": "42", "kind": kind, "text": "Student", "media": None,
               "telegram_file": {"bot_id": "123", "kind": kind, "file_id": "source_file"}}
        assert await adapter.send(job, gateway) == ["55", "56"]
        native.assert_awaited_once_with(chat_id=42, **{kind: "source_file"})
        assert adapter.bot.send_message.await_args.kwargs["text"] == "Student"
        assert [call.args for call in gateway.spool.record_delivery_part.call_args_list] == [("j", "55"), ("j", "56")]
    asyncio.run(run())


def test_revoked_original_file_reuploads_archived_photo():
    from aiogram.exceptions import TelegramBadRequest
    from aiogram.methods import SendPhoto
    from aiogram.types import URLInputFile
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.token = "123:unused"
        adapter.max_attachment_bytes = 20 * 1024**2
        adapter.bot = SimpleNamespace(send_photo=AsyncMock(side_effect=[
            TelegramBadRequest(method=SendPhoto(chat_id=42, photo="old"), message="wrong file identifier"),
            SimpleNamespace(message_id=55),
        ]), send_video=AsyncMock(), send_voice=AsyncMock(), send_audio=AsyncMock(),
            send_animation=AsyncMock(), send_document=AsyncMock())
        gateway = SimpleNamespace(headers={}, media_url=lambda _: "http://core/media")
        job = {"id": "j", "chat_id": "42", "kind": "photo", "text": "Student",
               "media": {"file_name": "photo.jpg", "mime_type": "image/jpeg", "file_size": 5},
               "telegram_file": {"bot_id": "123", "kind": "photo", "file_id": "source_file"}}
        assert await adapter.send(job, gateway) == 55
        assert adapter.bot.send_photo.await_args_list[0].kwargs["photo"] == "source_file"
        assert isinstance(adapter.bot.send_photo.await_args_list[1].kwargs["photo"], URLInputFile)
    asyncio.run(run())


def test_missing_telegram_media_notice_is_not_successful_delivery():
    from connectors.common.client import DeliveryRejected
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(message_id=7)))
        gateway = Mock()
        with pytest.raises(DeliveryRejected):
            await adapter.send({"id": "j", "chat_id": "42", "kind": "photo", "text": "Student"}, gateway)
        gateway.spool.record_delivery_part.assert_called_once_with("j", "7")
    asyncio.run(run())


@pytest.mark.parametrize("channel", ["private", "group"])
def test_failed_archive_cannot_block_following_student_text(tmp_path, channel):
    import aiohttp

    from connectors.common.ingress import forward

    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.token = "123:unused"
        adapter.max_attachment_bytes = 20 * 1024**2
        adapter.bot = SimpleNamespace(
            get_file=AsyncMock(return_value=SimpleNamespace(file_path="photo.jpg", file_size=5)),
            send_message=AsyncMock(),
        )
        adapter.teacher_panel = TeacherPanel(adapter.bot)
        gateway = SimpleNamespace(
            rpc=AsyncMock(return_value={"account": {"role": "student"}, "conversations": [{"id": 1}]}),
            upload=AsyncMock(side_effect=aiohttp.ClientConnectionError("archive unavailable")),
            inbound=AsyncMock(),
        )
        spool = EventSpool(tmp_path / "student-queue.db", "telegram")
        task = asyncio.create_task(forward(adapter, gateway, spool))
        try:
            chat = {"id": 10, "type": "private"}
            if channel == "group":
                chat = {"id": -1001, "type": "supergroup", "is_forum": True}
            def update(mid, **fields):
                message = {"from": {"id": 10}, "chat": chat, "message_id": mid, **fields}
                if channel == "group":
                    message.update(message_thread_id=47, is_topic_message=True)
                return {"message": message}
            spool.append([
                ("media", update(1, photo=[{"file_id": "original_photo", "file_size": 5}])),
                ("text", update(2, text="saturday")),
                ("link", update(3, text="https://example.org/lesson")),
            ], 4)
            async with asyncio.timeout(3):
                while spool.count():
                    await asyncio.sleep(0.01)
            events = [call.args[0] for call in gateway.inbound.await_args_list]
            assert [event["id"] for event in events] == ["media", "text", "link"]
            assert events[0]["media_unavailable"] is True
            assert events[0]["telegram_file"]["file_id"] == "original_photo"
            assert events[1]["text"] == "saturday"
            assert events[2]["text"] == "https://example.org/lesson"
            assert gateway.upload.await_count == 2
            assert all(call.args[0] == "account.resolve" for call in gateway.rpc.await_args_list)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            spool.close()
    asyncio.run(run())



def test_unlinked_notice_once_then_binding_and_transient_negative_lookup(tmp_path):
    from connectors.common.panel_text import ACCOUNT_NOT_LINKED

    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock(return_value=SimpleNamespace(message_id=7)))
        adapter.teacher_panel = TeacherPanel(adapter.bot)
        unlinked = {"account": None, "conversations": []}
        linked = {"account": {"role": "student"}, "conversations": [{"id": 4, "name": "Teacher"}]}
        gateway = SimpleNamespace(rpc=AsyncMock(), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "spool.db", "bot")
        try:
            def update(text, mid):
                return {"message": {"from": {"id": 42}, "chat": {"id": 42, "type": "private"},
                                    "message_id": mid, "text": text}}

            gateway.rpc.return_value = {**unlinked, "send_notice": True}
            await adapter.handle("start", update("/start", 1), gateway, spool)
            await adapter.handle("hello", update("hello", 2), gateway, spool)
            adapter.bot.send_message.assert_awaited_once_with(42, ACCOUNT_NOT_LINKED)

            gateway.rpc.side_effect = [unlinked, linked]
            await adapter.handle("bind", update("ABCD-2345", 3), gateway, spool)
            assert spool.unlinked_notice_due("42")
            gateway.rpc.side_effect = [unlinked, linked]
            await adapter.handle("text", update("great day", 4), gateway, spool)
            assert gateway.inbound.await_args.args[0]["text"] == "great day"
            assert sum(call.args == (42, ACCOUNT_NOT_LINKED)
                       for call in adapter.bot.send_message.await_args_list) == 1
            assert not any(call.args[0] == "account.bind" for call in gateway.rpc.await_args_list[-2:])
        finally:
            spool.close()

    asyncio.run(run())



def test_plain_messages_do_not_emit_account_status_and_failed_bind_is_rechecked(tmp_path):
    async def run():
        adapter = object.__new__(TelegramAdapter)
        adapter.bot = SimpleNamespace(send_message=AsyncMock())
        adapter.teacher_panel = TeacherPanel(adapter.bot)
        unlinked = {"account": None, "conversations": []}
        linked = {"account": {"role": "student"}, "conversations": [{"id": 4, "name": "Teacher"}]}
        gateway = SimpleNamespace(rpc=AsyncMock(), inbound=AsyncMock())
        spool = EventSpool(tmp_path / "spool.db", "bot")
        try:
            def update(text, mid):
                return {"message": {"from": {"id": 42}, "chat": {"id": 42, "type": "private"},
                                    "message_id": mid, "text": text}}

            gateway.rpc.side_effect = [unlinked, unlinked]
            await adapter.handle("plain", update("123", 1), gateway, spool)
            adapter.bot.send_message.assert_not_awaited()
            gateway.rpc.side_effect = [unlinked, {"account": None, "reason": "invalid"}, {"send_notice": False}]
            await adapter.handle("code", update("ABCD-2345", 2), gateway, spool)
            adapter.bot.send_message.assert_not_awaited()
            gateway.rpc.side_effect = [linked, {**linked, "reason": "already_linked"}]
            await adapter.handle("again", update("ABCD-2345", 3), gateway, spool)
            adapter.bot.send_message.assert_not_awaited()
            gateway.inbound.assert_not_awaited()
        finally:
            spool.close()

    asyncio.run(run())
