# Release 5B.2 — inactive financial period foundation

Migration 0041 adds only immutable branch-scoped fiscal calendar and period definitions.
It does not create records automatically, modify journals or day closures, grant
permissions, register new API routes, activate locks, or enable any finalisation UI.
Existing daily closing and Release 5A read-only reviews remain unchanged.

The pilot model uses one explicit month-aligned fiscal calendar per tenant and
branch, with the reporting currency recorded on the calendar. Fiscal years are
identified by their starting calendar year. A year contains 12 monthly, four
quarterly and one annual definition. Period dates are derived in UTC date-only
arithmetic from the authoritative local business date; timezone and cutoff remain
the responsibility of the existing business-date service. No date ranges are
independently stored, so two definitions of the same kind cannot overlap for
the same immutable calendar. Different granularities intentionally overlap.

Calendar versions, mid-month/4-4-5 calendars, legal-entity consolidation and
currency changes require a separately designed migration and authorization
workflow. Do not infer calendar settings for existing tenants or use this model
to assume historical financial completeness. No configuration or write endpoint
is provided in this stage.

Future lifecycle (design only): OPEN -> REVIEW -> CLOSED -> REOPENED -> REVIEW.
A transition must be authorised, revision-checked, and atomically committed with
its lock, snapshot and audit event. Reject all other transitions. Do not implement
a standalone status update. Parent-period dependencies, posting guards and
controlled reopening are subsequent releases. No lifecycle state is persisted
or executable in this foundation.

## Verification and deployment

Unit tests cover fiscal boundaries, leap dates, invalid inputs, branch scope and
non-calendar financial years. SQLite migration tests and the disposable PostgreSQL
smoke test cover uniqueness, foreign keys, immutability and RLS. Run all existing
CI workflows on the exact candidate. Review migration 0041 and verify a restored
disposable database before production migration. Existing rows must remain
untouched. No live migration has been run by this change.

Every request checks that the database schema exactly matches the build, so the
order matters: merge and deploy the schema-41 build first, then apply migration
0041 through the owner-approved process the moment that build is live. The gap
lasts seconds. A schema-40 build refuses a schema-41 database, so a rollback must
deploy a build that requires schema 41, not the previous build. Do not edit old
migration files or drop populated financial-period tables during rollback.

The future writer that creates a fiscal year must insert all 17 definitions
(12 monthly, 4 quarterly, 1 annual) in one transaction, and readers must treat a
year as available only when all 17 exist. No writer exists in this stage.
