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
    checks, images, services = classify(paths or [], full=paths is None)
    if args.services:
        print(" ".join(sorted(services)))
        return
    for name in CHECKS:
        print(f"{name}={str(name in checks).lower()}")
    matrix = [{"service": name, **IMAGES[name]} for name in sorted(images)]
    print("images=" + json.dumps(matrix, separators=(",", ":")))
    print(f"has_images={str(bool(matrix)).lower()}")


if __name__ == "__main__":
    main()
