"""Тесты полного резервного копирования и восстановления."""

import hashlib
import io
import json
import sqlite3
import zipfile
from contextlib import closing

from app.modules.administration import common as admin_data
from app.modules.administration import restore
from fastapi import status


def login_admin(client):
    response = client.post(
        "/api/auth/login",
        json={"username": "test-admin", "password": "a-long-test-password-123"},  # pragma: allowlist secret
    )
    assert response.status_code == status.HTTP_200_OK


def create_database(path, media_path=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as connection, connection:
        connection.executescript(
            """
            CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT NOT NULL);
            CREATE TABLE conversations (id INTEGER PRIMARY KEY);
            CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                metadata_json TEXT NOT NULL
            );
            """
        )
        connection.execute("INSERT INTO users (id, role) VALUES (1, 'admin')")
        connection.execute("INSERT INTO conversations (id) VALUES (1)")
        metadata = (
            json.dumps({"media": {"local_path": media_path, "archive_status": "stored"}}, ensure_ascii=False)
            if media_path else "{}"
        )
        connection.execute(
            "INSERT INTO messages (id, metadata_json) VALUES (1, ?)",
            (metadata,),
        )
        connection.commit()


def create_vapid_key(path):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = ec.generate_private_key(ec.SECP256R1())
    private_key = key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    path.write_bytes(private_key)
    return private_key


def setup_data_root(monkeypatch, root):
    root.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(admin_data, "DATA_DIR", root)
    monkeypatch.setattr(admin_data, "MEDIA_DIR", root / "media")
    monkeypatch.setattr(admin_data, "database_path", lambda: root / "uknowapp.db")


def test_full_backup_contains_complete_data_directory_and_checksums(api, monkeypatch, tmp_path):
    make_client, _, _ = api
    data_root = tmp_path / "data"
    setup_data_root(monkeypatch, data_root)

    media = data_root / "media" / "photo.bin"
    media.parent.mkdir(parents=True)
    media.write_bytes(b"sample-media")
    create_database(
        data_root / "uknowapp.db",
        media_path="photo.bin",
    )
    create_vapid_key(data_root / "vapid_private.pem")
    future_file = data_root / "future" / "worker-state.json"
    future_file.parent.mkdir()
    future_file.write_text('{"ready":true}', encoding="utf-8")

    admin = make_client()
    login_admin(admin)
    response = admin.get("/api/admin/data/full")

    assert response.status_code == status.HTTP_200_OK
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        names = set(archive.namelist())
        assert manifest["format"] == "uknowapp-full-backup-v2"
        assert manifest["database_path"] == "uknowapp.db"
        assert "data/uknowapp.db" in names
        assert "data/media/photo.bin" in names
        assert "data/vapid_private.pem" in names
        assert "data/future/worker-state.json" in names
        assert manifest["file_count"] == len(manifest["files"])

        records = {item["path"]: item for item in manifest["files"]}
        for name, record in records.items():
            content = archive.read(name)
            assert len(content) == record["size"]
            assert hashlib.sha256(content).hexdigest() == record["sha256"]


def test_full_backup_and_restore_allow_missing_media_references(api, monkeypatch, tmp_path):
    monkeypatch.delenv("UKNOWAPP_AUTO_RESTART_ON_RESTORE", raising=False)
    make_client, _, _ = api
    data_root = tmp_path / "data"
    setup_data_root(monkeypatch, data_root)
    create_database(
        data_root / "uknowapp.db",
        media_path="missing-photo.jpg",
    )
    available = data_root / "media" / "available.bin"
    available.parent.mkdir()
    available.write_bytes(b"available")
    with closing(sqlite3.connect(data_root / "uknowapp.db")) as db, db:
        db.execute("INSERT INTO messages (id, metadata_json) VALUES (2, ?)", (json.dumps({
            "media": {"local_path": "available.bin", "archive_status": "stored"},
        }),))

    admin = make_client()
    login_admin(admin)
    response = admin.get("/api/admin/data/full")

    assert response.status_code == status.HTTP_200_OK
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        assert archive.read("data/media/available.bin") == b"available"
        assert "data/media/missing-photo.jpg" not in archive.namelist()
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["media_incomplete"] is True
        assert manifest["missing_media_references"] == 1
        assert manifest["skipped_media_count"] == 1
        assert manifest["skipped_media"] == [{
            "table": "messages", "message_id": 1,
            "reason": "missing_file", "path": "media/missing-photo.jpg",
        }]
        assert response.headers["X-Skipped-Media-Count"] == "1"

    # Отсутствующее вложение не мешает восстановлению остальных данных.
    available.write_bytes(b"changed")
    recovered = data_root / "media" / "missing-photo.jpg"
    recovered.write_bytes(b"recovered locally")
    uploaded = admin.post("/api/admin/data/full", files={"file": ("partial.zip", response.content)})
    assert uploaded.status_code == 202
    assert restore.apply_pending_data_restore()
    restore.finish_startup_restore(True)
    result = admin.get("/api/admin/data/restore-status").json()["restore"]
    assert result["status"] == "completed"
    assert available.read_bytes() == b"available"
    assert recovered.read_bytes() == b"recovered locally"
    with closing(sqlite3.connect(data_root / "uknowapp.db")) as db, db:
        assert db.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 2



def test_backup_accepts_legacy_metadata(api, monkeypatch, tmp_path):
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    database = root / "uknowapp.db"
    create_database(database)
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute("ALTER TABLE messages ADD COLUMN content_type TEXT DEFAULT 'text'")

    client = api[0]()
    login_admin(client)
    for legacy_json in ("null", "[]", '"old-value"', "not valid JSON"):
        with closing(sqlite3.connect(database)) as connection, connection:
            connection.execute(
                "UPDATE messages SET metadata_json = ?, content_type = 'text'",
                (legacy_json,),
            )
        assert client.get("/api/admin/data/full").status_code == 200

    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute("UPDATE messages SET metadata_json = 'null', content_type = 'voice'")
    assert client.get("/api/admin/data/full").status_code == 200


def test_full_restore_refuses_zip_path_traversal_without_touching_current_data(api, monkeypatch, tmp_path):
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    database = root / "uknowapp.db"
    create_database(database)
    client = api[0]()
    login_admin(client)
    backup = client.get("/api/admin/data/full")
    assert backup.status_code == 200

    malicious_name = "data/../outside.txt"
    malicious_body = b"should-not-extract"
    modified = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(backup.content)) as source, zipfile.ZipFile(modified, "w") as output:
        manifest = json.loads(source.read("manifest.json"))
        for item in manifest["files"]:
            output.writestr(item["path"], source.read(item["path"]))
        manifest["files"].append({
            "path": malicious_name,
            "size": len(malicious_body),
            "sha256": hashlib.sha256(malicious_body).hexdigest(),
        })
        manifest["file_count"] += 1
        manifest["unpacked_bytes"] += len(malicious_body)
        output.writestr(malicious_name, malicious_body)
        output.writestr("manifest.json", json.dumps(manifest))

    uploaded = client.post(
        "/api/admin/data/full",
        files={"file": ("unsafe.zip", modified.getvalue(), "application/zip")},
    )
    assert uploaded.status_code == 400
    assert database.is_file()
    assert not (tmp_path / "outside.txt").exists()
    assert not (root / admin_data.PENDING_RESTORE_NAME).exists()


def test_full_restore_is_staged_then_applied_before_app_start(api, monkeypatch, tmp_path):
    make_client, _, _ = api
    monkeypatch.delenv("UKNOWAPP_AUTO_RESTART_ON_RESTORE", raising=False)
    data_root = tmp_path / "data"
    setup_data_root(monkeypatch, data_root)

    media = data_root / "media" / "photo.bin"
    media.parent.mkdir(parents=True)
    media.write_bytes(b"original-media")
    create_database(data_root / "uknowapp.db", media_path="photo.bin")
    original_vapid_key = create_vapid_key(data_root / "vapid_private.pem")
    (data_root / "future-state.json").write_text("original-state", encoding="utf-8")

    admin = make_client()
    login_admin(admin)
    downloaded = admin.get("/api/admin/data/full")
    assert downloaded.status_code == status.HTTP_200_OK

    with closing(sqlite3.connect(data_root / "uknowapp.db")) as connection, connection:
        connection.execute("UPDATE users SET role = 'changed'")
        connection.commit()
    media.write_bytes(b"changed-media")
    create_vapid_key(data_root / "vapid_private.pem")
    (data_root / "obsolete.txt").write_text("remove-me", encoding="utf-8")

    uploaded = admin.post(
        "/api/admin/data/full",
        files={
            "file": (
                "uknowapp-full-backup.zip",
                downloaded.content,
                "application/zip",
            ),
        },
    )
    assert uploaded.status_code == status.HTTP_202_ACCEPTED
    assert uploaded.json()["restart_required"] is True
    assert (data_root / admin_data.PENDING_RESTORE_NAME).is_file()

    restore_id = uploaded.json()["restore_id"]
    assert admin.get("/api/admin/data/restore-status").json()["restore"] == {
        "id": restore_id, "status": "pending",
    }

    # Рабочие данные не меняются до запуска процедуры восстановления.
    assert (data_root / "obsolete.txt").is_file()
    with closing(sqlite3.connect(data_root / "uknowapp.db")) as connection, connection:
        assert connection.execute("SELECT role FROM users WHERE id = 1").fetchone()[0] == "changed"

    assert restore.apply_pending_data_restore() is True
    assert admin.get("/api/admin/data/restore-status").json()["restore"]["status"] == "pending"
    restore.finish_startup_restore(True)

    with closing(sqlite3.connect(data_root / "uknowapp.db")) as connection, connection:
        assert connection.execute("SELECT role FROM users WHERE id = 1").fetchone()[0] == "admin"
    result = admin.get("/api/admin/data/restore-status").json()["restore"]
    assert result["status"] == "completed"
    assert result["id"] == restore_id
    assert media.read_bytes() == b"original-media"
    assert (data_root / "vapid_private.pem").read_bytes() == original_vapid_key
    assert (data_root / "future-state.json").read_text(encoding="utf-8") == "original-state"
    assert not (data_root / "obsolete.txt").exists()
    assert not (data_root / admin_data.PENDING_RESTORE_NAME).exists()


def test_personal_media_optional_but_archive_integrity_required(api, monkeypatch, tmp_path):
    monkeypatch.delenv("UKNOWAPP_AUTO_RESTART_ON_RESTORE", raising=False)
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    database = root / "uknowapp.db"
    create_database(database)
    media = root / "media" / "private.txt"
    media.parent.mkdir()
    media.write_bytes(b"abc")
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("CREATE TABLE personal_messages(metadata_json TEXT)")
        db.execute("INSERT INTO personal_messages VALUES (?)", (json.dumps({
            "media": {"local_path": "private.txt", "archive_status": "stored", "file_size": 3},
        }),))
    admin = api[0]()
    login_admin(admin)
    backup = admin.get("/api/admin/data/full")
    assert backup.status_code == 200
    media.write_bytes(b"truncated")
    partial = admin.get("/api/admin/data/full")
    assert partial.status_code == 200
    with zipfile.ZipFile(io.BytesIO(partial.content)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert manifest["skipped_media"][0]["reason"] == "size_mismatch"
        assert manifest["skipped_media"][0]["table"] == "personal_messages"
        assert "data/media/private.txt" not in archive.namelist()

    # ZIP без заявленного в manifest файла по-прежнему недопустим.
    damaged = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(backup.content)) as src, zipfile.ZipFile(damaged, "w") as dst:
        for name in src.namelist():
            if name != "data/media/private.txt":
                dst.writestr(name, src.read(name))
    assert admin.post("/api/admin/data/full", files={"file": ("damaged.zip", damaged.getvalue())}).status_code == 400
    assert not (root / admin_data.PENDING_RESTORE_NAME).exists()

    # Архив и манифест верны, но ссылка на вложение не разрешается.
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(backup.content)) as src, zipfile.ZipFile(out, "w") as dst:
        manifest = json.loads(src.read("manifest.json"))
        records = [item for item in manifest["files"] if item["path"] != "data/media/private.txt"]
        manifest.update(files=records, file_count=len(records), unpacked_bytes=sum(item["size"] for item in records))
        for item in records:
            dst.writestr(item["path"], src.read(item["path"]))
        dst.writestr("manifest.json", json.dumps(manifest))
    response = admin.post("/api/admin/data/full", files={"file": ("partial.zip", out.getvalue())})
    assert response.status_code == 202
    assert restore.apply_pending_data_restore()
    restore.finish_startup_restore(True)
    assert admin.get("/api/admin/data/restore-status").json()["restore"]["status"] == "completed"
    assert not media.exists()
    assert not (root / admin_data.PENDING_RESTORE_NAME).exists()


def test_interrupted_full_restore_returns_original_directory(api, monkeypatch, tmp_path):
    monkeypatch.delenv("UKNOWAPP_AUTO_RESTART_ON_RESTORE", raising=False)
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    create_database(root / "uknowapp.db")
    admin = api[0]()
    login_admin(admin)
    # Максимальное число файлов вместе с манифестом.
    monkeypatch.setattr(admin_data, "MAX_ARCHIVE_ENTRIES", 1)
    backup = admin.get("/api/admin/data/full")
    assert backup.status_code == 200
    (root / "original-only").write_text("before")
    assert admin.post("/api/admin/data/full", files={"file": ("full.zip", backup.content)}).status_code == 202
    assert restore.apply_pending_data_restore()
    assert not (root / "original-only").exists()
    # Проверяем запуск нового процесса до подтверждения замены.
    assert not restore.apply_pending_data_restore()
    assert (root / "original-only").read_text() == "before"
    assert admin.get("/api/admin/data/restore-status").json()["restore"]["status"] == "failed"


def test_transfer_to_new_sqlite_path_and_checksum_failure(api, monkeypatch, tmp_path):
    monkeypatch.delenv("UKNOWAPP_AUTO_RESTART_ON_RESTORE", raising=False)
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    create_database(root / "uknowapp.db")
    admin = api[0]()
    login_admin(admin)
    archive = admin.get("/api/admin/data/full")
    assert archive.status_code == 200
    damaged = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(archive.content)) as src, zipfile.ZipFile(damaged, "w") as dst:
        for name in src.namelist():
            body = src.read(name)
            if name == "data/uknowapp.db":
                body = body[:-1] + bytes([body[-1] ^ 1])
            dst.writestr(name, body)
    assert admin.post("/api/admin/data/full", files={"file": ("bad.zip", damaged.getvalue())}).status_code == 400
    assert not (root / admin_data.PENDING_RESTORE_NAME).exists()

    destination = root / "new" / "school.sqlite3"
    monkeypatch.setattr(admin_data, "database_path", lambda: destination)
    assert admin.post("/api/admin/data/full", files={"file": ("copy.zip", archive.content)}).status_code == 202
    assert restore.apply_pending_data_restore()
    with closing(sqlite3.connect(destination)) as db, db:
        assert db.execute("SELECT role FROM users").fetchone() == ("admin",)
    restore.finish_startup_restore(True)


def test_backup_reports_attachment_failures_and_wal_snapshot(api, monkeypatch, tmp_path):
    from app.modules.administration import backup as backup_module

    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    database = root / "uknowapp.db"
    create_database(database)
    (root / "media").mkdir()
    (root / "media" / "bad.bin").write_bytes(b"short")
    (root / "media" / "unreadable.bin").write_bytes(b"abc")
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("ALTER TABLE messages ADD COLUMN content_type TEXT")
        db.execute("ALTER TABLE messages ADD COLUMN delivery_status TEXT")
        rows = [
            (2, "photo", "received", json.dumps({"media": {"archive_status": "stored", "local_path": "photo.jpg"}})),
            (3, "video", "received", json.dumps({"media": {"archive_status": "stored", "local_path": "video.mp4"}})),
            (4, "document", "received", json.dumps({"media": {"archive_status": "stored", "local_path": "bad.bin", "file_size": 30}})),
            (5, "photo", "received", "invalid JSON"),
            (6, "photo", "blocked_contact", "{}"),
            (7, "document", "received", json.dumps({"media": {"archive_status": "stored", "local_path": "unreadable.bin"}})),
        ]
        db.executemany("INSERT INTO messages(id, content_type, delivery_status, metadata_json) VALUES (?, ?, ?, ?)", rows)
    original_copy = backup_module.shutil.copy2
    original_iter = backup_module._iter_data_files

    def failing_copy(source, destination, *args, **kwargs):
        if source.name == "unreadable.bin":
            raise PermissionError("test unreadable media")
        return original_copy(source, destination, *args, **kwargs)

    def concurrent_write(*args):
        with closing(sqlite3.connect(database)) as db, db:
            db.execute("INSERT INTO messages(id, metadata_json, content_type) VALUES (8, '{}', 'text')")
        yield from original_iter(*args)

    monkeypatch.setattr(backup_module.shutil, "copy2", failing_copy)
    monkeypatch.setattr(backup_module, "_iter_data_files", concurrent_write)
    client = api[0]()
    login_admin(client)
    # Keep the WAL connection open so committed data remains in WAL.
    with closing(sqlite3.connect(database)) as writer, writer:
        writer.execute("UPDATE messages SET content_type='text' WHERE id=1")
        writer.commit()
        response = client.get("/api/admin/data/full")
    assert response.status_code == 200
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        issues = {item["message_id"]: item["reason"] for item in manifest["skipped_media"]}
        assert issues == {2: "missing_file", 3: "missing_file", 4: "size_mismatch",
                          5: "invalid_metadata", 6: "blocked_contact", 7: "unreadable_file"}
        assert manifest["missing_media_references"] == 6
        assert "data/media/bad.bin" not in archive.namelist()
        assert "data/media/unreadable.bin" not in archive.namelist()
        snapshot = tmp_path / "snapshot.sqlite3"
        snapshot.write_bytes(archive.read("data/uknowapp.db"))
    with closing(sqlite3.connect(snapshot)) as db, db:
        assert db.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 7
        assert db.execute("SELECT content_type FROM messages WHERE id=1").fetchone()[0] == "text"
    with closing(sqlite3.connect(database)) as db, db:
        assert db.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 8
    assert (root / "media" / "bad.bin").read_bytes() == b"short"


def test_corrupt_database_and_zip_are_rejected(api, monkeypatch, tmp_path):
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    database = root / "uknowapp.db"
    create_database(database)
    client = api[0]()
    login_admin(client)
    assert client.post("/api/admin/data/full", files={"file": ("bad.zip", b"not a zip")}).status_code == 400
    database.write_bytes(b"not sqlite")
    assert client.get("/api/admin/data/full").status_code >= 400


def test_old_v2_backup_without_media_fields_restores(api, monkeypatch, tmp_path):
    monkeypatch.delenv("UKNOWAPP_AUTO_RESTART_ON_RESTORE", raising=False)
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    create_database(root / "uknowapp.db", media_path="missing.jpg")
    client = api[0]()
    login_admin(client)
    response = client.get("/api/admin/data/full")
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(response.content)) as source, zipfile.ZipFile(output, "w") as archive:
        manifest = json.loads(source.read("manifest.json"))
        for key in ("media_incomplete", "skipped_media", "skipped_media_count", "missing_media_references"):
            manifest.pop(key)
        for record in manifest["files"]:
            archive.writestr(record["path"], source.read(record["path"]))
        archive.writestr("manifest.json", json.dumps(manifest))
    assert client.post("/api/admin/data/full", files={"file": ("old.zip", output.getvalue())}).status_code == 202
    assert restore.apply_pending_data_restore()
    restore.finish_startup_restore(True)


def test_backup_skips_same_size_checksum_mismatch_and_zip_read_error(api, monkeypatch, tmp_path):
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    database = root / "uknowapp.db"
    create_database(database)
    (root / "media").mkdir()
    (root / "media" / "corrupt.bin").write_bytes(b"bad")
    (root / "media" / "late-error.bin").write_bytes(b"ok")
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("UPDATE messages SET metadata_json = ? WHERE id = 1", (json.dumps({
            "media": {"archive_status": "stored", "local_path": "corrupt.bin", "file_size": 3,
                      "sha256": hashlib.sha256(b"abc").hexdigest()},
        }),))
        db.execute("INSERT INTO messages(id, metadata_json) VALUES (2, ?)", (json.dumps({
            "media": {"archive_status": "stored", "local_path": "late-error.bin", "file_size": 2},
        }),))
    original = zipfile.ZipFile.write

    def failing_write(archive, filename, *args, **kwargs):
        if filename.name == "late-error.bin":
            raise PermissionError("cannot read staged media")
        return original(archive, filename, *args, **kwargs)

    monkeypatch.setattr(zipfile.ZipFile, "write", failing_write)
    client = api[0]()
    login_admin(client)
    response = client.get("/api/admin/data/full")
    assert response.status_code == 200
    with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert {item["message_id"]: item["reason"] for item in manifest["skipped_media"]} == {
            1: "checksum_mismatch", 2: "archive_read_failed",
        }
        assert set(archive.namelist()) == {"data/uknowapp.db", "manifest.json"}
        assert archive.testzip() is None


def test_prepared_backup_native_download_requires_admin_and_is_single_use(api, monkeypatch, tmp_path):
    make_client, _, _ = api
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    create_database(root / "uknowapp.db", media_path="missing.jpg")
    admin = make_client()
    login_admin(admin)
    guest = make_client()
    assert guest.post("/api/admin/data/prepare/full").status_code == 401
    prepared = admin.post("/api/admin/data/prepare/full")
    assert prepared.status_code == 200
    receipt = prepared.json()
    assert receipt["skipped"] == 1
    url = "/api/admin/data/download/full/" + receipt["download_id"]
    assert guest.get(url).status_code == 401
    downloaded = admin.get(url)
    assert downloaded.status_code == 200
    assert "attachment" in downloaded.headers["content-disposition"]
    assert downloaded.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(downloaded.content)) as archive:
        assert archive.testzip() is None
        assert json.loads(archive.read("manifest.json"))["skipped_media_count"] == 1
        assert "data/uknowapp.db" in archive.namelist()
    assert admin.get(url).status_code == 404
    assert not list(root.glob(".uknowapp-backup-*"))
    assert not list(root.glob(".uknowapp-prepared-*"))


def test_prepared_backup_expiry_and_other_backup_kinds(api, monkeypatch, tmp_path):
    import os
    from app.modules.administration import backup

    make_client, _, _ = api
    root = tmp_path / "data"
    setup_data_root(monkeypatch, root)
    create_database(root / "uknowapp.db")
    admin = make_client()
    login_admin(admin)
    expired = admin.post("/api/admin/data/prepare/full").json()["download_id"]
    old = next(root.glob(backup.PREPARED_PREFIX + "*"))
    os.utime(old, (1, 1))
    for kind, content_type in (("database", "application/vnd.sqlite3"), ("media", "application/zip")):
        result = admin.post("/api/admin/data/prepare/" + kind)
        assert result.status_code == 200
        assert result.json()["skipped"] == 0
        response = admin.get("/api/admin/data/download/" + kind + "/" + result.json()["download_id"])
        assert response.status_code == 200
        assert response.headers["content-type"] == content_type
    assert not old.exists()
    assert admin.get("/api/admin/data/download/full/" + expired).status_code == 404
