# Incremental release validation and deployment

The existing Release validation workflow remains the deployment gate. Every push
to main is compared against a successful ancestor of that exact workflow, not
against the previous push. If a valid baseline cannot be located, the full
validation runs. Manual runs and release-check tags always run the full suite.
Secrets scanning remains mandatory even for documentation-only changes.

Only selected jobs and image builds run. BuildKit uses a separate layer cache
for each image. Existing npm and uv caches reuse downloaded dependencies;
fresh hosted runners still need to assemble their local dependency trees.

For main release validation the project frontend job builds once and reuses the
same build and dependency tree for browser tests. A non-empty diff consisting
only of SCSS below `frontend/src/` runs focused layout/browser suites; chat-only
SCSS uses the chat, attachments and mobile suites. Any other change, missing
baseline, or manual release validation retains full applicable browser coverage.
Frontend unit tests, CSS checks and mandatory secret scanning are unchanged.
The Docker image validation still runs independently.


## Pull-based VPS deployment

Git fetch already transfers only missing Git objects. The production/test
systemd script is installed locally at /usr/local/sbin/uknowapp-cd and is not
automatically overwritten by updating this repository.

After checking that the target SHA passed Release validation and after
fast-forwarding the checkout, the script can calculate the runtime candidates:

```bash
python3 infrastructure/changed_components.py --services "$CURRENT" "$TARGET"
```

The result contains only affected services. CI, test and documentation changes
return no runtime candidates. Intersect the result with the site's already
configured service allowlist (do not automatically enable MAX, Telegram or any
optional service). Build only the selected buildable services, use
`docker compose up -d --no-deps --wait` only for selected services, and keep the
existing SQLite backup, error blocking, and health checks. NATS configuration
changes require the existing explicit NATS recreate procedure. Do not remove
volumes, use --no-cache, or pull all images on every update.

The CI baseline and the VPS baseline are intentionally different: CI uses the
last successfully validated ancestor; deployment uses the actually deployed
revision. A server may skip intermediate revisions, but must apply all runtime
changes between its baseline and the selected target.

## Reusing CI images on the VPS

The current image job validates a build with `push: false`; its GitHub Actions
layer cache is not a deployable image. Reusing the exact built image requires a
registry (for example GHCR), immutable per-SHA tags/digests, appropriate CI
publish permission and read-only VPS credentials. The locally installed CD
script must pull the verified digest, handle services whose last successful
image belongs to an earlier revision, and preserve its existing health checks,
rollback and backups. Do not enable this until the server configuration and
registry access have been verified.
