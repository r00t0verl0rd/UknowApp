#!/usr/bin/env python3
"""Offline Docker Compose cutover for a single UknowApp installation.

Run from repository root with the new Core image already built.
Never starts PostgreSQL-backed Core until both migration and verification pass.
"""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from datetime import datetime, timezone

COMPOSE = ["docker", "compose", "--profile", "*"]
ENV = Path(".env")
SERVICES = ("web_panel", "tg_bot", "max_bot", "core")


def compose(*args, capture=False, env=None):
    return subprocess.run([*COMPOSE, *args], check=True, text=True,
                          stdout=subprocess.PIPE if capture else None,
                          env=env).stdout


def config():
    # Keep expanded secrets in memory; never print config.
    return json.loads(compose("config", "--format", "json", capture=True))


def atomic_write(path, data):
    fd, temp = tempfile.mkstemp(prefix=".uknow-env-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temp, path)
        dirfd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dirfd)
        finally:
            os.close(dirfd)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def prepare_env(original, target):
    if any(c in target for c in ("'", "\\", "\r", "\n", "\x00")):
        raise ValueError("URL must have percent-encoded credentials")
    source = original.decode("utf-8")
    pattern = r"(?m)^[ \t]*(?:export[ \t]+)?DATABASE_URL[ \t]*=.*$"
    matches = list(re.finditer(pattern, source))
    if len(matches) != 1:
        raise ValueError(".env must contain exactly one single-line DATABASE_URL entry")
    value = matches[0].group().split("=", 1)[1].strip()
    if value and not (value.startswith("sqlite:") or
                      (value.startswith(("'", '"')) and value[-1:] == value[0])):
        raise ValueError("Unsupported DATABASE_URL syntax")
    updated = re.sub(pattern, lambda _: "DATABASE_URL='" + target + "'", source)
    return updated.encode("utf-8")


def core_cli(mode, source, stamp):
    args = ["run", "--rm", "--no-deps", "-T", "--entrypoint", "python",
            "-e", "UKNOWAPP_MIGRATION_TARGET", "core", "-m",
            "app.migrations.sqlite_to_postgres", mode, "--source", source, "--offline"]
    if mode == "copy":
        args += ["--backup", "/app/data/pre-postgres-" + stamp + ".db"]
    compose(*args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--confirm-offline", action="store_true",
                        help="Confirm exclusive maintenance; no external writers or concurrent deploy")
    parser.add_argument("--reuse-verified-target", action="store_true",
                        help="Skip copy and re-verify a previously imported target before switching")
    args = parser.parse_args()
    target = os.environ.get("UKNOWAPP_MIGRATION_TARGET", "")
    if not args.confirm_offline or not target.startswith("postgresql+psycopg://"):
        parser.error("--confirm-offline and UKNOWAPP_MIGRATION_TARGET are required")
    if os.environ.get("DATABASE_URL") is not None:
        parser.error("Unset shell DATABASE_URL; configuration must come from .env")
    if ENV.is_symlink() or not ENV.is_file():
        parser.error("A regular .env file is required")
    original = ENV.read_bytes()
    try:
        updated = prepare_env(original, target)
        current = config()["services"]["core"]["environment"]
        source_url = current["DATABASE_URL"]
        if not source_url.startswith("sqlite:////app/data/") or "?" in source_url:
            raise ValueError("Expected a file-based SQLite database under /app/data")
        source = source_url[len("sqlite:///"):]
        if current.get("SEED_DEMO_DATA", "").lower() not in ("", "false", "0", "no"):
            raise ValueError("Disable demo seeding first")
    except (ValueError, KeyError, subprocess.CalledProcessError) as exc:
        print("Preflight failed: " + type(exc).__name__)
        return 1
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backup = Path(".env.pre-postgres-" + stamp)
    # Exclusive, private backup; no credential printed.
    fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "wb") as file:
        file.write(original)
        file.flush()
        os.fsync(file.fileno())
    switched = False
    started_target = False
    try:
        # Only the database is started; never bring up other profiles implicitly.
        compose("up", "-d", "--wait", "postgres")
        running = set(compose("ps", "--services", "--filter", "status=running", capture=True).split())
        for service in SERVICES:
            if service in running:
                compose("stop", service)
        now_running = set(compose("ps", "--services", "--filter", "status=running", capture=True).split())
        if set(SERVICES) & now_running:
            raise RuntimeError("Application writers still running")
        if not args.reuse_verified_target:
            core_cli("copy", source, stamp)
        # Compare against original, not just snapshot, while all writers are stopped.
        core_cli("verify", source, stamp)
        if ENV.read_bytes() != original:
            raise RuntimeError("Concurrent .env change")
        atomic_write(ENV, updated)
        switched = True
        if config()["services"]["core"]["environment"]["DATABASE_URL"] != target:
            raise RuntimeError("Compose does not resolve the expected target")
        # From this point rollback to SQLite is NOT safe automatically:
        # startup itself can write (maintenance and delivery recovery).
        started_target = True
        compose("up", "-d", "--no-deps", "--wait", "core")
        for service in SERVICES:
            if service != "core" and service in running:
                compose("start", service)
        print("Cutover completed. SQLite and the private configuration backup were retained.")
        return 0
    except BaseException as exc:
        if switched and not started_target:
            atomic_write(ENV, original)
        print("Cutover stopped: " + type(exc).__name__)
        if started_target:
            print("PostgreSQL may have received writes. Do not restart SQLite; recover forward.")
        else:
            print("SQLite configuration retained. Services may be stopped; inspect before restarting.")
        return 1


if __name__ == "__main__":
    # Prevent two cutover commands from running at the same time.
    with open(".uknow-db-cutover.lock", "a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Another database cutover is running")
        raise SystemExit(main())
