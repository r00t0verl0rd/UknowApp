# UknowApp development requirements

## Development principles

These rules apply to all changes, including features, bug fixes, refactoring and cleanup.

- **Modern SolidJS UI:** Always implement frontend interfaces using the latest supported, production-ready SolidJS APIs, compiler capabilities and recommended patterns for the project's installed version. Follow current official SolidJS documentation and migration guidance; never introduce deprecated or removed APIs, legacy patterns, or compatibility shims where modern native alternatives exist (for example, use `class` object/array bindings instead of `classList` in SolidJS 2). Prefer fine-grained reactivity, native primitives and efficient rendering. Keep SolidJS dependencies current through deliberate, tested upgrades; do not introduce experimental APIs or unverified dependency upgrades merely for novelty. Verify compatibility with the installed compiler and run the production build and relevant frontend/browser tests before completion.
- **CSS/SCSS:** Modify the existing rule at its source. Do not append corrective overrides to the end of stylesheets, duplicate selectors to override earlier declarations, or increase specificity merely to hide conflicting styles.
- **Shared UI styles:** Reuse shared components, tokens and rules for controls across screens and breakpoints. Feature styles may place a shared control, but must not redefine its dimensions, colors, borders, typography, focus or interaction states locally. When a shared appearance needs to change, update the shared rule and remove conflicting local overrides from every consumer.
- **Disclosure motion:** Use the shared disclosure panel for expandable cards and lists. Match the calendar’s short size and opacity transitions, respect reduced motion, and keep collapsed controls inert.
- **Keep implementations simple:** Prefer existing components, utilities and direct solutions. Do not introduce redundant wrappers, speculative abstractions, unnecessary layers or parallel implementations of the same behavior.
- **Remove replaced code:** In the same change, remove superseded implementations, unused imports, styles, helpers and obsolete references. Preserve compatibility code only when an actual compatibility requirement exists.
- **Dependencies:** Reuse existing dependencies and standard platform capabilities. Add a dependency only when necessary and justify its cost, including bundle size, runtime overhead and maintenance.
- **Performance:** Minimize network and database requests, polling, timers, repeated computations and reactive updates. Avoid unnecessary renders, duplicate requests and N+1 queries. Clean up subscriptions and timers; use caching or batching where justified without compromising correctness or freshness.
- **Resource constraints:** Design for low-powered servers, slower devices and limited network connections. Consider CPU, memory, database load, bundle size and responsiveness; avoid unnecessary background work and measure material performance changes.
- **Preserve contracts:** Routine cleanup and refactoring must not change API contracts, authorization or access rights, data structures or database schemas, or observable business behavior. Such changes require a separate explicit request and appropriate compatibility, migration and regression checks.
- **Review before completion:** Inspect the diff for duplicate or dead code, unnecessary dependencies, avoidable work and unintended contract changes. Run relevant existing checks and regression tests; report any checks that could not be run.

## Change workflow and quality gates

- **Work directly in `develop`:** For every development task, edit, commit and push to the existing `develop` branch. Do not create new branches (including `feature/*` and `fix/*`) or task pull requests. Synchronize with the latest `develop` before changing code and never force-push or overwrite another contributor's changes. `main` remains a release-only branch; release PRs from `develop` to `main` require a successful **validated** check for the exact revision. Do not bypass the deployment gate.
- Before editing, identify affected user roles, shared components, API/data contracts and relevant existing tests. For bug fixes, reproduce the failure and add a regression test that fails on the old behavior whenever practical. Review the final diff and tests together; do not weaken assertions just to obtain a green run.
- For UI changes, cover both themes, desktop/tablet/mobile, mouse/touch/keyboard, and the affected admin/teacher/student roles. Use real browser interactions on the production build. Check rapid repeated actions, slow or rejected requests, reconnection, focus, layout stability and reduced motion where relevant. The UI must respond immediately to local interactions, preserve unrelated controls, avoid stale response overwrites and avoid a waiting cursor for background saves. Retain real disabled states for unavailable actions.
- Visual changes must be reviewed from the before/after screenshots in CI. An explicitly intended visual change can be approved in the PR description for the exact head revision after reviewing the artifact; never approve an unexplained difference. The next code change invalidates that approval.
- Run the existing targeted checks locally when possible and rely on Release validation for the full selected suite. Run relevant checks before pushing to `develop`; report failed or blocked checks, and correct failures caused by the change. When unrelated checks remain red, only push with the repository owner's explicit instruction after disclosing the failures. Required checks must pass before merging into `main` or deploying; report any remaining uncertainty. Preserve the existing incremental planner, dependency caches, deployment gate, security checks and database protections.
- Prefer the current browser test runtime and standard platform APIs. Do not add production services, background processes, monitoring agents, libraries, or dependencies just for testing. Keep visual artifacts ephemeral and screenshots free of real participant data.

See [development quality workflow](docs/development-quality.md) for the branch and verification procedures.

## Main database portability

All new business modules must work with both SQLite and PostgreSQL. SQLite remains the default Main DB; the dedicated technical Runtime DB remains SQLite by design.

- Register all business tables in Main SQLAlchemy Base.metadata and add a versioned migration when changing existing schema.
- Prefer portable SQLAlchemy expressions and types. Isolate dialect-specific SQL and preserve equivalent business guarantees for both engines.
- Store money in integer minor units and timestamps in UTC. Protect all business invariants with transactions, constraints and concurrency tests. Calendar booking/closing and overlapping lessons, subscription debits and payroll must remain atomic and idempotent on both engines.
- Add database integration tests for new business operations, run on both database engines in Database compatibility CI. Add representative populated data for every new table to the SQLite-to-PostgreSQL transfer tests. Test fresh schema, historical upgrades and migration verification as appropriate.
- Do not silently skip unknown schema or data; do not bypass CI checks. A change is not complete until both engines pass their tests.
- Never switch a live school's database or migrate production data without a separate explicit request and a verified offline backup.

See docs/database-migrations.md for migration and cutover procedures.
