"""Изолированная база и API-клиент для тестов."""

import asyncio
from functools import lru_cache

import pytest
from app.core import runtime_database, security
from app.core.database import Base
from app.core.security import hash_web_password
from app.main import app
from app.models import Admin, User
from app.modules.auth import service as auth_service
from app.modules.dependencies import get_db
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool


@lru_cache(maxsize=4)
def _shared_fixture_password_hash(password: str) -> str:
    """Keep real PBKDF2 verification but hash recurring test passwords only once per run."""
    return hash_web_password(password)


@pytest.fixture
def sqlite_engine(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "test.sqlite3"))
    try:
        yield engine
    finally:
        engine.dispose()


@pytest.fixture
def api(request, monkeypatch, tmp_path):
    if getattr(request, "param", "sqlite") == "postgresql":
        engine = create_engine(request.getfixturevalue("target"))
    else:
        engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
    Base.metadata.create_all(engine)
    runtime_engine = create_engine("sqlite:///" + str(tmp_path / "runtime.db"), connect_args={"check_same_thread": False})
    runtime_database.RuntimeBase.metadata.create_all(runtime_engine)
    monkeypatch.setattr(runtime_database, "RuntimeSessionLocal", sessionmaker(bind=runtime_engine, autoflush=False, expire_on_commit=False))
    test_sessions = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    def override_get_db():
        with test_sessions() as db:
            yield db

    app.dependency_overrides[get_db] = override_get_db
    monkeypatch.setattr(auth_service, "SessionLocal", test_sessions)
    from app.core import database
    monkeypatch.setattr(database, "SessionLocal", test_sessions)
    monkeypatch.setattr(security, "ADMIN_USERNAME", "test-admin")
    monkeypatch.setattr(security, "ADMIN_PASSWORD", "a-long-test-password-123")

    with test_sessions() as db:
        db.add(Admin(config_key="test", name="Администратор", username="test-admin",
                     login_key="test-admin", password_hash=_shared_fixture_password_hash("a-long-test-password-123")))
        db.add_all([
            User(full_name="Teacher One", web_username="teacher-one", role="teacher",
                 web_password_hash=_shared_fixture_password_hash("teacher-password-1")),
            User(full_name="Teacher Two", web_username="teacher-two", role="teacher",
                 web_password_hash=_shared_fixture_password_hash("teacher-password-2")),
            User(full_name="Student One", web_username="student-one", role="student",
                 web_password_hash=_shared_fixture_password_hash("student-password-1")),
            User(full_name="Student Two", web_username="student-two", role="student",
                 web_password_hash=_shared_fixture_password_hash("student-password-2")),
        ])
        db.commit()
        users = {user.web_username: user.id for user in db.query(User).all()}

    clients = []

    def make_client():
        client = TestClient(app)
        clients.append(client)
        return client

    yield make_client, users, test_sessions

    for client in clients:
        client.close()
    app.dependency_overrides.clear()
    engine.dispose()
    runtime_engine.dispose()


@pytest.fixture(autouse=True)
def forbid_sync_sql_in_event_loop():
    """Fail regression tests when blocking SQL is executed on an asyncio thread."""
    def check(*_args):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        raise AssertionError("Synchronous SQLAlchemy executed on an active event loop")

    # Перехватываем запросы ORM, транзакций и сырого SQL.
    listeners = [(Engine, "before_cursor_execute"), (Engine, "commit"), (Engine, "rollback")]
    for target, name in listeners:
        event.listen(target, name, check)
    try:
        yield
    finally:
        for target, name in listeners:
            event.remove(target, name, check)
