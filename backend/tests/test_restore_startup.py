"""Проверяем штатный lifespan на отдельной установке и временном каталоге data."""

import os
import shutil
import subprocess
import sys
from contextlib import closing
from pathlib import Path


def test_transfer_and_startup_rollback(tmp_path):
    source = Path(__file__).resolve().parents[1] / "app"
    shutil.copytree(source, tmp_path / "backend/app", ignore=shutil.ignore_patterns("__pycache__"))
    env = dict(os.environ, PYTHONPATH=str(tmp_path / "backend"), DATABASE_URL="",
               SEED_DEMO_DATA="true",
               UKNOWAPP_AUTO_RESTART_ON_RESTORE="false", ADMIN_USERNAME="test-admin",
               ADMIN_PASSWORD="local-restore-test-password")  # pragma: allowlist secret - fixed test-only credential
    subprocess.run([sys.executable, __file__], cwd=tmp_path, env=env, check=True, timeout=90)


def exercise_transfer():
    import sqlite3

    from app.main import app
    from app.modules.administration import common as data
    from fastapi.testclient import TestClient

    def login(client):
        client.post("/api/auth/login", json={
            "username": os.environ["ADMIN_USERNAME"], "password": os.environ["ADMIN_PASSWORD"],  # pragma: allowlist secret - test fixture
        }).raise_for_status()

    with TestClient(app) as client:
        login(client)
        chat = client.get("/api/panel/conversations").json()[0]
        personal = client.post("/api/panel/personal-conversations", json={"user_id": chat["student"]["id"]}).json()
        media = {}
        for collection, messages, conversation in (
            ("conversations", "messages", chat),
            ("personal-conversations", "personal-messages", personal),
        ):
            content = collection.encode()
            response = client.post(f"/api/panel/{collection}/{conversation['id']}/attachments",
                                   files={"file": ("report.txt", content, "text/plain")})
            response.raise_for_status()
            media[f"/api/panel/{messages}/{response.json()['id']}/media"] = content
        backup = client.get("/api/admin/data/full")
        backup.raise_for_status()
        db = client.get("/api/admin/data/database")
        db.raise_for_status()
        (data.DATA_DIR / "after-export").touch()
        # A standalone SQLite backup remains restorable without any local media.
        shutil.rmtree(data.MEDIA_DIR)
        assert client.post("/api/admin/data/database", files={"file": ("old.db", db.content)}).status_code == 202

    with TestClient(app) as client:
        login(client)
        assert client.get("/api/admin/data/restore-status").json()["restore"]["status"] == "completed"
        assert (data.DATA_DIR / "after-export").exists()
        for path in media:
            assert client.get(path).status_code == 404
        assert client.get(f"/api/panel/conversations/{chat['id']}/messages").status_code == 200
        assert client.get(f"/api/panel/personal-conversations/{personal['id']}/messages").status_code == 200
        assert client.post("/api/admin/data/full", files={"file": ("backup.zip", backup.content)}).status_code == 202

    with TestClient(app) as client:
        login(client)
        assert client.get("/api/admin/data/restore-status").json()["restore"]["status"] == "completed"
        assert not (data.DATA_DIR / "after-export").exists()
        for path, expected in media.items():
            response = client.get(path)
            response.raise_for_status()
            assert response.content == expected
        (data.DATA_DIR / "keep-during-db-restore").touch()
        assert client.post("/api/admin/data/database", files={"file": ("backup.db", db.content)}).status_code == 202

    with TestClient(app) as client:
        login(client)
        assert client.get("/api/admin/data/restore-status").json()["restore"]["status"] == "completed"
        assert (data.DATA_DIR / "keep-during-db-restore").exists()
        # Целостность SQLite не гарантирует совместимость схемы приложения.
        broken = Path("incompatible.db")
        with closing(sqlite3.connect(broken)) as connection, connection:
            connection.executescript("CREATE TABLE users(id INTEGER); CREATE TABLE messages(id INTEGER); CREATE TABLE conversations(id INTEGER);")
        assert client.post("/api/admin/data/database", files={"file": ("old.db", broken.read_bytes())}).status_code == 202
    with TestClient(app) as client:
        login(client)
        assert client.get("/api/admin/data/restore-status").json()["restore"]["status"] == "failed"
        for path, expected in media.items():
            assert client.get(path).content == expected


if __name__ == "__main__":
    exercise_transfer()
