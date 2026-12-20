import json

import pytest
from app.modules.auth.admins import accounts


@pytest.mark.parametrize(
    ("password", "reason"),
    [
        ("short", "16"),
        ("a" * 24, "6 разных"),
        ("example-password-1", "из примера"),
        ("a-long-test-password", "ADMIN_USERNAME/ADMIN_PASSWORD"),
    ],
)
def test_admin_error_identifies_setting_without_credentials(password, reason):
    env = {
        "ADMIN_USERNAME": "private-login",
        "ADMIN_PASSWORD": "another-long-test-password",
        "ADMIN_2": json.dumps(["PRIVATE-LOGIN", "private-name", password]),
    }
    if reason != "ADMIN_USERNAME/ADMIN_PASSWORD":
        env["ADMIN_USERNAME"] = "other"
    with pytest.raises(RuntimeError) as caught:
        accounts(env)
    message = str(caught.value)
    assert "ADMIN_2" in message and reason in message
    assert password not in message and "private" not in message.lower()
