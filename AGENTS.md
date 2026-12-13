# UknowApp development requirements

## Main database portability

All new business modules must work with both SQLite and PostgreSQL. SQLite remains the default Main DB; the dedicated technical Runtime DB remains SQLite by design.

- Register all business tables in Main SQLAlchemy Base.metadata and add a versioned migration when changing existing schema.
- Prefer portable SQLAlchemy expressions and types. Isolate dialect-specific SQL and preserve equivalent business guarantees for both engines.
- Store money in integer minor units and timestamps in UTC. Protect all business invariants with transactions, constraints and concurrency tests. Calendar booking/closing and overlapping lessons, subscription debits and payroll must remain atomic and idempotent on both engines.
- Add database integration tests for new business operations, run on both database engines in Database compatibility CI. Add representative populated data for every new table to the SQLite-to-PostgreSQL transfer tests. Test fresh schema, historical upgrades and migration verification as appropriate.
- Do not silently skip unknown schema or data; do not bypass CI checks. A change is not complete until both engines pass their tests.
- Never switch a live school's database or migrate production data without a separate explicit request and a verified offline backup.

See docs/database-migrations.md for migration and cutover procedures.
