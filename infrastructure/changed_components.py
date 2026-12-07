"""Conservative incremental CI and deployment plan, using only the stdlib."""
import argparse
import json
import subprocess

CHECKS = ("frontend", "backend", "browser", "database", "gateway", "python")
IMAGES = {
    "core": {"context": ".", "file": "backend/Dockerfile"},
    "web_panel": {"context": "frontend", "file": "frontend/Dockerfile"},
    "tg_bot": {"context": ".", "file": "connectors/telegram/Dockerfile"},
    "max_bot": {"context": ".", "file": "connectors/max/Dockerfile"},
}


def classify(paths, full=False):
    checks, images, services = set(), set(), set()
    for path in paths:
        if path.startswith("docs/") or path in {"README.md", "infrastructure/README.md"}:
            continue
        if path.startswith("frontend/") or path == ".stylelintrc.json":
            checks.update(("frontend", "browser"))
            if path.startswith("frontend/") and not path.startswith("frontend/tests/"):
                images.add("web_panel")
        elif path.startswith("backend/"):
            checks.update(("backend", "browser", "database", "gateway", "python"))
            if not path.startswith("backend/tests/"):
                images.add("core")
        elif path.startswith("connectors/"):
            checks.update(("gateway", "python"))
            if path.startswith("connectors/telegram/"):
                images.add("tg_bot")
            elif path.startswith("connectors/max/"):
                images.add("max_bot")
            elif not path.startswith("connectors/tests/"):
                images.update(("tg_bot", "max_bot"))
        elif path.startswith("infrastructure/nats/"):
            checks.add("gateway")
            services.add("nats")
        else:
            # Unknown/shared paths, CI, Compose, lock/config changes: fail safe.
            full = True
    if full:
        checks.update(CHECKS)
        images.update(IMAGES)
        services.add("nats")
    services.update(images)
    return checks, images, services


def browser_mode(paths, full=False):
    """Only a known, non-empty styles-only diff may use a focused suite."""
    if full:
        return "full"
    checks, _, _ = classify(paths)
    if "browser" not in checks:
        return "none"
    if paths and all(path.startswith("frontend/src/") and path.endswith(".scss")
                     for path in paths):
        if all(path == "frontend/src/shared/styles/features/conversations.scss"
               for path in paths):
            return "chat-styles"
        return "styles"
    return "full"


def deployment_services(paths, full=False):
    """Runtime inputs only; CI/test/docs edits never restart a running service.

    Compose and other unknown runtime changes remain conservative. The caller
    intersects these candidates with the services enabled on its own host.
    """
    services = set()
    for path in paths:
        if path.startswith((".github/", "docs/", "frontend/tests/", "backend/tests/",
                            "connectors/tests/", "infrastructure/tests/")) or path in {
            "README.md", "infrastructure/README.md", ".stylelintrc.json",
            ".secrets.baseline", "ruff.toml", "pytest.ini", "conftest.py",
            "infrastructure/changed_components.py",
        }:
            continue
        if path.startswith("frontend/"):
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
    parser.add_argument("base")
    parser.add_argument("head")
    args = parser.parse_args()
    paths = diff_paths(args.base, args.head)
    if args.services:
        print(" ".join(sorted(deployment_services(paths or [], full=paths is None))))
        return
    checks, images, _ = classify(paths or [], full=paths is None)
    for name in CHECKS:
        print(f"{name}={str(name in checks).lower()}")
    print("browser_mode=" + browser_mode(paths or [], full=paths is None))
    matrix = [{"service": name, **IMAGES[name]} for name in sorted(images)]
    print("images=" + json.dumps(matrix, separators=(",", ":")))
    print(f"has_images={str(bool(matrix)).lower()}")


if __name__ == "__main__":
    main()
