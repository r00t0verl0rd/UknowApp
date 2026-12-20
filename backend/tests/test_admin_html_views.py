import pytest

from app.modules.administration.views import table


@pytest.mark.parametrize("path", ["/api/admin/users/view", "/api/admin/push/diagnostics/view"])
def test_admin_html_views(api, path):
    make_client, _, _ = api
    assert make_client().get(path).status_code == 401
    teacher = make_client()
    assert teacher.post("/api/auth/login", json={
        "username": "teacher-one", "password": "teacher-password-1",  # pragma: allowlist secret
    }).status_code == 200
    assert teacher.get(path).status_code == 401
    admin = make_client()
    assert admin.post("/api/auth/login", json={
        "username": "test-admin", "password": "a-long-test-password-123",  # pragma: allowlist secret
    }).status_code == 200
    response = admin.get(path)
    assert response.status_code == 200
    assert response.headers["content-type"] == "text/html; charset=utf-8"
    assert response.headers["cache-control"] == "no-store"
    if path.endswith("diagnostics/view"):
        assert "<option value='active' selected>" in response.text
        assert "Student One" not in response.text
        assert "Student One" in admin.get(path + "?status=").text
    else:
        assert "Student One" in response.text
    assert "<table>" in response.text


def test_table_escapes_user_content():
    assert "&lt;script&gt;" in table(["Имя"], [("<script>",)])
    assert "<script>" not in table(["Имя"], [("<script>",)])


def test_empty_filter_values_are_empty_html_attributes():
    from app.modules.administration.views import filters, normalize_filters

    html = filters("", "", "active")
    assert "<option value='' selected>Все роли</option>" in html
    assert "<option value=''>Все</option>" in html
    assert "<option value='active' selected>Активные</option>" in html
    assert normalize_filters("", "—", "active") == ("", "", "active")
    assert normalize_filters("", "—", "—") == ("", "", "")


def test_sort_links_preserve_empty_filters():
    from app.modules.administration.views import headings

    html = headings(["ID"], (["id"], {"q": "", "role": "", "status": "active", "sort": "", "direction": "asc"}))
    assert "role=&amp;status=active" in html
    assert "sort=id&amp;direction=asc" in html
