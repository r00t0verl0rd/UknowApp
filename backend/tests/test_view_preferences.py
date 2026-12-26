from test_access_control import login

import pytest
from test_sqlite_to_postgres import target  # noqa: F401

pytestmark = pytest.mark.parametrize("api", ["sqlite", "postgresql"], indirect=True)


def test_view_preferences_are_scoped_to_authenticated_account(api):
    make_client, _, _ = api
    anonymous = make_client()
    assert anonymous.get("/api/view-preferences").status_code == 401
    assert anonymous.patch("/api/view-preferences", json={"values": {"state": {}}}).status_code == 401

    admin = make_client()
    teacher = make_client()
    login(admin, "test-admin", "a-long-test-password-123")
    login(teacher, "teacher-one", "teacher-password-1")
    assert admin.get("/api/view-preferences").json() == {"values": {}}
    response = admin.patch("/api/view-preferences", json={"values": {
        "value:navigation.page": "schedule",
        "value:schedule.students.participant": {"id": "12", "calendarVisible": True},
    }})
    assert response.status_code == 200
    assert teacher.get("/api/view-preferences").json() == {"values": {}}
    assert teacher.patch("/api/view-preferences", json={"values": {"state": {"preferences": {}}}}).status_code == 200
    assert admin.patch("/api/view-preferences", json={"values": {"value:navigation.page": "graph"}}).status_code == 200
    values = admin.get("/api/view-preferences").json()["values"]
    assert values["value:navigation.page"] == "graph"
    assert values["value:schedule.students.participant"]["calendarVisible"] is True
    assert "state" not in values
    assert admin.patch("/api/view-preferences", json={"values": {"x" * 181: True}}).status_code == 422
