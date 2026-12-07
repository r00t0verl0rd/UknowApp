from infrastructure.changed_components import CHECKS, IMAGES, browser_mode, classify, deployment_services


def test_frontend_changes_do_not_revalidate_unchanged_backend():
    assert classify(["frontend/src/styles.scss"]) == (
        {"frontend", "browser"}, {"web_panel"}, {"web_panel"}
    )


def test_test_only_changes_do_not_rebuild_images():
    assert classify(["frontend/tests/gallery.test.js"]) == (
        {"frontend", "browser"}, set(), set()
    )


def test_backend_and_connector_changes_are_cumulative():
    checks, images, services = classify([
        "backend/app/main.py", "connectors/common/client.py"
    ])
    assert checks == {"backend", "browser", "database", "gateway", "python"}
    assert images == services == {"core", "tg_bot", "max_bot"}


def test_nats_config_only():
    assert classify(["infrastructure/nats/nats.conf"]) == (
        {"gateway"}, set(), {"nats"}
    )


def test_shared_and_unknown_changes_require_full_validation():
    for path in ["docker-compose.yml", ".dockerignore", ".github/workflows/release-ci.yml", "new.cfg"]:
        checks, images, services = classify([path])
        assert checks == set(CHECKS)
        assert images == set(IMAGES)
        assert services == set(IMAGES) | {"nats"}


def test_missing_baseline_is_full_and_docs_are_noop():
    assert classify([], full=True)[0] == set(CHECKS)
    assert classify(["docs/example.md", "README.md"]) == (set(), set(), set())

def test_ci_only_does_not_restart_services():
    paths = [".github/workflows/release-ci.yml", "infrastructure/changed_components.py",
             "infrastructure/tests/test_changed_components.py"]
    assert classify(paths)[0] == set(CHECKS)
    assert deployment_services(paths) == set()


def test_runtime_candidates_match_only_changed_services():
    assert deployment_services(["frontend/src/app.jsx"]) == {"web_panel"}
    assert deployment_services(["backend/app/main.py"]) == {"core"}
    assert deployment_services(["connectors/common/client.py"]) == {"tg_bot", "max_bot"}
    assert deployment_services(["infrastructure/nats/nats.conf"]) == {"nats"}
    assert deployment_services(["docker-compose.yml"]) == set(IMAGES) | {"nats"}


def test_browser_selection_is_conservative():
    chat = "frontend/src/shared/styles/features/conversations.scss"
    assert browser_mode([chat]) == "chat-styles"
    assert browser_mode([chat, "frontend/src/shared/styles/core/tokens.scss"]) == "styles"
    for path in ["frontend/src/app.jsx", "frontend/src/styles.css",
                 "frontend/tests/gallery.test.js", "frontend/package-lock.json",
                 "backend/app/main.py", ".github/workflows/release-ci.yml", "unknown.scss"]:
        assert browser_mode([chat, path]) == "full"
    assert browser_mode([chat, "README.md"]) == "full"
    assert browser_mode([], full=True) == "full"
    assert browser_mode([]) == "none"
    assert browser_mode(["docs/example.md"]) == "none"
