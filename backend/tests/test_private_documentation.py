import pytest


@pytest.mark.parametrize("path", ["/docs", "/redoc", "/openapi.json"])
def test_documentation_requires_admin(api, path):
    make_client, _, _ = api
    assert make_client().get(path).status_code == 401
    for username, password in [
        ("teacher-one", "teacher-password-1"),
        ("student-one", "student-password-1"),
    ]:
        client = make_client()
        assert client.post("/api/auth/login", json={
            "username": username, "password": password,
        }).status_code == 200
        assert client.get(path).status_code == 401

    admin = make_client()
    assert admin.post("/api/auth/login", json={
        "username": "test-admin", "password": "a-long-test-password-123",  # pragma: allowlist secret
    }).status_code == 200
    response = admin.get(path)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    if path == "/openapi.json":
        assert "/api/admin/users" in response.json()["paths"]
        assert "/docs" not in response.json()["paths"]
    else:
        assert "/openapi.json" in response.text
        assert "/logo-main.svg" in response.text
        assert ("swagger-ui" if path == "/docs" else "redoc") in response.text
