# Mona Swahili Restaurant: pilot decision

2026-12-13 UTC, [#289](https://github.com/Xmanuel01/seramet-connect/issues/289)
and [#292](https://github.com/Xmanuel01/seramet-connect/issues/292).
**NO-GO for pilot launch.** Evidence relates to main
`88223c7a549339a43bdb9efb39f16d35da77596b` unless stated otherwise.

| Phase  | Status           | Evidence or outstanding acceptance                                                                                                                                                                                                   |
| ------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0A-C   | Merged, not live | [KI-001](KNOWN_ISSUES.md); #290 merged at 268fb9e4, post-merge CI passed. #291 refreshed, approval pending. [R2 blocks deployment](PRP_CLOUDFLARE_EVIDENCE.md).                                                                      |
| 0D     | Waived           | No staging activation or pass claimed                                                                                                                                                                                                |
| 0E     | Partial          | [Recovery](PRP_RECOVERY_EVIDENCE.md) passed for public schema only                                                                                                                                                                   |
| 0F / 1 | Partial          | [Worker](PRP_CLOUDFLARE_EVIDENCE.md) and [DB](PRP_DATABASE_EVIDENCE.md) identity confirmed; rollback and sustained metrics pending                                                                                                   |
| 2 / 3  | Blocked          | [#293](https://github.com/Xmanuel01/seramet-connect/pull/293) 8adb109d rejects missing cash prerequisites. Local regression and reported checks passed, not integrated. Verify complete journal, duplicate and stock reconciliation. |
| 4      | Pending          | Existing Release 5B: verify scoped close/reopen, cutoff, reports, drawer and journal reconciliation; separate fiscal branches not integrated                                                                                         |
| 5      | Blocked          | #293 guards altered offline retry commands, not on main. Verify complete replay across terminals and reconnects.                                                                                                                     |
| 6      | Pending          | Marketplace baseline present; [#295](https://github.com/Xmanuel01/seramet-connect/pull/295) candidate only. Authorized UI, provider acknowledgements and physical device acceptance pending.                                         |
| 7      | Partial          | [Advisors](PRP_DATABASE_EVIDENCE.md); fresh audit, permission and bundle gates required                                                                                                                                              |
| 8      | Partial          | Point queue checks are not end-to-end alerts or failover                                                                                                                                                                             |
| 9      | Not certified    | No completed 14-hour continuous run with closing reconciliation                                                                                                                                                                      |
| 10     | NO-GO            | No approved final release SHA or complete post-release evidence                                                                                                                                                                      |
| 11     | Prepared only    | Separate owner authorization required for live acceptance                                                                                                                                                                            |

## PRR-289-pilot-acceptance

Discovered 2026-12-13; high, blocked. Source: baseline above,
`docs/PILOT_STAFF_READINESS.md`, `docs/PRODUCTION_MONITORING_RUNBOOK.md`,
`tests/e2e/pos-session-soak.spec.ts`; related #290/#291 and marketplace corrections.
Reviewed existing short soak, health probes and recovery. These cannot exclude
missed preparation, unrecorded cash or duplicate replay throughout a real shift.
Missing: exact candidate, continuous disposable workload, alert delivery evidence,
real hardware, named on-call roster and authorized operator session. Next: complete
the following with finance, engineering and shift lead sign-off; attach timestamps,
SHA, redacted results and incidents. No synthetic live transactions.

### Endurance gate

Use a disposable database and at least four terminals for 14 real hours,
1,000 completed sales, 150 orders/hour peak and 5x checkout initiation burst.
Application p95 below 500ms, p99 below 1.5s excluding provider/human waits;
normal HTTP 5xx below 0.5%; sustained/peak DB connections below 70/90%;
queue p95 below 30s and max below 120s. Zero deadlocks, missing orders,
duplicate financial entries, unresolved offline commands at close and unexplained
differences in sales, payments, VAT, discounts, refunds, stock, drawers or journals.
Retain hourly counts, latencies, disruptions, elapsed time and end-state evidence.
Do not substitute accelerated fixtures or repeated fresh databases.

### Staff acceptance and fallback

Name shift lead, technical on-call and finance approver. Confirm contacts, access,
branch/date, float, network, enrolment, bridge, paper and station routing.

- Waitstaff: hold, resume, amend and dispatch once; verify table, notes and handoff.
- Kitchen/bar: compare KDS against station tickets, cancellations and marked reprints.
- Cashier: verify invoice, split/partial balance, receipt, reference and drawer.
- Rider/dispatch: match rider, fee and custody; reconcile collected cash.
- Marketplace: verify store, provider acknowledgements, timers, history and settlement.
- Supervisor: verify permission denials, handover, open orders and offline queues.
- Finance: reconcile against immutable closing report; require authority and reason for reopening.

Follow [incident response](PRODUCTION_INCIDENT_RESPONSE.md). For duplicate/missing
payments or cross-tenant exposure stop affected writes and immediately call the
shift lead, engineering and finance. Preserve drafts and queues; use uniquely
numbered manual tickets under supervisor custody. Check the station before a
marked reprint. Reconcile individually against authoritative orders and provider
references; never blindly replay, clear storage or overwrite journals. Monitor
readiness, Worker errors, queue age/DLQ, ingestion, replay, payments and backup
freshness at opening, during service and before close. Do not close with
unresolved offline commands or unexplained financial differences.
