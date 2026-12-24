"""Isolated admin identities, names and personal chat authorization."""
from app.core.security import hash_web_password
from app.event_hub import _can_receive
from app.models import Admin, PersonalConversation, PersonalMessage, PanelSession


def login(client, username, password):
    response = client.post("/api/auth/login", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    return response.json()


def test_two_admins_have_independent_profiles_and_private_chats(api):
    make_client, users, sessions = api
    with sessions() as db:
        db.add(Admin(config_key="2", name="Алина", username="admin-two", login_key="admin-two",
                     password_hash=hash_web_password("test-password-two-long")))
        db.commit()

    first = make_client()
    second = make_client()
    participant = make_client()
    first_profile = login(first, "test-admin", "a-long-test-password-123")
    second_profile = login(second, "admin-two", "test-password-two-long")
    login(participant, "teacher-one", "teacher-password-1")

    assert first_profile["admin_id"] != second_profile["admin_id"]
    assert first_profile["user_id"] is None and second_profile["user_id"] is None
    assert first.get("/api/panel/me").json()["id"] == first_profile["admin_id"]
    assert second.get("/api/panel/me").json()["full_name"] == "Алина"

    first_chat = first.post("/api/panel/personal-conversations",
                            json={"user_id": users["teacher-one"]})
    second_chat = second.post("/api/panel/personal-conversations",
                             json={"user_id": users["teacher-one"]})
    assert first_chat.status_code == second_chat.status_code == 201
    first_id, second_id = first_chat.json()["id"], second_chat.json()["id"]
    assert first_id != second_id
    assert [row["id"] for row in first.get("/api/panel/personal-conversations").json()] == [first_id]
    assert [row["id"] for row in second.get("/api/panel/personal-conversations").json()] == [second_id]

    sent = second.post(f"/api/panel/personal-conversations/{second_id}/messages",
                       json={"text": "Персональное сообщение"})
    assert sent.status_code == 201, sent.text
    assert sent.json()["sender"] == "Алина"
    assert first.get(f"/api/panel/personal-conversations/{second_id}/messages").status_code == 404
    assert first.post(f"/api/panel/personal-conversations/{second_id}/messages",
                      json={"text": "Forbidden"}).status_code == 404
    assert first.delete(f"/api/panel/personal-conversations/{second_id}").status_code == 404
    assert first.get(f"/api/panel/personal-messages/{sent.json()['id']}").status_code == 404
    assert first.delete(f"/api/panel/personal-messages/{sent.json()['id']}").status_code == 404

    theirs = participant.get("/api/panel/personal-conversations").json()
    assert {row["title"] for row in theirs} == {"Администратор", "Алина"}
    assert {row["id"] for row in theirs} == {first_id, second_id}
    assert _can_receive({"role": "admin", "admin_id": first_profile["admin_id"]},
                        {"admin_id": second_profile["admin_id"],
                         "participant_id": users["teacher-one"]}) is False
    assert _can_receive({"role": "admin", "admin_id": second_profile["admin_id"]},
                        {"admin_id": second_profile["admin_id"],
                         "participant_id": users["teacher-one"]}) is True

    with sessions() as db:
        assert db.query(Admin).count() == 2
        assert db.query(PersonalConversation).count() == 2
        row = db.query(PersonalMessage).one()
        assert row.sender_admin_id == second_profile["admin_id"]
        assert db.query(PanelSession).filter(PanelSession.role == "admin").count() == 2


def test_inactive_admin_loses_access_without_removing_history(api):
    make_client, users, sessions = api
    client = make_client()
    profile = login(client, "test-admin", "a-long-test-password-123")
    created = client.post("/api/panel/personal-conversations",
                          json={"user_id": users["teacher-one"]})
    assert created.status_code == 201
    with sessions() as db:
        db.get(Admin, profile["admin_id"]).is_active = False
        db.commit()
    assert client.get("/api/panel/me").status_code == 401
    assert login_attempt(client, "test-admin", "a-long-test-password-123") == 401
    with sessions() as db:
        assert db.get(PersonalConversation, created.json()["id"]) is not None


def login_attempt(client, username, password):
    return client.post("/api/auth/login",
                       json={"username": username, "password": password}).status_code


def test_numbered_env_config_without_fixed_admin_limit(monkeypatch):
    from app.core.config import admin_specs
    for number in (1, 2, 19, 100):
        monkeypatch.setenv(f"ADMIN_NAME_{number}", f"Admin {number}")
        monkeypatch.setenv(f"ADMIN_USERNAME_{number}", f"admin-{number}")
        monkeypatch.setenv(f"ADMIN_PASSWORD_{number}", f"valid-secret-for-admin-{number}")
    assert [item.key for item in admin_specs()] == ["1", "2", "19", "100"]


def test_legacy_history_requires_confirmed_owner(api, monkeypatch):
    import pytest
    from app.core.config import AdminSpec
    from app.modules.auth import admin_accounts

    _, users, sessions = api
    with sessions() as db:
        db.add(PersonalConversation(participant_id=users["teacher-one"], admin_id=None))
        db.commit()
        engine = db.get_bind()
    monkeypatch.setattr(admin_accounts, "ADMIN_USERNAME", "old-admin")
    monkeypatch.setattr(admin_accounts, "admin_specs", lambda: [
        AdminSpec("1", "New", "new-admin", "test-password-long-enough")])
    monkeypatch.delenv("LEGACY_ADMIN_TRANSFER_USERNAME", raising=False)
    with pytest.raises(ValueError, match="LEGACY_ADMIN_TRANSFER_USERNAME"):
        admin_accounts.sync_admin_accounts(engine)
    with sessions() as db:
        assert db.query(PersonalConversation).one().admin_id is None
    monkeypatch.setenv("LEGACY_ADMIN_TRANSFER_USERNAME", "new-admin")
    admin_accounts.sync_admin_accounts(engine)
    with sessions() as db:
        owner = db.query(Admin).filter_by(config_key="1").one()
        assert db.query(PersonalConversation).one().admin_id == owner.id
