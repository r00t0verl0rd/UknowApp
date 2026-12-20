import json

import pytest
from app.modules.auth.admins import accounts, sync


@pytest.mark.parametrize("password", ["1", "a" * 24, "example-password-1"])
def test_admin_password_preserved(password):
    assert accounts({"ADMIN_PASSWORD": password})["admin"][2] == password
    assert accounts({"ADMIN_2": json.dumps(["user", "Name", password])})["user"][2] == password


def test_single_character_login(api):
    make, _, sessions = api
    with sessions.begin() as db:
        sync(db, {"ADMIN_USERNAME": "test-admin", "ADMIN_PASSWORD": "x"})
    client = make()
    assert (
        client.post("/api/auth/login", json={"username": "test-admin", "password": "x"}).status_code
        == 200
    )


def test_empty_password_rejected():
    with pytest.raises(RuntimeError, match="ADMIN_PASSWORD"):
        accounts({"ADMIN_PASSWORD": ""})


def test_duplicate_login_error_does_not_expose_credentials():
    env = {
        "ADMIN_USERNAME": "private-login",
        "ADMIN_PASSWORD": "private-password",  # pragma: allowlist secret - synthetic login fixture
        "ADMIN_2": json.dumps(["PRIVATE-LOGIN", "private-name", "private-password"]),
    }
    with pytest.raises(RuntimeError) as caught:
        accounts(env)
    message = str(caught.value)
    assert "ADMIN_2" in message and "ADMIN_USERNAME/ADMIN_PASSWORD" in message
    assert "private" not in message.lower()
