# PRP Database Evidence

Date: 2026-12-13 UTC. Project: `qnhqylslyhxjcksuhgyq` (Seramet POS),
authenticated account Manuel. Repository reference:
`88223c7a549339a43bdb9efb39f16d35da77596b`. All diagnostic SQL used explicit
read-only transactions. No live records, credentials or SQL literals are included.

## Observations

| Check                          | Actual result                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Project identity               | ACTIVE_HEALTHY, eu-west-1, PostgreSQL 17.11.0.003                                                                            |
| SQL version / migration ledger | PostgreSQL 17.11; 39 distinct ledger versions; maximum 39                                                                    |
| Working-set index              | Present, valid and ready                                                                                                     |
| Public tables without RLS      | 0                                                                                                                            |
| 08:38:26 sample                | 23 connections / configured maximum 60; 1 active; 0 lock waits; 0 idle-in-transaction; 0 recorded deadlocks                  |
| 08:44:54 sample                | 22 connections; 0 lock waits; 0 idle-in-transaction; 0 invalid/not-ready public indexes                                      |
| Database statistics            | 140,875,443 bytes; 4,490,540 commits; 1,167 rollbacks; 55,525,376 temporary bytes; 99.98% block cache hits; stats_reset NULL |
| Managed health advisor         | No findings returned                                                                                                         |
| Application backup_records     | 0 records; **not evidence of absent managed backups**                                                                        |

These are bounded snapshots. Counter history/reset interval, workload composition,
CPU, disk saturation, connection peaks and application latency percentiles are
not established. Rollbacks are not automatically lost sales; no customer records
were inspected. No 14-hour endurance or availability claim follows from these samples.
Migration ledger values are version/checksum labels, not an independent physical
DDL hash certification. Public-schema restoration is separately verified in
[recovery evidence](PRP_RECOVERY_EVIDENCE.md).

## TD-289-database-advisors

- Discovered: 2026-12-13. Module: PostgreSQL performance/security. Severity: medium
  investigation; high certification dependency. Status: open, not auto-remediated.
  Sources: current Supabase advisor output at 08:44:33 UTC, catalog-only SQL,
  migration `migrations/0036_supabase_hardening.sql`, inspected baseline SHA
  above. Tracking: #289/#292; evidence branch
  `codex/prp-execution-20261213`.
- Observed: 303 unindexed foreign-key advisories in public; 32 unused-index
  advisories; 326 missing-primary-key advisories confined to historical
  `backup_test_tenants_20261126`; Auth connection allocation fixed at 10.
  These are INFO findings, not proven slow queries. No indexes were dropped,
  archival tables modified or blanket indexing migrations introduced.
- Security observations: 328 RLS-enabled/no-policy INFO findings are consistent
  with the existing server-only public-schema deny design. Two mutable-search-path
  warnings affect `json_each(text)` and `json_extract(text,text)`; both are
  SECURITY INVOKER, IMMUTABLE/STRICT and not executable by anon/authenticated.
  Migration 0036 deliberately preserves SQL-function inlining. One warning reports
  disabled Auth leaked-password protection.
- Expected: measured query plans and workload-based indexing, bounded pools,
  controlled function resolution, and verified authentication controls without
  breaking server-only isolation or changing paid plans.
- Attempted: inspected all advisor categories, aggregate database load, RLS,
  invalid indexes and function definitions/permissions. Did not execute costly
  production EXPLAIN ANALYZE or retrieve query texts containing potential PII.
- Blockers: representative disposable workload/query-plan evidence and full
  connection/Worker metrics not yet available; Auth configuration change requires
  verified capability and appropriate account access. The historical archive's
  retention purpose must be established before any schema cleanup.
- Impact: advisor items and point samples cannot certify PRP 1/7 capacity or
  security. Adding every suggested index can increase writes/storage without
  improving the actual workload; setting function search_path can disable inlining.
- Next: correlate hot query IDs with source statements in isolation, validate
  targeted indexes/function qualification under PostgreSQL 16/17, inspect effective
  Auth policy and map ownership/retention for archive tables. No production DDL.
- Acceptance: before/after representative plans and load metrics, no permission
  regression, scoped reviewed changes, confirmed Auth controls and an explicit
  disposition for each advisor group. Review deployment separately.

Provider explanations: [foreign keys](https://supabase.com/docs/guides/database/database-linter?lint=0001_unindexed_foreign_keys),
[unused indexes](https://supabase.com/docs/guides/database/database-linter?lint=0005_unused_index),
[missing primary keys](https://supabase.com/docs/guides/database/database-linter?lint=0004_no_primary_key),
[RLS without policies](https://supabase.com/docs/guides/database/database-linter?lint=0008_rls_enabled_no_policy),
[function search paths](https://supabase.com/docs/guides/database/database-linter?lint=0011_function_search_path_mutable),
[password security](https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection).
