import unittest
from unittest.mock import patch
import subprocess

from infrastructure.changed_components import (
    CHECKS, MANDATORY, IMAGES, CHAT_CSS, browser_mode, classify, deployment_services, diff_paths,
)


class ChangedComponentsTests(unittest.TestCase):
    def assert_plan(self, paths, checks, images, services=None):
        self.assertEqual(classify(paths), (set(checks), set(images), set(images if services is None else services)))

    def test_development_rules_are_documentation_only(self):
        self.assert_plan(["AGENTS.md", "docs/development-quality.md"], set(), set())
        self.assertEqual(browser_mode(["AGENTS.md"]), "none")

    def test_frontend_style_changes(self):
        self.assert_plan([CHAT_CSS], {"frontend", "browser"}, {"web_panel"})
        self.assertEqual(browser_mode([CHAT_CSS]), "chat-styles")
        self.assertEqual(browser_mode([CHAT_CSS, "frontend/tests/dialog-filters-layout.browser.test.js",
                                       "README.md"]), "chat-styles")
        self.assertEqual(browser_mode([CHAT_CSS, "frontend/tests/restore-workflow.browser.test.js"]), "full")
        self.assertEqual(browser_mode(["frontend/src/shared/styles/core/tokens.scss"]), "full")
        self.assertEqual(browser_mode(["frontend/src/features/conversations/ChatsPage.jsx"]), "chat-styles")
        self.assertEqual(browser_mode(["frontend/src/features/conversations/ChatsPage.jsx",
                                       "frontend/src/shared/components/ToolbarSelect.jsx"]), "full")

    def test_frontend_unit_and_source_tests_do_not_rebuild(self):
        for path in ("frontend/tests/branding.test.js", "frontend/src/shared/services/inboxState.test.js"):
            self.assert_plan([path], {"frontend"}, set())
            self.assertEqual(browser_mode([path]), "none")

    def test_browser_only_changes_do_not_rebuild(self):
        self.assert_plan(["frontend/tests/gallery.browser.test.js"], {"frontend", "browser"}, set())
        self.assertEqual(browser_mode(["frontend/tests/gallery.browser.test.js"]), "full")

    def test_caddy_and_frontend_dockerfile(self):
        self.assert_plan(["frontend/tests/caddy-config.sh"], {"frontend", "caddy"}, set())
        self.assert_plan(["frontend/Dockerfile"], {"frontend", "caddy"}, {"web_panel"})
        self.assert_plan(["frontend/Caddyfile"], {"frontend", "caddy", "browser"}, {"web_panel"})

    def test_dockerfiles_build_only_affected_image(self):
        for path, service in (("backend/Dockerfile", "core"),
                              ("connectors/max/Dockerfile", "max_bot"),
                              ("connectors/telegram/Dockerfile", "tg_bot")):
            self.assert_plan([path], set(), {service})

    def test_backend_leaf_and_test_only(self):
        self.assert_plan(["backend/app/infrastructure/storage/video_preview.py"], {"backend"}, {"core"})
        self.assert_plan(["backend/tests/test_access_control.py"], {"backend"}, set())
        self.assert_plan(["backend/tests/test_admin_data_backup.py"], {"backup"}, set())
        self.assert_plan(["backend/tests/test_legacy_database_upgrade.py"], {"database"}, set())
        self.assert_plan(["backend/tests/test_board_removal.py"], {"database"}, set())
        self.assert_plan(["backend/tests/fixtures/schema_embedded.py"], {"database"}, set())

    def test_backend_shared_changes(self):
        self.assert_plan(["backend/app/main.py"], {"backend", "browser", "database", "gateway", "backup"}, {"core"})
        self.assert_plan(["backend/app/models.py"], {"backend", "browser", "database", "gateway", "backup"}, {"core"})
        self.assert_plan(["backend/app/migrations/runtime_split.py"], {"backend", "database", "gateway", "backup"}, {"core"})

    def test_connector_changes_and_tests(self):
        self.assert_plan(["connectors/max/adapter.py"], {"gateway"}, {"max_bot"})
        self.assert_plan(["connectors/telegram/adapter.py"], {"gateway"}, {"tg_bot"})
        self.assert_plan(["connectors/common/client.py"], {"gateway"}, {"tg_bot", "max_bot"})
        self.assert_plan(["connectors/tests/test_max_adapter.py"], {"gateway"}, set())

    def test_nats_config_only(self):
        self.assert_plan(["infrastructure/nats/nats.conf"], {"gateway"}, set(), {"nats"})
        self.assert_plan(["infrastructure/telegram-mode.py"], {"gateway"}, set())

    def test_accumulated_changes(self):
        self.assert_plan([CHAT_CSS, "backend/app/models.py", "connectors/max/adapter.py"],
                         {"frontend", "backend", "browser", "database", "gateway", "backup"},
                         {"core", "web_panel", "max_bot"})

    def test_shared_and_unknown_changes_fail_closed(self):
        for path in ("docker-compose.yml", ".dockerignore", "new.cfg"):
            self.assert_plan([path], MANDATORY, set(IMAGES), set(IMAGES) | {"nats"})
        self.assert_plan([".github/workflows/release-ci.yml"], MANDATORY, set(IMAGES), set())

    def test_extended_and_missing_baseline(self):
        self.assertEqual(classify([], full=True)[0], MANDATORY)
        self.assertEqual(classify([], extended=True)[0], set(CHECKS))
        self.assertEqual(browser_mode([], full=True), "full")
        self.assertEqual(browser_mode([], extended=True), "full")
        self.assertEqual(browser_mode([]), "none")

    def test_stylelint_config_migration(self):
        self.assert_plan(["frontend/.stylelintrc.json"], {"frontend"}, set(), set())
        self.assert_plan([".stylelintrc.json"], {"frontend"}, set(), set())
        self.assertEqual(deployment_services([".stylelintrc.json", "frontend/.stylelintrc.json"]), set())

    def test_docs_and_secrets_baseline(self):
        self.assert_plan(["docs/example.md", "README.md", "frontend/src/shared/styles/README.md",
                          ".secrets.baseline"], set(), set())

    def test_extended_checks_selected_only_when_requested_or_relevant(self):
        self.assert_plan([".github/workflows/python-compatibility.yml"], {"python"}, set())
        self.assert_plan(["backend/tests/benchmark_core.py"], {"gateway", "performance"}, set())
        self.assert_plan([".github/workflows/generate-pwa-png.yml"], {"pwa"}, set())
        self.assert_plan(["frontend/scripts/generate_pwa_png.py"], {"pwa"}, set())
        self.assert_plan(["frontend/public/logo-big.png"], {"frontend", "browser", "pwa"}, {"web_panel"})

    def test_ci_only_does_not_restart_services(self):
        self.assertEqual(deployment_services([".github/workflows/release-ci.yml",
                         "infrastructure/changed_components.py", "infrastructure/tests/test_changed_components.py"]), set())
        self.assertEqual(deployment_services(["docker-compose.yml"]), set(IMAGES) | {"nats"})

    def test_diff_failure_and_deleted_paths(self):
        self.assertIsNone(diff_paths("", "head"))
        with patch("infrastructure.changed_components.subprocess.check_output",
                   side_effect=subprocess.CalledProcessError(1, ["git"])):
            self.assertIsNone(diff_paths("base", "head"))
        with patch("infrastructure.changed_components.subprocess.check_output",
                   return_value=b"old/file.py\0new/file.py\0") as call:
            self.assertEqual(diff_paths("base", "head"), ["old/file.py", "new/file.py"])
            self.assertIn("--no-renames", call.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
