# Engineering technical debt

Verified/open or evidence-pending items as of 2026-12-13. Do not infer defects from ordinary initial UI state or numerical unit conversion.

| ID | Priority | Status | Debt and evidence | Acceptance |
| --- | --- | --- | --- | --- |
| TD-001 | High | Open | Marketplace UI defaults diverge from or are not surfaced through existing connection policy; HC-001–005. | Reuse scoped configuration; regression tests for multiple tenants/stores. |
| TD-002 | High | Candidate validated, not merged | Dependency remediation, rolling inventory fixture and menu import recovery in [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); six workflow conclusions success for c72947e767ad89f80851e12f50cf5d96321a64a8 observed in prior inspection. | Independently approve exact candidate, review diff, preserve checks, verify release separately. |
| TD-003 | High | Open | Existing production architecture/checklist/audit documents refer to schema 16; [schema-version.ts](../src/server/database/schema-version.ts) at baseline declares 39 (40 on branch `hardening/production-audit-20261213`, pending production migration). | Update dated claims or clearly mark historical; link authoritative migration manifest, verified live schema and runbook. |
| TD-004 | High | Evidence pending | Release identity, rollback artifact and live resource/backup evidence outstanding in [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). | Record current deployed SHA, compatible rollback, backup proof and bounded health verification. |
| TD-005 | High | Deferred by owner | Staging recovery waived for pilot in #289, not certified. | Record residual risk; use disposable CI and read-only production checks; restore isolated staging before broader rollout when approved. |
| TD-006 | Medium | Review | POS guest count derives from customer display text in [pos.tsx L534](../src/routes/pos.tsx#L534). | Trace authoritative guest-count data; if display parsing is relied on, replace with structured value and migration/compatibility tests. |
| TD-007 | High | Review | Production audit 2026-12-13: 21 foreign keys had no leading index (live advisor, ranked by rows/writes/seq scans). Migration 0040 on branch `hardening/production-audit-20261213` adds them; schema version 40. | Owner approves; migration applied to production; health reports `schemaVersion` 40 with no issues; advisor list shrinks accordingly. |
| TD-008 | Medium | Accepted with mitigation | Supabase advisor `function_search_path_mutable` on `public.json_extract`/`public.json_each`. Pinning `search_path` blocks SQL-function inlining (see 0036). Built-ins are now `pg_catalog`-qualified; not SECURITY DEFINER; no anon/authenticated EXECUTE. | Re-check advisor after the next migration run; revisit only if the functions gain privileges. |
| TD-009 | Medium | Open | Production cron trigger is not declared in source (`cloudflareBuildConfig` has no `triggers`; only wrangler.example.jsonc shows `*/1 * * * *`). See [SCHEDULED_WORK.md](SCHEDULED_WORK.md). | Owner confirms live trigger in Cloudflare; decide whether to declare it in `cloudflareBuildConfig` with a test. |

No production fixes or schema changes are authorized by this document. Use the hardcoding register for fixed settings and known-issues register for observed behavior.

2026-12-13 update (#289/#292): TD-002 reopened following the [KI-001 review](KNOWN_ISSUES.md).
TD-003/004: [database diagnostics and TD-289-database-advisors](PRP_DATABASE_EVIDENCE.md),
[active version and resource evidence](PRP_CLOUDFLARE_EVIDENCE.md) and
[recovery coverage](PRP_RECOVERY_EVIDENCE.md) supersede historical environment claims.
Do not remove database indexes based only on cumulative usage counters.

TD-001: see [HC-001 through HC-011](HARDCODED_FEATURES.md), candidate #295.
The two-store Playwright regression passed locally (57 s); the new runner and
test are included at 07d47a31cefdd5f583d217546d03c1e0169311ad. No operational
sign-off inferred. Retry identity survives a dropped response on the mounted
route but not a full browser restart. Before provider acceptance verify a lost
acknowledgement against sandbox state and reconcile before issuing a new action.
