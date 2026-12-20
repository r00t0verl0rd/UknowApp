"""Изолированная база и API-клиент для тестов."""

import asyncio

import pytest
from app.core import database, runtime_database
from app.core.database import Base
from app.core.security import hash_web_password
from app.main import app
from app.models import User
from app.modules.auth import service as auth_service
from app.modules.auth.admins import sync
from app.modules.dependencies import get_db
from fastapi.testclient import TestClient
from helpers import TEST_ADMIN_PASSWORD
from sqlalchemy import create_engine, event, select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool


@pytest.fixture(scope="session")
def _api_templates():
    """Seed each schema once. Tests only receive independent SQLite copies."""
    main = create_engine("sqlite://")
    runtime = create_engine("sqlite://")
    Base.metadata.create_all(main)
    runtime_database.RuntimeBase.metadata.create_all(runtime)
    with Session(main) as db, db.begin():
        for role in ("teacher", "student"):
            for number, name in enumerate(("one", "two"), 1):
                db.add(
                    User(
                        full_name=f"{role.title()} {name.title()}",
                        web_username=f"{role}-{name}",
                        role=role,
                        web_password_hash=hash_web_password(f"{role}-password-{number}"),
                    )
                )
        db.flush()
        sync(db, {"ADMIN_USERNAME": "test-admin", "ADMIN_PASSWORD": TEST_ADMIN_PASSWORD})
        users = dict(db.execute(select(User.web_username, User.id)).all())
    try:
        yield main, runtime, users
    finally:
        main.dispose()
        runtime.dispose()


def _copy_sqlite(source, target):
    with source.connect() as src, target.connect() as dst:
        src.connection.driver_connection.backup(dst.connection.driver_connection)


@pytest.fixture
def api(monkeypatch, tmp_path, _api_templates):
    main, runtime, users = _api_templates
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    _copy_sqlite(main, engine)
    runtime_engine = create_engine(
        "sqlite:///" + str(tmp_path / "runtime.db"), connect_args={"check_same_thread": False}
    )
    _copy_sqlite(runtime, runtime_engine)
    monkeypatch.setattr(
        runtime_database,
        "RuntimeSessionLocal",
        sessionmaker(bind=runtime_engine, autoflush=False, expire_on_commit=False),
    )
    test_sessions = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    def override_get_db():
        with test_sessions() as db:
            yield db

    monkeypatch.setitem(app.dependency_overrides, get_db, override_get_db)
    monkeypatch.setattr(auth_service, "SessionLocal", test_sessions)
    monkeypatch.setattr(database, "SessionLocal", test_sessions)

    clients = []

    def make_client():
        client = TestClient(app)
        clients.append(client)
        return client

    yield make_client, users.copy(), test_sessions

    for client in clients:
        client.close()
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
