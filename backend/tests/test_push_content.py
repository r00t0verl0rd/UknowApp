import json

from app.core import config
from app.modules.notifications import service as push_service
from app.modules.notifications.content import PUSH_TITLE, push_body


def test_default_push_shows_sender_without_preview(monkeypatch):
    monkeypatch.setattr(config, "PUSH_MESSAGE_PREVIEW_ENABLED", False)
    assert PUSH_TITLE == "Сообщение"
    assert push_body("Падаван", "Привет! Как дела?") == "Отправитель: Падаван"
    assert push_body("Администратор", "Личное сообщение") == "Отправитель: Администратор"
    assert push_body("Падаван", "", kind="voice") == "Отправитель: Падаван"


def test_admin_push_shows_direction_but_not_text(monkeypatch):
    monkeypatch.setattr(config, "PUSH_MESSAGE_PREVIEW_ENABLED", False)
    assert push_body("Учитель Анна", "Домашнее задание готово", recipient_name="Ученик Иван") == (
        "Учитель Анна → Ученик Иван"
    )
    assert push_body("Ученик Иван", "Спасибо", recipient_name="Учитель Анна") == (
        "Ученик Иван → Учитель Анна"
    )
    assert push_body("Анна", "секретный текст", recipient_name="Иван", kind="document") == "Анна → Иван"


def test_optional_previews_can_be_switched_on(monkeypatch):
    monkeypatch.setattr(config, "PUSH_MESSAGE_PREVIEW_ENABLED", True)
    assert push_body("Падаван", "  Привет!  Как дела? ") == "Отправитель: Падаван: Привет! Как дела?"
    assert push_body("Учитель Анна", "Домашнее задание", recipient_name="Иван") == (
        "Учитель Анна → Иван: Домашнее задание"
    )
    assert push_body("Администратор", "", kind="document") == "Отправитель: Администратор: Файл"
    assert push_body("Падаван", "", kind="voice") == "Отправитель: Падаван: Голосовое"
    message = push_body("А" * 120, "Б" * 400, recipient_name="В" * 120)
    assert len(message) <= 155
    assert message.endswith("…")


def test_push_delivery_selects_admin_specific_payload(api, monkeypatch):
    from app.models import PushJob
    from app.core import runtime_database
    from app.modules.notifications import vapid
    from app.modules.system import routes
    make_client, users, sessions = api
    monkeypatch.setattr(routes, "is_safe_push_endpoint", lambda endpoint: True)
    monkeypatch.setattr(vapid, "VAPID_PRIVATE_KEY", "fake-private-key")
    for number, (username, password) in enumerate((
        ("test-admin", "a-long-test-password-123"),  # pragma: allowlist secret
        ("teacher-one", "teacher-password-1"),
    )):
        client = make_client()
        assert client.post("/api/auth/login", json={"username": username, "password": password}).status_code == 200
        assert client.post("/api/push/subscribe", json={"endpoint": f"https://web.push.apple.com/{number}",
            "keys": {"p256dh": "k"*30, "auth": "a"*16}}).status_code == 200
    with sessions() as db:
        push_service.schedule_push(db, [users["teacher-one"]], "Message", "Анна: Привет",
                                   include_admin=True, admin_body="Анна → Иван: Привет")
    with runtime_database.RuntimeSessionLocal() as db:
        assert sorted(json.loads(job.payload)["body"] for job in db.query(PushJob)) == sorted([
            "Анна: Привет", "Анна → Иван: Привет",
        ])
