"""Real API registrations and mocked provider fan-out for independent devices."""
import json
import threading
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from app.core import runtime_database
from app.migrations.push_devices import upgrade_push_devices
from app.models import PushJob, PushSubscription
from app.modules.notifications import service as push
from app.modules.notifications import vapid
from app.modules.system import routes
from sqlalchemy import create_engine, inspect, text


def login(client, username="test-admin", password="a-long-test-password-123"):  # pragma: allowlist secret
    assert client.post("/api/auth/login", json={"username": username, "password": password}).status_code == 200


def subscription(index):
    return {"endpoint": f"https://web.push.apple.com/push/device-{index}",
            "keys": {"p256dh": "k" * 30, "auth": "a" * 16}}


def register(client, index):
    assert client.post("/api/push/subscribe", json=subscription(index)).status_code == 200


@pytest.fixture
def provider(api, monkeypatch):
    _, _, sessions = api
    from app.core import database
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(routes, "is_safe_push_endpoint", lambda _: True)
    monkeypatch.setattr(push, "is_safe_push_endpoint", lambda _, **kw: True)
    monkeypatch.setattr(vapid, "VAPID_PRIVATE_KEY", "fake-private-key")
    monkeypatch.setattr(vapid, "VAPID_PUBLIC_KEY", "fake-public-key")


@pytest.mark.parametrize("count", [2, 3, 5, 10])
def test_admin_fanout_all_devices_in_parallel_and_logout(api, provider, monkeypatch, count):
    make_client, _, sessions = api
    clients = [make_client() for _ in range(count)]
    for index, client in enumerate(clients):
        login(client)
        register(client, index)
    # Повторная регистрация не создаёт новое устройство.
    register(clients[0], 0)
    diag = clients[0].get("/api/admin/push/diagnostics").json()
    assert diag["admin_devices"] == diag["admin_eligible"] == count
    assert all(d["session_active"] for d in diag["devices"])
    assert all("endpoint" not in d and "session_hash" not in d and "keys" not in d for d in diag["devices"])
    barrier = threading.Barrier(count, timeout=5)
    sent = []
    def send(**kwargs):
        barrier.wait()
        sent.append((kwargs["subscription_info"]["endpoint"], json.loads(kwargs["data"])["body"]))
        return SimpleNamespace(status_code=201)
    monkeypatch.setattr(push, "webpush", send)
    with sessions() as db:
        push.schedule_push(db, [], "Message", "normal", "/?openConversation=1", include_admin=True, admin_body="admin")
    push.process_queue()
    assert len(sent) == count
    assert {endpoint for endpoint, _ in sent} == {subscription(i)["endpoint"] for i in range(count)}
    assert {body for _, body in sent} == {"admin"}
    diag = clients[0].get("/api/admin/push/diagnostics").json()
    assert all(d["state"] == "accepted" and d["last_success_at"] for d in diag["devices"])
    # Другая сессия администратора не отключает чужое устройство.
    assert clients[1].request("DELETE", "/api/push/subscribe", json={"endpoint": subscription(0)["endpoint"]}).status_code == 200
    assert clients[1].get("/api/admin/push/diagnostics").json()["admin_eligible"] == count
    # Выход отключает устройство, даже если браузер не отменил подписку.
    assert clients[0].post("/api/auth/logout").status_code == 200
    assert clients[0].get("/api/admin/push/diagnostics").status_code == 401
    assert clients[1].get("/api/admin/push/diagnostics").json()["admin_eligible"] == count - 1


def test_one_expired_and_one_failed_device_do_not_block_others(api, provider, monkeypatch):
    make_client, _, sessions = api
    clients = [make_client() for _ in range(5)]
    for index, client in enumerate(clients):
        login(client)
        register(client, index)
    attempted = []
    def send(**kwargs):
        endpoint = kwargs["subscription_info"]["endpoint"]
        attempted.append(endpoint)
        if endpoint.endswith("-0"):
            raise push.WebPushException("expired", response=SimpleNamespace(status_code=410))
        if endpoint.endswith("-1"):
            raise ValueError("bad provider response")
        return SimpleNamespace(status_code=201)
    monkeypatch.setattr(push, "webpush", send)
    with sessions() as db:
        push.schedule_push(db, [], "Message", "body", include_admin=True)
    push.process_queue()
    assert len(attempted) == 5
    diag = clients[2].get("/api/admin/push/diagnostics").json()
    assert [d["state"] for d in diag["devices"]] == ["failed", "accepted", "accepted", "accepted"]
    assert diag["admin_eligible"] == 4
    assert clients[0].post("/api/push/subscribe", json=subscription(0)).status_code == 410
    # Новый вход не должен скрывать отказ старой подписки.
    login(clients[0])
    assert clients[0].post("/api/push/subscribe", json=subscription(0)).status_code == 410
    register(clients[0], 99)
    with runtime_database.RuntimeSessionLocal() as db:
        db.query(PushSubscription).filter_by(endpoint=subscription(99)["endpoint"]).delete()
        db.commit()
    register(clients[0], 99)  # Core lost registration, local subscription is still valid.
    assert clients[0].get("/api/admin/push/diagnostics").json()["admin_eligible"] == 5


def test_old_delivery_result_cannot_expire_new_registration(api, provider):
    make_client, _, _sessions = api
    client = make_client()
    login(client)
    register(client, 1)
    with runtime_database.RuntimeSessionLocal() as db:
        row = db.query(PushSubscription).one()
        target = {"id": row.id, "endpoint": row.endpoint, "revision": row.revision,
                  "keys": {"p256dh": row.p256dh, "auth": row.auth}}
    changed = subscription(1)
    changed["keys"]["auth"] = "b" * 16
    assert client.post("/api/push/subscribe", json=changed).status_code == 200
    with runtime_database.RuntimeSessionLocal() as db:
        push._record_result(db, target, datetime.now(UTC), "expired", 410)
        db.commit()
    with runtime_database.RuntimeSessionLocal() as db:
        assert db.query(PushSubscription).one().delivery_state is None


def test_push_diagnostics_requires_admin(api, provider):
    make_client, _, _ = api
    client = make_client()
    login(client, "teacher-one", "teacher-password-1")
    assert client.get("/api/admin/push/diagnostics").status_code == 401


def test_migration_preserves_legacy_subscriptions(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "old.sqlite"))
    with engine.begin() as c:
        c.execute(text("CREATE TABLE push_subscriptions(id INTEGER PRIMARY KEY, endpoint VARCHAR(2048))"))
        c.execute(text("INSERT INTO push_subscriptions VALUES (1,'legacy')"))
        upgrade_push_devices(c)
        upgrade_push_devices(c)
        assert c.scalar(text("SELECT endpoint FROM push_subscriptions")) == "legacy"
        assert {"session_hash","revision","synced_at","last_attempt_at","last_success_at","delivery_state","last_http_status"} <= {x["name"] for x in inspect(c).get_columns("push_subscriptions")}


def test_queue_retry_receipts_and_restart(api, provider, monkeypatch):
    make_client, _, sessions = api
    client = make_client()
    login(client)
    register(client, 1)
    sent = []
    def send(**kwargs):
        sent.append(json.loads(kwargs["data"]))
        if len(sent) == 1:
            raise push.WebPushException("busy", response=SimpleNamespace(status_code=429, headers={"Retry-After": "120"}))
        return SimpleNamespace(status_code=201)
    monkeypatch.setattr(push, "webpush", send)
    with sessions() as db:
        push.schedule_push(db, [], "Message", "body", "/?openConversation=2", include_admin=True)
    with runtime_database.RuntimeSessionLocal() as db:
        job = db.query(PushJob).one()
        assert job.state == "queued" and job.attempts == 0
        token = job.token
    assert sent == []
    push.process_queue()
    with runtime_database.RuntimeSessionLocal() as db:
        job = db.get(PushJob, token)
        assert job.state == "retry" and job.attempts == 1
        assert job.next_attempt_at >= job.created_at + timedelta(seconds=120)
        job.next_attempt_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    abandoned = push._claim(datetime.now(UTC))
    assert len(abandoned) == 1
    assert push._claim(datetime.now(UTC)) == []
    # Simulate crash after lease acquisition; next process recovers the same job.
    with runtime_database.RuntimeSessionLocal() as db:
        db.get(PushJob, token).lease_until = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    push.process_queue()
    assert len(sent) == 2 and sent[0]["receipt_token"] == sent[1]["receipt_token"] == token
    with runtime_database.RuntimeSessionLocal() as db:
        job = db.get(PushJob, token)
        assert job.state == "accepted" and job.payload is None
    anonymous = make_client()
    assert anonymous.post("/api/push/receipt", json={"token": "0"*64, "status": "displayed"}).status_code == 204
    assert anonymous.post("/api/push/receipt", json={"token": token, "status": "displayed"}).status_code == 204
    assert anonymous.post("/api/push/receipt", json={"token": token, "status": "received"}).status_code == 204
    diag = client.get("/api/admin/push/diagnostics").json()
    assert diag["queue"]["states"]["received"] == 1
    assert diag["queue"]["states"]["accepted_without_receipt"] == 0
    assert diag["devices"][0]["last_receipt_status"] == "displayed"
    assert token not in json.dumps(diag)


def test_queue_does_not_send_after_logout_or_revision_change(api, provider, monkeypatch):
    make_client, _, sessions = api
    client = make_client()
    login(client)
    register(client, 1)
    register(client, 2)
    with sessions() as db:
        push.schedule_push(db, [], "Message", "body", include_admin=True)
    changed = subscription(1)
    changed["keys"]["auth"] = "b" * 16
    assert client.post("/api/push/subscribe", json=changed).status_code == 200
    assert client.post("/api/auth/logout").status_code == 200
    def forbidden(**kwargs):
        pytest.fail("must not deliver to a revoked device")
    monkeypatch.setattr(push, "webpush", forbidden)
    assert push.process_queue() == 2
    with runtime_database.RuntimeSessionLocal() as db:
        assert all(j.state == "cancelled" and j.payload is None for j in db.query(PushJob).all())


def test_retry_limit_and_permanent_provider_failure(api, provider, monkeypatch):
    make_client, _, sessions = api
    client = make_client()
    login(client)
    register(client, 1)
    register(client, 2)
    def send(**kwargs):
        status = 400 if kwargs["subscription_info"]["endpoint"].endswith("-1") else 503
        return SimpleNamespace(status_code=status)
    monkeypatch.setattr(push, "webpush", send)
    with sessions() as db:
        push.schedule_push(db, [], "Message", "body", include_admin=True)
    for _ in range(push.MAX_ATTEMPTS):
        push.process_queue()
        with runtime_database.RuntimeSessionLocal() as db:
            for job in db.query(PushJob).filter_by(state="retry"):
                job.next_attempt_at = datetime.now(UTC)-timedelta(seconds=1)
            db.commit()
    with runtime_database.RuntimeSessionLocal() as db:
        jobs = db.query(PushJob).all()
        assert sorted(job.attempts for job in jobs) == [1, push.MAX_ATTEMPTS]
        assert all(job.state == "failed" and job.payload is None for job in jobs)


def _reset(client, scope, **params):
    data = {"confirm": "yes"}
    if scope == "device":
        with runtime_database.RuntimeSessionLocal() as db:
            row = db.get(PushSubscription, params["subscription_id"])
            if row:
                data["device_revision"] = row.revision
    return client.post("/api/admin/push/reset", params={"scope": scope, **params}, data=data)


def _sync(client, index, **params):
    return client.post("/api/push/subscribe", json={**subscription(index), **params})


def test_account_reset_blocks_auto_recovery_and_preserves_history(api, provider, monkeypatch):
    make_client, users, sessions = api
    admin, teacher, second_device, student = [make_client() for _ in range(4)]
    login(admin)
    login(teacher, "teacher-one", "teacher-password-1")
    login(second_device, "teacher-one", "teacher-password-1")
    login(student, "student-one", "student-password-1")
    uid = users["teacher-one"]
    register(teacher, 1)
    register(second_device, 2)
    register(student, 3)
    register(admin, 4)
    with sessions() as db:
        push.schedule_push(db, [uid, users["student-one"]], "Message", "body", include_admin=True)
    jobs = push._claim(datetime.now(UTC))
    assert len(jobs) == 4
    previous_targets = {job.token: push._target(job) for job in jobs}
    params = {"scope": "account", "role": "teacher", "user_id": uid}
    assert teacher.get("/api/admin/push/reset/confirm", params=params).status_code == 401
    assert _reset(teacher, "account", role="teacher", user_id=uid).status_code == 401
    assert admin.post("/api/admin/push/reset", params=params, data={"confirm": "no"}).status_code == 400
    assert admin.post("/api/admin/push/reset", params=params, data={"confirm": "yes"},
                      headers={"Origin": "https://evil.example"}).status_code == 403
    assert admin.get("/api/admin/push/reset/confirm", params=params).status_code == 200
    assert admin.get("/api/admin/push/diagnostics").json()["eligible"] == 4  # GET is read-only.
    assert _reset(admin, "account", role="teacher", user_id=uid).status_code == 200
    data = admin.get("/api/admin/push/diagnostics").json()
    assert data["eligible"] == 2
    assert data["registered"] == 2
    assert all((d["role"], d["user_id"]) != ("teacher", uid) for d in data["devices"])
    assert admin.get("/api/admin/push/diagnostics/view").status_code == 200
    assert "Нет подписки" in admin.get("/api/admin/push/diagnostics/view?status=").text
    history = admin.get("/api/admin/push/history/view")
    assert history.status_code == 200 and "Teacher One" in history.text and "Отменено" in history.text
    reset_ids = {target["id"] for target in previous_targets.values() if target and (target["role"], target["user_id"]) == ("teacher", uid)}
    def forbidden(**kwargs):
        pytest.fail("must not send a leased job after reset")
    monkeypatch.setattr(push, "webpush", forbidden)
    for job in (j for j in jobs if j.subscription_id in reset_ids):
        assert push._target(job) is None
        target, result = push._send_claimed(job, previous_targets[job.token])
        assert target is None and result[1] == "cancelled"
        push._finish(job, None, (datetime.now(UTC), "accepted", 201, 0))
    with runtime_database.RuntimeSessionLocal() as db:
        cancelled = db.query(PushJob).filter_by(state="cancelled").all()
        assert len(cancelled) == 2
        assert all(j.payload is None and j.lease is None for j in cancelled)
    # Both the previous endpoint and a replacement are blocked, including after logout/login.
    assert _sync(teacher, 1).status_code == 423
    assert _sync(teacher, 99).status_code == 423
    assert teacher.post("/api/auth/logout").status_code == 200
    login(teacher, "teacher-one", "teacher-password-1")
    assert _sync(teacher, 1).status_code == 423
    installation = "a" * 32
    result = _sync(teacher, 1, manual=True, installation_id=installation)
    assert result.status_code == 200
    generation = result.json()["reset_generation"]
    assert generation
    assert _sync(teacher, 98, installation_id=installation, reset_generations=[generation]).status_code == 200
    assert _sync(second_device, 2, installation_id="b"*32, reset_generations=[generation]).status_code == 423
    assert _sync(student, 3).status_code == 200
    assert _reset(admin, "account", role="teacher", user_id=uid).status_code == 200
    assert _sync(teacher, 1, installation_id=installation, reset_generations=[generation]).status_code == 423


def test_global_reset_blocks_new_endpoints_and_cancels_queue(api, provider):
    make_client, users, sessions = api
    admin, student, other = [make_client() for _ in range(3)]
    login(admin)
    login(student, "student-one", "student-password-1")
    login(other, "teacher-one", "teacher-password-1")
    register(admin, 1)
    register(student, 2)
    with sessions() as db:
        push.schedule_push(db, [users["student-one"]], "Message", "body", include_admin=True)
    assert _reset(admin, "all").status_code == 200
    assert admin.get("/api/admin/push/diagnostics").json()["registered"] == 0
    assert push.process_queue() == 0
    legacy = _sync(admin, 1)
    assert legacy.status_code == 423 and "Полностью закройте" in legacy.json()["detail"]
    assert _sync(admin, 1, manual=False, installation_id="a"*32).status_code == 423
    assert _sync(student, 99).status_code == 423
    assert _sync(other, 3).status_code == 423
    result = _sync(student, 2, manual=True, installation_id="a"*32)
    assert result.status_code == 200
    generation = result.json()["reset_generation"]
    assert _sync(student, 2, installation_id="a"*32, reset_generations=[generation]).status_code == 200
    assert admin.get("/api/admin/push/diagnostics").json()["eligible"] == 1
    assert _sync(admin, 1, reset_generations=[generation], installation_id="a"*32).status_code == 423
    admin_generation = _sync(admin, 1, manual=True, installation_id="a"*32).json()["reset_generation"]
    assert admin_generation != generation
    # A browser can remember separate grants for a student and administrator.
    assert _sync(admin, 1, reset_generations=[generation, admin_generation], installation_id="a"*32).status_code == 200
    assert _sync(student, 2, reset_generations=[generation, admin_generation], installation_id="a"*32).status_code == 200


def test_device_reset_follows_installation_even_after_endpoint_rotation(api, provider):
    make_client, _, _ = api
    admin, second = [make_client() for _ in range(2)]
    login(admin)
    login(second)
    first_id, second_id = "a"*32, "b"*32
    assert _sync(admin, 1, installation_id=first_id).status_code == 200
    assert _sync(second, 2, installation_id=second_id).status_code == 200
    diag = admin.get("/api/admin/push/diagnostics").json()
    device = diag["devices"][0]
    assert device["device_reset_supported"]
    assert _reset(admin, "device", subscription_id=device["id"]).status_code == 200
    assert _sync(admin, 1, installation_id=first_id).status_code == 423
    assert _sync(admin, 99, installation_id=first_id).status_code == 423
    assert _sync(second, 2, installation_id=second_id).status_code == 200
    assert admin.get("/api/admin/push/diagnostics").json()["eligible"] == 1
    result = _sync(admin, 1, manual=True, installation_id=first_id)
    assert result.status_code == 200
    assert _sync(admin, 99, reset_generations=[result.json()["reset_generation"]],
                 installation_id=first_id).status_code == 200


def test_cleanup_removes_inactive_rows_and_preserves_delivery_recipient(api, provider):
    from app.models import PanelSession, PushControl
    from app.modules.notifications.reset import prune_inactive_subscriptions
    make_client, users, sessions = api
    admin, teacher, student = [make_client() for _ in range(3)]
    login(admin)
    login(teacher, "teacher-one", "teacher-password-1")
    login(student, "student-one", "student-password-1")
    register(admin, 100)
    assert _sync(teacher, 101, installation_id="a"*32).status_code == 200
    assert _sync(student, 102, installation_id="b"*32).status_code == 200
    with sessions() as db:
        push.schedule_push(db, [users["teacher-one"], users["student-one"]], "Message", "body")
        db.query(PanelSession).filter_by(user_id=users["teacher-one"]).delete()
        db.commit()
    assert prune_inactive_subscriptions() == 1
    with runtime_database.RuntimeSessionLocal() as db:
        assert db.query(PushSubscription).count() == 2
        job = db.query(PushJob).filter_by(recipient_user_id=users["teacher-one"]).one()
        assert job.state == "cancelled" and job.payload is None
        assert db.get(PushControl, f"binding:{job.subscription_id}") is None
    history = admin.get("/api/admin/push/history/view?q=Teacher%20One")
    assert history.status_code == 200 and "Teacher One" in history.text
    # Replacing a browser endpoint eliminates the old subscription, not another browser.
    assert _sync(student, 103, installation_id="b"*32).status_code == 200
    with runtime_database.RuntimeSessionLocal() as db:
        assert db.query(PushSubscription).count() == 2
        assert db.query(PushSubscription).filter_by(endpoint=subscription(102)["endpoint"]).count() == 0
    assert admin.get("/api/admin/push/diagnostics").json()["eligible"] == 2


def test_reset_queue_statistics_keeps_history_and_pending_jobs(api, provider, monkeypatch):
    make_client, _, sessions = api
    admin, teacher = make_client(), make_client()
    login(admin)
    login(teacher, "teacher-one", "teacher-password-1")
    register(admin, 120)
    monkeypatch.setattr(push, "webpush", lambda **kw: SimpleNamespace(status_code=201))
    with sessions() as db:
        push.schedule_push(db, [], "Message", "first", include_admin=True)
    assert push.process_queue() == 1
    with sessions() as db:
        push.schedule_push(db, [], "Message", "pending", include_admin=True)
    url = "/api/admin/push/statistics/reset"
    assert teacher.get(url + "/confirm").status_code == 401
    assert teacher.post(url, data={"confirm":"yes"}).status_code == 401
    assert admin.post(url, data={"confirm":"no"}).status_code == 400
    assert admin.get(url + "/confirm").status_code == 200
    before = admin.get("/api/admin/push/diagnostics").json()["queue"]["states"]
    assert before["accepted_without_receipt"] == 1 and before["queued"] == 1
    assert admin.post(url, data={"confirm":"yes"}).status_code == 200
    diag = admin.get("/api/admin/push/diagnostics").json()
    assert diag["eligible"] == 1
    assert diag["queue"]["statistics_since"]
    assert diag["queue"]["states"]["accepted_without_receipt"] == 0
    assert diag["queue"]["states"]["queued"] == 1
    assert admin.get("/api/admin/push/history/view").status_code == 200
    with runtime_database.RuntimeSessionLocal() as db:
        assert db.query(PushJob).count() == 2
    assert push.process_queue() == 1
    with sessions() as db:
        push.schedule_push(db, [], "Message", "new", include_admin=True)
    assert push.process_queue() == 1
    after = admin.get("/api/admin/push/diagnostics").json()["queue"]["states"]
    assert after["accepted_without_receipt"] == 1  # only new jobs after reset


def test_device_label_visible_without_storing_full_user_agent(api, provider):
    from app.modules.notifications.device_info import describe_device
    make_client, _, _ = api
    admin = make_client()
    login(admin)
    iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"
    android = "Mozilla/5.0 (Linux; Android 13; SM-A536B Build/TP1A) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36"
    reduced = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36"
    assert describe_device(android) == "Android (SM-A536B) · Chrome"
    assert describe_device(reduced) == "Android · Chrome"
    assert describe_device("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Safari/605.1", "ipad") == "iPad · Safari"
    response = admin.post("/api/push/subscribe", json={**subscription(130), "installation_id":"a"*32,
                          "standalone":True}, headers={"User-Agent":iphone})
    assert response.status_code == 200
    info = admin.get("/api/admin/push/diagnostics").json()["devices"][0]
    assert info["device"] == "iPhone · WebKit PWA"
    html = admin.get("/api/admin/push/diagnostics/view")
    assert "iPhone · WebKit PWA" in html.text and "Устройство" in html.text
    assert iphone not in html.text
    confirm = admin.get("/api/admin/push/reset/confirm", params={"scope":"device", "subscription_id":info["id"]})
    assert "iPhone · WebKit PWA" in confirm.text


def test_full_reset_deletes_history_and_queue_but_requires_manual_enable(api, provider, monkeypatch):
    make_client, users, sessions = api
    admin, teacher = make_client(), make_client()
    login(admin)
    login(teacher, "teacher-one", "teacher-password-1")
    assert _reset(admin, "all").status_code == 200
    grant = _sync(admin, 140, manual=True, installation_id="a"*32).json()["reset_generation"]
    assert _sync(teacher, 141, manual=True, installation_id="b"*32).status_code == 200
    with sessions() as db:
        push.schedule_push(db, [users["teacher-one"]], "Message", "old", include_admin=True)
    monkeypatch.setattr(push, "webpush", lambda **kw: SimpleNamespace(status_code=201))
    assert push.process_queue() == 2
    with sessions() as db:
        push.schedule_push(db, [], "Message", "queued", include_admin=True)
    jobs = push._claim(datetime.now(UTC))
    before = admin.get("/api/admin/push/diagnostics").json()
    assert before["eligible"] == 2
    old_id = before["devices"][0]["id"]
    with runtime_database.RuntimeSessionLocal() as db:
        old_revision = db.get(PushSubscription, old_id).revision
    url = "/api/admin/push/full-reset"
    assert teacher.get(url + "/confirm").status_code == 401
    assert teacher.post(url, data={"confirm":"СБРОС"}).status_code == 401
    assert admin.get(url + "/confirm").status_code == 200
    assert admin.post(url, data={"confirm":"yes"}).status_code == 400
    assert admin.post(url, data={"confirm":"СБРОС"}, headers={"Origin":"https://evil.example"}).status_code == 403
    with runtime_database.RuntimeSessionLocal() as db:
        assert db.query(PushJob).count() == 3
    assert admin.post(url, data={"confirm":"СБРОС"}).status_code == 200
    with runtime_database.RuntimeSessionLocal() as db:
        assert db.query(PushJob).count() == db.query(PushSubscription).count() == 0
    assert push._target(jobs[0]) is None
    push.acknowledge(jobs[0].token, "displayed")  # late ACK cannot resurrect history
    after = admin.get("/api/admin/push/diagnostics").json()
    assert after["registered"] == after["eligible"] == 0
    assert after["queue"]["states"]["received"] == 0
    assert after["queue"]["states"]["accepted_without_receipt"] == 0
    assert "Найдено: 0" in admin.get("/api/admin/push/history/view").text
    assert _sync(admin, 140, installation_id="a"*32, reset_generations=[grant]).status_code == 423
    assert _sync(teacher, 141, installation_id="b"*32).status_code == 423
    assert _sync(admin, 140, manual=True, installation_id="a"*32).status_code == 200
    assert admin.get("/api/admin/push/diagnostics").json()["eligible"] == 1
    assert admin.get("/api/admin/push/diagnostics").json()["devices"][0]["id"] == 1
    # A confirmation opened before the reset must not affect a reused ID.
    assert admin.post("/api/admin/push/reset", params={"scope":"device","subscription_id":old_id},
                      data={"confirm":"yes","device_revision":old_revision}).status_code == 409
    assert admin.get("/api/admin/push/diagnostics").json()["eligible"] == 1
