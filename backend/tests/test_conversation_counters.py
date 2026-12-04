"""Exact summaries including holes, bulk deletes and rollback."""
from app.models import Conversation, Message
from app.modules.conversations.service import conversation_dicts, conversation_event_summaries
from app.modules.messaging.read_state import mark_conversation_read
from helpers import create_conversation
from sqlalchemy import delete, event, insert, select, update


def test_counters_preserve_sparse_read_receipts_and_rollback(api):
    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        db.execute(insert(Message), [
            {"conversation_id": chat.id, "sender_id": users["student-one"], "sender_role": "student", "text": "old unread"},
            {"conversation_id": chat.id, "sender_id": users["student-one"], "sender_role": "student", "text": "visible"},
            {"conversation_id": chat.id, "sender_id": users["teacher-one"], "sender_role": "teacher", "text": "teacher"},
            {"conversation_id": chat.id, "sender_id": users["teacher-one"], "sender_role": "admin", "text": "admin"},
        ])
        db.commit()
        ids = db.scalars(select(Message.id).order_by(Message.id)).all()
        def counts():
            result = conversation_event_summaries(db, chat)
            return tuple(result[r]["unread_count"] for r in ("teacher","student","admin")), result["teacher"]["message_count"]
        assert counts() == ((3, 2, 3), 4)
        statements = []
        def capture(*args):
            statements.append(args[2])
        event.listen(db.get_bind(), "before_cursor_execute", capture)
        try:
            mark_conversation_read(db, chat, {"role":"teacher"}, 0, [ids[1]])
        finally:
            event.remove(db.get_bind(), "before_cursor_execute", capture)
        assert not any("json_extract" in sql.lower() for sql in statements)
        assert not any("metadata_json" in sql.lower().split("where")[0] for sql in statements if sql.lstrip().lower().startswith("update messages"))
        assert db.scalar(select(Message.metadata_json).where(Message.id == ids[1])) == "{}"
        assert db.scalar(select(Message.teacher_read_at).where(Message.id == ids[1])) is not None
        assert counts() == ((2, 2, 2), 4)
        assert db.scalar(select(Conversation.teacher_last_read_id).where(Conversation.id == chat.id)) == 0
        mark_conversation_read(db, chat, {"role":"teacher"}, 0, [ids[1]])
        assert counts() == ((2, 2, 2), 4)
        db.execute(update(Message).where(Message.id == ids[0]).values(metadata_json='{"delivery":"ok"}'))
        db.commit()
        assert counts() == ((2, 2, 2), 4)
        db.execute(delete(Message).where(Message.id.in_([ids[0], ids[3]])))
        assert counts() == ((0, 1, 1), 2)
        assert conversation_dicts(db,[chat])[0]["last_message"] == "teacher"
        assert db.scalar(select(Conversation.teacher_last_read_id).where(Conversation.id == chat.id)) == ids[2]
        db.rollback()
        assert counts() == ((2, 2, 2), 4)
        assert conversation_dicts(db,[chat])[0]["last_message"] == "admin"
        db.execute(delete(Message).where(Message.conversation_id == chat.id))
        db.commit()
        assert counts() == ((0, 0, 0), 0)
        assert conversation_dicts(db,[chat])[0]["last_message_at"] is None


def test_upgrade_generated_receipts_preserves_metadata_and_counters(tmp_path):
    # Воспроизводим схему ветки test после миграции 20261126_08.
    import json

    from app.infrastructure.storage.conversation_counters import (
        upgrade_conversation_counters,
        upgrade_physical_receipts,
        upgrade_sqlite_read_cursor_indexes,
    )
    from sqlalchemy import create_engine, inspect, text
    engine = create_engine("sqlite:///" + str(tmp_path / "old.db"))
    with engine.begin() as connection:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
        connection.exec_driver_sql("CREATE TABLE conversations (id INTEGER PRIMARY KEY)")
        connection.exec_driver_sql("CREATE TABLE messages (id INTEGER PRIMARY KEY, conversation_id INTEGER, sender_role TEXT, created_at TEXT, metadata_json TEXT)")
        connection.exec_driver_sql("CREATE INDEX ix_messages_conversation_id_id ON messages(conversation_id,id)")
        connection.exec_driver_sql("CREATE INDEX ix_messages_conversation_created_id ON messages(conversation_id,created_at,id)")
        connection.exec_driver_sql("INSERT INTO conversations VALUES (1)")
        connection.execute(text("INSERT INTO messages VALUES (1,1,'student','2026-01-01',:metadata)"),
                           {"metadata":json.dumps({"teacher_read_at":"2026-02-01","media":{"file":"keep"}})})
        connection.execute(text("INSERT INTO messages VALUES (2,1,'student','2026-01-02',:metadata)"),
                           {"metadata":json.dumps({"messenger_deliveries":{"telegram":{"status":"delivered"}}})})
        upgrade_conversation_counters(connection)
        assert any(col.get("computed") for col in inspect(connection).get_columns("messages"))
        upgrade_physical_receipts(connection)
        assert not any(col.get("computed") for col in inspect(connection).get_columns("messages"))
        row=connection.execute(text("SELECT teacher_read_at,metadata_json FROM messages WHERE id=1")).one()
        assert row[0]=="2026-02-01" and json.loads(row[1])=={"media":{"file":"keep"}}
        assert connection.execute(text("SELECT message_count,teacher_unread_count,teacher_last_read_id,last_message_id FROM conversations")).one()==(2,1,1,2)
        upgrade_sqlite_read_cursor_indexes(connection)
        trigger = connection.scalar(text("SELECT sql FROM sqlite_master WHERE name='uknow_message_stats_update'"))
        assert "INDEXED BY ix_messages_teacher_unread" in trigger
        assert "INDEXED BY ix_messages_student_unread" in trigger
        connection.exec_driver_sql("UPDATE messages SET teacher_read_at='2026-03-01' WHERE id=2")
        assert connection.execute(text("SELECT teacher_unread_count,teacher_last_read_id FROM conversations")).one()==(0,2)
        assert json.loads(connection.scalar(text("SELECT metadata_json FROM messages WHERE id=2")))["messenger_deliveries"]["telegram"]["status"]=="delivered"
    engine.dispose()


def test_admin_delivery_hint_does_not_reach_participants(api):
    import json

    from app.event_hub import current_event_id, replay_chat_updates
    from app.modules.conversations.service import publish_conversation_update
    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db,users["teacher-one"],users["student-one"])
        cursor = current_event_id()
        status = {"id":123,"metadata":{"messenger_deliveries":{"telegram":{"status":"delivered","external_chat_id":"internal"}}}}
        publish_conversation_update(db,chat,action="delivery",message_id=123,admin_message_status=status)
        admin = json.loads(replay_chat_updates(db,{"role":"admin"},cursor)[0][1])
        assert admin["message_status"] == status
        assert "summary" not in admin
        assert not replay_chat_updates(db,{"role":"teacher","user_id":chat.teacher_id},cursor)
        assert not replay_chat_updates(db,{"role":"student","user_id":chat.student_id},cursor)


def test_summary_no_history_scan(api):
    import os

    total = 100_000 if os.getenv("UKNOWAPP_FULL_PERFORMANCE") == "1" else 2_000
    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db,users["teacher-one"],users["student-one"])
        for start in range(0, total, 2000):
            db.execute(insert(Message),[{"conversation_id": chat.id,"sender_id": chat.student_id,
                "sender_role": "student","text": str(i),"teacher_read_at": "2026-01-01" if i < total - 1 else None}
                for i in range(start, min(start + 2000, total))])
        db.commit()
        statements=[]
        def capture(*args):
            statements.append(args[2])
        event.listen(db.get_bind(),"before_cursor_execute",capture)
        try:
            for _ in range(5):
                summary=conversation_event_summaries(db,chat)
                assert summary["teacher"]["message_count"] == total
                assert summary["teacher"]["unread_count"]==1
                assert summary["teacher"]["last_message"] == str(total - 1)
            assert not any("group by" in q.lower() or "count(" in q.lower() or "json_extract" in q.lower() or "sum(" in q.lower() for q in statements)
        finally:
            event.remove(db.get_bind(),"before_cursor_execute",capture)


def test_sql_trigger_references_reject_arbitrary_expressions():
    from functools import partial

    import pytest
    from app.infrastructure.storage.conversation_counters import cursor_assignments, latest_id

    for generator in (partial(cursor_assignments, dialect="sqlite"), latest_id):
        for reference in ("NEW.conversation_id", "OLD.conversation_id", "conversations.id"):
            assert reference in generator(reference)
        with pytest.raises(ValueError, match="Unknown SQL conversation reference"):
            generator("untrusted_expression")


def test_admin_observer_receipts_are_independent_and_private(api):
    import json

    from app.event_hub import current_event_id, replay_chat_updates
    from app.modules.messaging.service import panel_message_dict

    _, users, sessions = api
    with sessions() as db:
        chat = create_conversation(db, users["teacher-one"], users["student-one"])
        db.execute(insert(Message), [
            {"conversation_id": chat.id, "sender_id": chat.student_id, "sender_role": "student", "text": "student"},
            {"conversation_id": chat.id, "sender_id": chat.teacher_id, "sender_role": "teacher", "text": "teacher"},
            {"conversation_id": chat.id, "sender_id": chat.teacher_id, "sender_role": "admin", "text": "admin"},
        ])
        db.commit()
        ids = db.scalars(select(Message.id).where(Message.conversation_id == chat.id).order_by(Message.id)).all()
        def summary(role):
            return conversation_dicts(db, [chat], viewer_role=role)[0]
        assert summary("admin")["admin_unread_count"] == 2
        assert summary("admin")["message_count"] == 3
        assert "admin_unread_count" not in summary("teacher")
        assert "admin_unread_count" not in summary("student")
        mark_conversation_read(db, chat, {"role": "teacher"}, 0, [ids[0]])
        assert summary("admin")["admin_unread_count"] == 2
        before = (summary("teacher")["unread_count"], summary("student")["unread_count"])
        cursor = current_event_id()
        mark_conversation_read(db, chat, {"role": "admin"}, 0, [ids[1], ids[2]])
        assert summary("admin")["admin_unread_count"] == 1
        assert (summary("teacher")["unread_count"], summary("student")["unread_count"]) == before
        assert not replay_chat_updates(db, {"role": "teacher", "user_id": chat.teacher_id}, cursor)
        assert not replay_chat_updates(db, {"role": "student", "user_id": chat.student_id}, cursor)
        event_a = replay_chat_updates(db, {"role": "admin"}, cursor)
        event_b = replay_chat_updates(db, {"role": "admin"}, cursor)
        assert event_a == event_b
        assert json.loads(event_a[-1][1])["summary"]["admin_unread_count"] == 1
        row = db.get(Message, ids[1])
        assert panel_message_dict(row, principal={"role": "admin"})["admin_read_at"]
        assert "admin_read_at" not in panel_message_dict(row, principal={"role": "student", "user_id": chat.student_id})
        mark_conversation_read(db, chat, {"role": "admin"}, 0, [ids[1]])
        assert summary("admin")["admin_unread_count"] == 1
        db.execute(delete(Message).where(Message.id == ids[0]))
        db.commit()
        assert summary("admin")["admin_unread_count"] == 0
        assert summary("admin")["message_count"] == 2
