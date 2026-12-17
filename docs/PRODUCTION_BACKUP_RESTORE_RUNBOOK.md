# Production Backup And Restore Runbook

## Policy inputs

Record owner, retention, encryption, region, RPO, RTO and legal hold policy per environment. Git is
not a data backup. PostgreSQL, R2, configuration metadata and managed secrets require separate
recovery plans.

## Backup

1. Verify automated Supabase PostgreSQL backups and, where required, point-in-time recovery.
2. Create an encrypted logical export before schema releases and major imports.
3. Enable appropriate R2 object versioning/lifecycle or an approved replicated export procedure.
4. Export non-secret Seramet configuration and retain the schema/build identifiers.
5. Record a `backup_records` entry only after the external backup operation succeeds.

## Restore rehearsal

1. Restore into an isolated recovery project, never over production.
2. Apply no newer application build until the restored schema is identified.
3. Validate schema version, tenant counts, order/payment/inventory totals, balanced journals, object
   metadata and sampled R2 checksums.
4. Run tenant-isolation and authentication smoke tests.
5. Measure recovery point and elapsed recovery time against approved objectives.
6. Mark the backup verified only after sign-off; attach the external evidence reference without
   storing credentials.

## Failure handling

If verification fails, keep the tenant go-live state blocked, preserve the failed attempt, correct the
backup pipeline and repeat with a new recovery environment. Never mark a checklist item complete
from a provider dashboard screenshot alone.

## Live facts, read-only, 2026-12-13

Read through the Supabase project "Seramet POS" (`qnhqylslyhxjcksuhgyq`, PostgreSQL 17.11) with
read-only queries only. These are a dated snapshot, not proof of recoverability.

- 39 migrations applied (`schema_migrations` max 39), matching source before migration 0040.
- Database size about 134 MB; 328 tables in `public`.
- Schema `backup_test_tenants_20261126` (about 13 MB) existed with no USAGE for `anon`,
  `authenticated` or `service_role`. On the owner's instruction it was dropped from production on
  2026-12-14 (PRR-AUDIT-BACKUP-SCHEMA); restore verification should not expect it.
- Roles `seramet_production_backup` and `seramet_runtime` exist with LOGIN and BYPASSRLS.
- Not readable over SQL and therefore **unverified**: the Supabase plan's daily backup recovery
  points, point-in-time recovery, and R2 versioning on `seramet-production-objects`. Read them in
  the Supabase and Cloudflare dashboards and record the result here with the date.

## Restore rehearsal plan

The owner runs this on his own accounts. Nothing in it touches production data; the only
production action is reading a backup or export.

1. **Target.** Create a separate Supabase project (or a local PostgreSQL 17) named for the
   rehearsal date, in the same region. Never restore over `qnhqylslyhxjcksuhgyq`.
2. **Source.** Use the newest Supabase recovery point (or PITR timestamp) or the newest encrypted
   logical export described in [PRODUCTION_RECOVERY.md](PRODUCTION_RECOVERY.md). Record its time:
   that is the recovery point.
3. **Start the clock** when the restore begins; stop it when step 6 passes. That is the measured
   recovery time.
4. **Identify the schema** before any application build points at it:
   `SELECT max(version) FROM schema_migrations;` must equal the version the restored build expects.
5. **Reconcile** against the same queries run read-only on production at the recovery point (or
   against the export's manifest). Every row must match.

   ```sql
   -- Row counts per restaurant
   SELECT t.id, (SELECT count(*) FROM orders o WHERE o.tenant_id=t.id) AS orders,
          (SELECT count(*) FROM payment_transactions p WHERE p.tenant_id=t.id) AS payments,
          (SELECT count(*) FROM journal_entries j WHERE j.tenant_id=t.id) AS journals,
          (SELECT count(*) FROM inventory_movements m WHERE m.tenant_id=t.id) AS movements
   FROM tenants t ORDER BY t.id;

   -- Money totals per restaurant and currency
   SELECT tenant_id, currency, sum(total_minor) FROM orders GROUP BY 1,2 ORDER BY 1,2;
   SELECT tenant_id, currency, direction, status, sum(amount_minor)
   FROM payment_transactions GROUP BY 1,2,3,4 ORDER BY 1,2,3,4;

   -- Every journal balances (expect zero rows)
   SELECT tenant_id, journal_entry_id
   FROM journal_lines GROUP BY 1,2
   HAVING sum(debit_minor) <> sum(credit_minor);

   -- Stock position per item (compare with production)
   SELECT tenant_id, warehouse_id, item_id, sum(quantity_minor)
   FROM inventory_movements GROUP BY 1,2,3 ORDER BY 1,2,3;
   ```

6. **Smoke test** a build pointed at the restored database, in an isolated environment with test
   providers only: sign in, open each branch, read order history, run
   `npx vitest run src/server/pass-5-production-foundation.test.ts -t "isolates two restaurants"`
   against the same build, and confirm no live provider credentials are present.
7. **Objects.** For a sample of 20 `stored_objects` rows, confirm the R2 object
   exists and its checksum matches.
8. **Record** in #289: recovery point, measured recovery time, reconciliation result, who signed
   off. Only then insert a `backup_records` row with status `VERIFIED`. Delete the rehearsal
   project afterwards; it holds customer data.

Targets to agree before the first rehearsal (owner decision, not set here): recovery point
objective and recovery time objective per environment.
