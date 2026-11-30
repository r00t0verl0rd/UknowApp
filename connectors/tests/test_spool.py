from connectors.common.spool import EventSpool


def test_spool_persists_updates_and_offset_before_ack(tmp_path):
    path = tmp_path / "inbox.sqlite3"
    spool = EventSpool(path, "123")
    spool.append([("123:5", {"update_id": 5}), ("123:6", {"update_id": 6})], 7)
    spool.close()
    spool = EventSpool(path, "123")
    assert spool.cursor() == 7
    assert spool.batch(1) == [("123:5", {"update_id": 5})]
    spool.append([("123:5", {"update_id": 5})], 7)
    assert spool.count() == 2
    spool.ack("123:5")
    spool.close()
    spool = EventSpool(path, "123")
    assert spool.batch(1) == [("123:6", {"update_id": 6})]
    assert spool.cursor() == 7
    spool.close()


def test_spool_namespaces_keep_different_bots_separate(tmp_path):
    path = tmp_path / "inbox.sqlite3"
    first = EventSpool(path, "111")
    first.append([("111:5", {"update_id": 5})], 6)
    first.close()
    second = EventSpool(path, "222")
    assert second.batch(1) == []
    assert second.cursor() is None
    second.close()



def test_processed_provider_event_stays_deduplicated_after_restart(tmp_path):
    path = tmp_path / "inbox.sqlite3"
    spool = EventSpool(path, "bot")
    spool.append([("bot:5", {"update_id": 5})], 6)
    spool.ack("bot:5")
    spool.close()
    spool = EventSpool(path, "bot")
    try:
        spool.append([("bot:5", {"update_id": 5}), ("bot:6", {"update_id": 6})], 7)
        assert spool.batch() == [("bot:6", {"update_id": 6})]
        assert spool.cursor() == 7
        assert spool.enqueue_forum_retry("-100")
        spool.ack("bot:forum-retry:-100")
        assert spool.enqueue_forum_retry("-100")
        assert any(ident == "bot:forum-retry:-100" for ident, _ in spool.batch())
    finally:
        spool.close()


def test_unlinked_notice_is_durable_and_resets_after_binding(tmp_path, monkeypatch):
    from connectors.common import spool as module

    path = tmp_path / "inbox.sqlite3"
    spool = EventSpool(path, "bot")
    monkeypatch.setattr(module.time, "time", lambda: 1000)
    assert spool.unlinked_notice_due("42")
    spool.mark_unlinked_notice("42")
    spool.close()
    spool = EventSpool(path, "bot")
    try:
        assert not spool.unlinked_notice_due("42")
        assert not spool.unlinked_notice_due("42", explicit=True)
        assert spool.unlinked_notice_due("43")
        monkeypatch.setattr(module.time, "time", lambda: 1061)
        assert not spool.unlinked_notice_due("42")
        assert spool.unlinked_notice_due("42", explicit=True)
        spool.clear_unlinked_notice("42")
        assert spool.unlinked_notice_due("42")
    finally:
        spool.close()
