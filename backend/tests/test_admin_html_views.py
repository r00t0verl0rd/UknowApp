import pytest

from app.modules.administration.views import table


@pytest.mark.parametrize("path", ["/api/admin/users/view", "/api/admin/push/diagnostics/view"])
def test_admin_html_views(api, path):
    make_client, _, _ = api
    assert make_client().get(path).status_code == 401
    teacher = make_client()
    assert teacher.post("/api/auth/login", json={
        "username": "teacher-one", "password": "teacher-password-1",
    }).status_code == 200
    assert teacher.get(path).status_code == 401
    admin = make_client()
    assert admin.post("/api/auth/login", json={
        "username": "test-admin", "password": "a-long-test-password-123",
    }).status_code == 200
    response = admin.get(path)
    assert response.status_code == 200
    assert response.headers["content-type"] == "text/html; charset=utf-8"
    assert response.headers["cache-control"] == "no-store"
    assert "Student One" in response.text
    assert "<table>" in response.text


def test_table_escapes_user_content():
    assert "&lt;script&gt;" in table(["Имя"], [("<script>",)])
    assert "<script>" not in table(["Имя"], [("<script>",)])
