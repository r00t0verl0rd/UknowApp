from app.models import Assignment, Conversation


def create_conversation(db, teacher_id, student_id):
    assignment = Assignment(
        teacher_id=teacher_id, student_id=student_id, active=True,
    )
    db.add(assignment)
    db.flush()
    conversation = Conversation(
        assignment_id=assignment.id,
        teacher_id=teacher_id,
        student_id=student_id,
        status="active",
    )
    db.add(conversation)
    db.commit()
    return conversation


TEST_ADMIN_PASSWORD = "a-long-test-password-123"  # pragma: allowlist secret - isolated fixture


def login(client, username="test-admin", password=TEST_ADMIN_PASSWORD):
    response = client.post("/api/auth/login", json={"username": username, "password": password})
    assert response.status_code == 200
    return response.json()
