"""Incremental CI and deployment plans; unknown runtime changes fail closed."""
import argparse
import json
import subprocess

CHECKS = ("frontend", "backend", "browser", "database", "gateway", "backup",
          "caddy", "performance", "python", "pwa")
MANDATORY = set(CHECKS) - {"performance", "python", "pwa"}
IMAGES = {
    "core": {"context": ".", "file": "backend/Dockerfile"},
    "web_panel": {"context": "frontend", "file": "frontend/Dockerfile"},
    "tg_bot": {"context": ".", "file": "connectors/telegram/Dockerfile"},
    "max_bot": {"context": ".", "file": "connectors/max/Dockerfile"},
}

CHAT_CSS = "frontend/src/shared/styles/features/conversations.scss"
CHAT_BROWSER_TESTS = frozenset(
    "frontend/tests/" + name + ".browser.test.js" for name in (
        "chat-header-actions", "multiple-attachments", "mobile-interactions",
        "dialog-filters-layout", "chat-media-cache", "personal-chat-deletion",
        "realtime", "admin-observer-inbox", "view-restoration",
    )
)
PWA_INPUTS = {
    "frontend/public/logo-big.png", "frontend/public/logo-192.png",
    "frontend/scripts/generate_pwa_png.py", ".github/workflows/generate-pwa-png.yml",
}
DB_TESTS = {
    "backend/tests/test_database_dialects.py",
    "backend/tests/test_legacy_database_upgrade.py",
    "backend/tests/test_board_removal.py",
    "backend/tests/test_retire_provider_schema.py",
}
BACKUP_TESTS = {"backend/tests/test_admin_data_backup.py", "backend/tests/test_restore_startup.py"}
# These leaf modules do not change database schema, gateway protocol or backup format.
BACKEND_LEAVES = {
    "backend/app/infrastructure/storage/document_preview.py",
    "backend/app/infrastructure/storage/video_preview.py",
    "backend/app/infrastructure/storage/link_preview.py",
    "backend/app/modules/panel/link_previews.py",
    "backend/app/modules/notifications/content.py",
    "backend/app/modules/notifications/endpoints.py",
    "backend/app/observability/telemetry.py",
}


def documentation(path):
    return path.startswith("docs/") or path.endswith("/README.md") or path in {"README.md", "AGENTS.md"}


def frontend_test(path):
    return path.startswith("frontend/tests/") or (
        path.startswith("frontend/src/") and path.endswith((".test.js", ".test.jsx"))
    )


def deployment_services(paths, full=False):
    """Runtime inputs only; CI/test/docs edits never restart a running service."""
    services = set()
    for path in paths:
        if documentation(path) or frontend_test(path) or path.startswith((
            ".github/", "backend/tests/", "connectors/tests/", "infrastructure/tests/",
        )) or path in {
            ".stylelintrc.json", ".secrets.baseline", "ruff.toml", "pytest.ini", "conftest.py",
            "infrastructure/changed_components.py", "infrastructure/telegram-mode.py",
            "frontend/scripts/generate_pwa_png.py",
        }:
            continue
        if path == "frontend/.stylelintrc.json":
            continue  # Lint-only configuration does not affect deployed assets.
        elif path.startswith("frontend/"):
            services.add("web_panel")
        elif path.startswith("backend/"):
            services.add("core")
        elif path.startswith("connectors/telegram/"):
            services.add("tg_bot")
        elif path.startswith("connectors/max/"):
            services.add("max_bot")
        elif path.startswith("connectors/"):
            services.update(("tg_bot", "max_bot"))
        elif path.startswith("infrastructure/nats/"):
            services.add("nats")
        else:
            full = True
    if full:
        services.update(IMAGES)
        services.add("nats")
    return services


def classify(paths, full=False, extended=False):
    """Select required checks, image builds and deployment candidates independently."""
    checks, images = set(), set()
    require_all = full or extended
    for path in paths:
        if documentation(path):
            continue
        if path in PWA_INPUTS:
            checks.add("pwa")
        if path in (".github/workflows/generate-pwa-png.yml", "frontend/scripts/generate_pwa_png.py"):
            continue
        if path == ".github/workflows/python-compatibility.yml":
            checks.add("python")
            continue
        if path == ".github/workflows/sqlite-chat-performance.yml":
            # The large comparison is intentionally a manual diagnostic.
            continue
        if path == ".secrets.baseline":
            continue  # Secret scanning always runs in the release workflow.
        if path == "frontend/tests/caddy-config.sh":
            checks.update(("frontend", "caddy"))
        elif path in ("frontend/Caddyfile", "frontend/Dockerfile"):
            checks.update(("frontend", "caddy"))
            images.add("web_panel")
            if path == "frontend/Caddyfile":
                checks.add("browser")  # Headers and routes are browser contracts.
        elif frontend_test(path):
            checks.add("frontend")
            if path.endswith(".browser.test.js") or path.startswith((
                "frontend/tests/support/", "frontend/tests/fixtures/",
            )):
                checks.add("browser")
        elif path in (".stylelintrc.json", "frontend/.stylelintrc.json"):
            checks.add("frontend")
        elif path.startswith("frontend/"):
            checks.update(("frontend", "browser"))
            images.add("web_panel")
        elif path == "backend/Dockerfile":
            images.add("core")  # Runtime checks run against the built image.
        elif path in DB_TESTS or path.startswith("backend/tests/fixtures/"):
            checks.add("database")
        elif path in BACKUP_TESTS:
            checks.add("backup")
        elif path == "backend/tests/nats_smoke.py":
            checks.add("gateway")
        elif path == "backend/tests/benchmark_core.py":
            checks.update(("gateway", "performance"))
        elif path == "backend/tests/benchmark_mixed_chat.py":
            checks.add("backend")
        elif path in ("backend/tests/conftest.py", "backend/tests/helpers.py"):
            checks.update(("backend", "database", "gateway", "backup"))
        elif path.startswith("backend/tests/"):
            checks.add("backend")
        elif path.startswith("backend/"):
            checks.add("backend")
            images.add("core")
            if path not in BACKEND_LEAVES:
                # Unknown backend code may affect persistence and transport.
                checks.update(("database", "gateway"))
                if not path.startswith((
                    "backend/app/modules/messaging/", "backend/app/modules/conversations/",
                    "backend/app/modules/notifications/",
                )):
                    checks.add("backup")
                # The UI suite uses mocked APIs; run it for public API/contract
                # changes and other unknown backend changes, not isolated leaf code.
                if not path.startswith(("backend/app/migrations/", "backend/app/core/")):
                    checks.add("browser")
        elif path.startswith("connectors/tests/"):
            checks.add("gateway")
        elif path == "connectors/telegram/Dockerfile":
            images.add("tg_bot")
        elif path == "connectors/max/Dockerfile":
            images.add("max_bot")
        elif path.startswith("connectors/"):
            checks.add("gateway")
            if path.startswith("connectors/telegram/"):
                images.add("tg_bot")
            elif path.startswith("connectors/max/"):
                images.add("max_bot")
            else:
                images.update(("tg_bot", "max_bot"))
        elif path.startswith("infrastructure/nats/") or path == "infrastructure/telegram-mode.py":
            checks.add("gateway")
        elif path == "infrastructure/tests/test_telegram_mode.py":
            checks.add("gateway")
        else:
            # Compose, shared config, planner/workflow edits, and unknown paths.
            require_all = True
    if require_all:
        checks.update(MANDATORY)
        images.update(IMAGES)
    if extended:
        checks.update(CHECKS)
    return checks, images, deployment_services(paths, full=full or extended)


def browser_mode(paths, full=False, extended=False):
    """Only proven chat-specific changes use a focused suite."""
    if full or extended:
        return "full"
    checks, _, _ = classify(paths)
    if "browser" not in checks:
        return "none"
    relevant = [path for path in paths if not documentation(path)]
    if relevant and all(path == CHAT_CSS or path in CHAT_BROWSER_TESTS or
                        path.startswith("frontend/src/features/conversations/") or
                        path == "frontend/src/workspaces/ChatsView.jsx"
                        for path in relevant):
        return "chat-styles"
    return "full"


def diff_paths(base, head):
    if not base:
        return None
    try:
        # --no-renames includes both old and new paths for a moved file.
        output = subprocess.check_output(
            ["git", "diff", "--no-renames", "--name-only", "-z", base, head, "--"]
        )
    except subprocess.CalledProcessError:
        return None
    return [path.decode("utf-8", errors="surrogateescape") for path in output.split(b"\0") if path]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--ci", action="store_true")
    mode.add_argument("--services", action="store_true")
    parser.add_argument("--extended", action="store_true", help="full manual/release-tag validation")
    parser.add_argument("base")
    parser.add_argument("head")
    args = parser.parse_args()
    paths = diff_paths(args.base, args.head)
    if args.services:
        print(" ".join(sorted(deployment_services(paths or [], full=paths is None))))
        return
    checks, images, _ = classify(paths or [], full=paths is None, extended=args.extended)
    for name in CHECKS:
        print(f"{name}={str(name in checks).lower()}")
    print("browser_mode=" + browser_mode(paths or [], full=paths is None, extended=args.extended))
    matrix = [{"service": name, **IMAGES[name]} for name in sorted(images)]
    print("images=" + json.dumps(matrix, separators=(",", ":")))
    print(f"has_images={str(bool(matrix)).lower()}")


if __name__ == "__main__":
    main()
