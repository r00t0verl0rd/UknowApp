import tempfile
import unittest
from unittest.mock import AsyncMock, Mock

from connectors.common.spool import EventSpool
from connectors.max.adapter import MaxAdapter


class MaxMessaging(unittest.IsolatedAsyncioTestCase):
    async def test_unlinked_account_text_matches_telegram_for_start_and_invalid_code(self):
        from connectors.common.panel_text import ACCOUNT_NOT_LINKED, INVALID_CONNECTION_CODE
        from connectors.telegram.adapter import TelegramAdapter

        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock()
        telegram = object.__new__(TelegramAdapter)
        telegram.bot = Mock(send_message=AsyncMock())
        view = {"account": None, "conversations": []}
        gateway = Mock(rpc=AsyncMock(return_value={**view, "send_notice": True}))
        await telegram.show_menu(42, view, gateway, None, force=True)
        expected = telegram.bot.send_message.await_args.args[1]
        self.assertEqual(expected, ACCOUNT_NOT_LINKED)
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/unlinked.db", "max")
            try:
                await adapter.handle("start", {"update_type": "bot_started",
                    "user": {"user_id": 42}}, gateway, spool)
                for text in ("/start", "/menu", "hello", "ABCD2345"):
                    await adapter.handle(text, {"update_type": "message_created", "message": {
                        "sender": {"user_id": 42}, "recipient": {"chat_type": "dialog"},
                        "body": {"text": text, "mid": text},
                    }}, gateway, spool)
                self.assertEqual(adapter.message.await_count, 2)
                self.assertEqual(adapter.message.await_args_list[0].args, ("42", expected))
                self.assertEqual(adapter.message.await_args_list[1].args, ("42", INVALID_CONNECTION_CODE))
                gateway.inbound.assert_not_called()
                self.assertEqual(sum(call.args[0] == "account.bind"
                                     for call in gateway.rpc.await_args_list), 1)
            finally:
                spool.close()

    async def test_occupied_id_reports_conflict_without_switching_profile(self):
        from connectors.common.panel_text import IDENTITY_ALREADY_LINKED
        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock()
        gateway = Mock(rpc=AsyncMock(side_effect=[
            {"account": {"role": "teacher"}, "conversations": []},
            {"account": None, "reason": "identity_already_linked"},
        ]))
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/conflict.db", "max")
            try:
                await adapter.handle("code", {"update_type": "message_created", "message": {
                    "sender": {"user_id": 42}, "recipient": {"chat_type": "dialog"},
                    "body": {"text": "ABCD2345", "mid": "code"},
                }}, gateway, spool)
                adapter.message.assert_awaited_once_with("42", IDENTITY_ALREADY_LINKED)
                gateway.inbound.assert_not_called()
            finally:
                spool.close()

    async def test_unlinked_attachment_caption_does_not_bind_account(self):
        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock()
        gateway = Mock(rpc=AsyncMock(return_value={"account": None, "conversations": []}))
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/caption.db", "max")
            try:
                await adapter.handle("caption", {"update_type": "message_created", "message": {
                    "sender": {"user_id": 42}, "recipient": {"chat_type": "dialog"},
                    "body": {"text": "ABCD2345", "mid": "caption", "attachments": [{"type": "image"}]},
                }}, gateway, spool)
                self.assertEqual([call.args[0] for call in gateway.rpc.await_args_list],
                                 ["conversation.list", "account.resolve"])
                gateway.inbound.assert_not_called()
            finally:
                spool.close()

    async def test_background_updates_edit_unchanged_navigation(self):
        adapter = MaxAdapter(None, "test")
        adapter.api = AsyncMock(return_value={})
        adapter.message = AsyncMock(return_value="panel-new")
        gateway = Mock(rpc=AsyncMock(return_value={
            "account": {"role": "teacher"},
            "conversations": [{"id": 4, "name": "Ученица", "unread": 1,
                               "last_message": "Новое сообщение"}],
            "chat": None,
        }))
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/max-spool.db", "max")
            try:
                await adapter.refresh_panel("42", gateway, spool)
                gateway.rpc.return_value["conversations"][0]["unread"] = 2
                await adapter.refresh_panel("42", gateway, spool, background=True)
                self.assertEqual(adapter.api.await_args.args[:2], ("PUT", "/messages"))
                self.assertEqual(adapter.api.await_args.kwargs["body"]["format"], "html")
                adapter.message.assert_awaited_once()
                self.assertEqual(spool.panel("42")["mid"], "panel-new")
            finally:
                spool.close()

    async def test_old_teacher_buttons_are_not_forwarded_after_role_change(self):
        adapter = MaxAdapter(None, "test")
        adapter.api = AsyncMock(return_value={})
        adapter.message = AsyncMock(return_value="panel-new")
        gateway = Mock()
        student = {"account": {"role": "student"}, "conversations": [{"id": 4, "name": "Учитель"}]}
        gateway.rpc = AsyncMock(side_effect=lambda operation, **_: student)
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/max-spool.db", "max")
            spool.save_panel("42", {"mid": "panel-old", "role": "teacher", "text": "Ваша группа",
                                    "buttons": ["Старый ученик"]})
            try:
                await adapter.handle("evt", {"update_type": "message_created", "message": {
                    "sender": {"user_id": 42}, "recipient": {"chat_type": "dialog"},
                    "body": {"text": "Старый ученик", "mid": "msg-1"},
                }}, gateway, spool)
                gateway.inbound.assert_not_called()
                self.assertEqual(adapter.api.await_args_list[0].args[:2], ("DELETE", "/messages"))
                adapter.message.assert_awaited_once_with("42", "Ваш преподаватель: Учитель")
                self.assertEqual(spool.panel("42")["mid"], "panel-new")
                self.assertEqual(spool.panel("42")["stale_buttons"], ["Старый ученик"])
            finally:
                spool.close()

    async def test_private_delivery_keeps_every_external_id(self):
        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock(side_effect=["a", "b"])
        gateway = Mock()
        ids = await adapter.send({"id": "j", "recipient": "42", "text": "x" * 4001}, gateway)
        self.assertEqual(ids, ["a", "b"])
        self.assertEqual(adapter.message.await_args_list[0].args[:2], ("42", "x" * 4000))
        self.assertEqual(gateway.spool.record_delivery_part.call_count, 2)



    async def test_explicit_private_and_group_send_addresses(self):
        adapter = MaxAdapter(None, "test")
        adapter.api = AsyncMock(return_value={"message": {"body": {"mid": "sent"}}})
        gateway = Mock()
        base = {"id": "j", "recipient": "123", "text": "test"}
        await adapter.send({**base, "chat_id": "old-dialog-id", "endpoint_type": "private"}, gateway)
        self.assertEqual(adapter.api.await_args.kwargs["params"], {"user_id": "123"})
        await adapter.send({**base, "chat_id": "-456", "endpoint_type": "group"}, gateway)
        self.assertEqual(adapter.api.await_args.kwargs["params"], {"chat_id": "-456"})

    async def test_group_does_not_consume_private_link_code(self):
        adapter = MaxAdapter(None, "test")
        gateway = AsyncMock()
        gateway.rpc.return_value = {"route_allowed": False}
        await adapter.handle("evt", {"update_type": "message_created", "message": {
            "sender": {"user_id": 13}, "recipient": {"chat_type": "chat", "chat_id": -42},
            "body": {"text": "ABCD2345"}}}, gateway, Mock())
        gateway.rpc.assert_not_awaited()
        gateway.inbound.assert_not_awaited()

    async def test_teacher_panel_opens_after_binding_and_uses_student_buttons(self):
        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock(return_value="panel-1")
        adapter.api = AsyncMock(return_value={})
        linked = False
        conversations = [{"id": 17, "name": "Алина", "unread": 1, "last_message": "Привет"}]
        conversations.extend({"id": i, "name": f"Ученик {i}", "unread": 0, "last_message": ""} for i in range(18, 24))
        teacher = {"role": "teacher"}

        async def rpc(operation, **payload):
            nonlocal linked
            if operation == "conversation.list":
                return {"account": teacher if linked else None, "conversations": conversations if linked else []}
            if operation == "account.bind":
                linked = True
                return {"account": teacher, "conversations": conversations}
            if operation == "conversation.open":
                selected = payload["conversation_id"]
                return {"id": selected, "name": "Алина", "messages": [], "total": 0}
            if operation == "panel.sync":
                selected = payload["conversation_id"]
                return {"account": teacher, "conversations": conversations,
                        "chat": {"id": selected, "name": "Алина", "messages": [], "total": 0}
                        if selected else None}
            raise AssertionError(operation)

        gateway = Mock(rpc=AsyncMock(side_effect=rpc))
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/max-spool.db", "max")
            try:
                update = {"update_type": "message_created", "message": {
                    "sender": {"user_id": 42}, "recipient": {"chat_type": "dialog"},
                    "body": {"text": "ABCD2345", "mid": "msg-1"}}}
                await adapter.handle("event-1", update, gateway, spool)

                adapter.message.assert_awaited_once()
                text, keyboard = adapter.message.await_args.args[1:]
                self.assertIn("Алина", text)
                self.assertIn("Сперва выберите ученика", text)
                self.assertEqual(adapter.message.await_args.kwargs["text_format"], "html")
                button = keyboard[0]["payload"]["buttons"][0][0]
                self.assertEqual(button, {"type": "callback", "text": "Алина", "payload": spool.panel("42")["revision"] + ":open:17"})

                update["message"]["body"]["text"] = "ABCD2345"
                await adapter.handle("event-2", update, gateway, spool)
                async def click(action):
                    await adapter.handle(action, {
                        "update_type": "message_callback",
                        "callback": {"callback_id": action, "user": {"user_id": 42},
                                     "payload": spool.panel("42")["revision"] + ":" + action},
                        "message": {"body": {"mid": "panel-1"}},
                    }, gateway, spool)
                    self.assertEqual(adapter.api.await_args.args[:2], ("POST", "/answers"))
                    self.assertIn("message", adapter.api.await_args.kwargs["body"])

                await click("open:17")
                self.assertEqual(spool.selected_conversation("42"), 17)
                self.assertEqual(spool.panel("42")["recipient"], 17)
                body = adapter.api.await_args.kwargs["body"]["message"]
                self.assertIn("Кому: Алина", body["text"])
                self.assertEqual(body["format"], "html")

                gateway.inbound = AsyncMock()
                update["message"]["body"]["text"] = "Здравствуйте!"
                await adapter.handle("send", update, gateway, spool)
                self.assertEqual(gateway.inbound.await_args.args[0]["conversation_id"], 17)

                await click("refresh")
                self.assertEqual(spool.panel("42")["recipient"], 17)
                await click("back")
                self.assertIsNone(spool.selected_conversation("42"))
                await click("next")
                self.assertEqual(spool.panel("42")["page"], 1)
                await click("previous")
                self.assertEqual(spool.panel("42")["page"], 0)

                update["message"]["body"]["text"] = "Menu"
                await adapter.handle("event-5", update, gateway, spool)
                self.assertIsNone(spool.selected_conversation("42"))
                self.assertEqual(
                    sum(call.args[0] == "account.bind" for call in gateway.rpc.await_args_list), 2
                )
            finally:
                spool.close()

    async def test_stale_callback_never_changes_selection(self):
        adapter = MaxAdapter(None, "test")
        adapter.api = AsyncMock(return_value={})
        gateway = Mock(rpc=AsyncMock(), inbound=AsyncMock())
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/spool.db", "max")
            try:
                spool.select_conversation("42", 17)
                spool.save_panel("42", {"mid": "new", "revision": "new-rev", "actions": ["open:18"]})
                for mid, payload in [("old", "new-rev:open:18"), ("new", "old-rev:open:18"),
                                     (None, "new-rev:open:18"), ("new", "new-rev:open:99")]:
                    await adapter.handle_callback({"callback": {"callback_id": "cb", "user": {"user_id": 42},
                        "payload": payload}, "message": {"body": {"mid": mid}} if mid else None}, gateway, spool)
                gateway.rpc.assert_not_awaited()
                self.assertEqual(spool.selected_conversation("42"), 17)
            finally:
                spool.close()


class MaxLinkPreview(unittest.IsolatedAsyncioTestCase):
    async def test_share_inbound_is_text_not_unavailable_media(self):
        adapter = MaxAdapter(None, "test")
        adapter.archive_attachment = AsyncMock()
        gateway = Mock(inbound=AsyncMock())
        url = "https://example.org/lesson?q=1"
        await adapter.forward_parts("evt", "1", "1", "private", 2, {
            "mid": "m", "text": "Урок " + url,
            "attachments": [{"type": "share", "payload": {"url": url, "title": "Урок"}}],
        }, gateway)
        event = gateway.inbound.await_args.args[0]
        self.assertEqual(event["kind"], "text")
        self.assertEqual(event["text"], "Урок " + url)
        self.assertNotIn("media_unavailable", event)
        adapter.archive_attachment.assert_not_awaited()

    async def test_share_without_visible_url_keeps_url_and_actual_media_index(self):
        adapter = MaxAdapter(None, "test")
        adapter.archive_attachment = AsyncMock(return_value={"mime_type": "image/png", "file_name": "photo.png"})
        gateway = Mock(inbound=AsyncMock())
        url = "https://example.org/lesson"
        photo = {"type": "image", "payload": {"token": "p"}}
        body = {"mid": "m", "text": "Урок", "attachments": [
            {"type": "share", "payload": {"url": url}}, photo,
        ]}
        await adapter.forward_parts("evt", "1", "1", "private", 2, body, gateway)
        gateway.inbound.assert_awaited_once()
        self.assertEqual(gateway.inbound.await_args.args[0]["text"], "Урок\n" + url)
        self.assertEqual(gateway.inbound.await_args.args[0]["kind"], "photo")
        adapter.archive_attachment.assert_awaited_once_with(photo, 1, body, "evt.1", gateway)

    async def test_outbound_link_requests_native_preview(self):
        adapter = MaxAdapter(None, "test")
        adapter.api = AsyncMock(return_value={"message": {"body": {"mid": "sent"}}})
        gateway = Mock()
        url = "https://example.org/lesson?q=1"
        text = "Урок (" + url + ")."
        await adapter.send({"id": "j", "recipient": "42", "kind": "text", "text": text}, gateway)
        adapter.api.assert_awaited_once_with("POST", "/messages",
            params={"user_id": "42", "disable_link_preview": "false"},
            body={"text": text, "attachments": [{"type": "share", "payload": {"url": url}}]})
        gateway.spool.record_delivery_part.assert_called_once_with("j", "sent")

    async def test_preview_refusal_does_not_prevent_text_delivery(self):
        from connectors.common.client import DeliveryRejected
        adapter = MaxAdapter(None, "test")
        adapter.api = AsyncMock(side_effect=[DeliveryRejected("preview unavailable"),
                                             {"message": {"body": {"mid": "sent"}}}])
        gateway = Mock()
        text = "https://example.org/"
        await adapter.send({"id": "j", "recipient": "42", "kind": "text", "text": text}, gateway)
        self.assertEqual(adapter.api.await_args.kwargs["body"], {"text": text})
        gateway.spool.record_delivery_part.assert_called_once_with("j", "sent")

    async def test_preview_ambiguous_network_failure_is_not_retried_as_text(self):
        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock(side_effect=TimeoutError())
        gateway = Mock()
        with self.assertRaises(TimeoutError):
            await adapter.send({"id": "j", "recipient": "42", "kind": "text", "text": "https://example.org/"}, gateway)
        adapter.message.assert_awaited_once()
        gateway.spool.record_delivery_part.assert_not_called()


class MaxMediaAudit(unittest.IsolatedAsyncioTestCase):
    async def test_native_reference_survives_archive_failure(self):
        adapter = MaxAdapter(None, "test")
        adapter.archive_attachment = AsyncMock(return_value=None)
        adapter.message = AsyncMock(return_value="sent")
        gateway = Mock(inbound=AsyncMock())
        await adapter.forward_parts("event", "42", "42", "private", None, {
            "mid": "m", "text": "Урок", "attachments": [
                {"type": "image", "payload": {"token": "sample-media"}}
            ]
        }, gateway)
        event = gateway.inbound.await_args.args[0]
        self.assertTrue(event["media_unavailable"])
        await adapter.send({"id": "j", "recipient": "55", "kind": "photo",
                            "text": "Урок", "max_file": event["max_file"]}, gateway)
        adapter.message.assert_awaited_once_with("55", "Урок",
            [{"type": "image", "payload": {"token": "sample-media"}}], group=False)
        gateway.spool.record_delivery_part.assert_called_once_with("j", "sent")

    async def test_hidden_link_and_missing_media_notice(self):
        from connectors.common.client import DeliveryRejected
        adapter = MaxAdapter(None, "test")
        gateway = Mock(inbound=AsyncMock())
        url = "https://example.org/lesson"
        await adapter.forward_parts("event", "42", "42", "private", None,
            {"mid": "m", "text": "Урок", "markup": [{"type": "link", "url": url}]}, gateway)
        self.assertEqual(gateway.inbound.await_args.args[0]["text"], "Урок\n" + url)
        adapter.message = AsyncMock(return_value="notice")
        with self.assertRaises(DeliveryRejected):
            await adapter.send({"id": "j", "recipient": "55", "kind": "photo", "text": "Урок"}, gateway)
        gateway.spool.record_delivery_part.assert_called_once_with("j", "notice")



class MaxAccountRegression(unittest.IsolatedAsyncioTestCase):
    async def test_binding_and_transient_negative_lookup_never_warn_linked_student(self):
        from connectors.common.panel_text import ACCOUNT_NOT_LINKED

        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock(return_value="panel")
        adapter.api = AsyncMock(return_value={})
        unlinked = {"account": None, "conversations": []}
        linked = {"account": {"role": "student"}, "conversations": [{"id": 4, "name": "Teacher"}]}
        gateway = Mock(rpc=AsyncMock(), inbound=AsyncMock())
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/spool.db", "max")
            try:
                def update(text, mid):
                    return {"update_type": "message_created", "message": {
                        "sender": {"user_id": 42}, "recipient": {"chat_type": "dialog"},
                        "body": {"text": text, "mid": mid}}}

                gateway.rpc.return_value = {**unlinked, "send_notice": True}
                await adapter.handle("start", update("/start", "1"), gateway, spool)
                await adapter.handle("another", update("hello", "2"), gateway, spool)
                adapter.message.assert_awaited_once_with("42", ACCOUNT_NOT_LINKED)

                gateway.rpc.side_effect = [unlinked, linked, linked]
                await adapter.handle("bind", update("ABCD-2345", "3"), gateway, spool)
                assert spool.unlinked_notice_due("42")
                gateway.rpc.side_effect = [unlinked, linked]
                await adapter.handle("text", update("great day", "4"), gateway, spool)
                assert gateway.inbound.await_args.args[0]["text"] == "great day"
                assert sum(call.args == ("42", ACCOUNT_NOT_LINKED)
                           for call in adapter.message.await_args_list) == 1
                assert not any(call.args[0] == "account.bind" for call in gateway.rpc.await_args_list[-2:])

                gateway.rpc.side_effect = None
                gateway.rpc.return_value = linked
                adapter.message.reset_mock()
                adapter.api.reset_mock()
                await adapter.refresh_panel("42", gateway, spool, background=True)
                adapter.message.assert_not_awaited()
                adapter.api.assert_not_awaited()
            finally:
                spool.close()



    async def test_plain_messages_do_not_emit_account_status_and_failed_bind_is_rechecked(self):
        adapter = MaxAdapter(None, "test")
        adapter.message = AsyncMock()
        unlinked = {"account": None, "conversations": []}
        linked = {"account": {"role": "student"}, "conversations": [{"id": 4, "name": "Teacher"}]}
        gateway = Mock(rpc=AsyncMock(), inbound=AsyncMock())
        with tempfile.TemporaryDirectory() as tmp:
            spool = EventSpool(f"{tmp}/spool.db", "max")
            try:
                def update(text, mid):
                    return {"update_type": "message_created", "message": {
                        "sender": {"user_id": 42}, "recipient": {"chat_type": "dialog"},
                        "body": {"text": text, "mid": mid}}}

                gateway.rpc.side_effect = [unlinked, unlinked]
                await adapter.handle("plain", update("123", "1"), gateway, spool)
                adapter.message.assert_not_awaited()
                gateway.rpc.side_effect = [unlinked, {"account": None, "reason": "invalid"}, {"send_notice": False}]
                await adapter.handle("code", update("ABCD-2345", "2"), gateway, spool)
                adapter.message.assert_not_awaited()
                gateway.rpc.side_effect = [linked, {**linked, "reason": "already_linked"}]
                await adapter.handle("again", update("ABCD-2345", "3"), gateway, spool)
                adapter.message.assert_not_awaited()
                gateway.inbound.assert_not_awaited()
            finally:
                spool.close()
