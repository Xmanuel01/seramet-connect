# Phase 5 integration requirements

In dependency order. Nothing here is implemented in Phase 4.

1. **Windows certification** of the runtime on real till hardware (8 GB RAM): service host,
   ACLs, DPAPI-protected credential, spooler and USB printing, power-loss drills, and the Phase 4
   benchmarks repeated there (L-1).
2. **POS wiring**: route eligible POS actions to the local runtime, offline application shell,
   visible mode and freshness indicator (L-2).
3. **Manager screens** for authority grant/handover/forced revoke, conflicts (retry/dismiss with
   reason), payment-reference decisions and branch status, reusing the Phase 4 APIs (L-3).
4. **PostgreSQL certification** of the full ingestion path on staging (compiled migration 0048,
   production adapter, Hyperdrive), and measurement of Supabase CPU, connections, egress and
   Worker CPU under a realistic upload (L-5, benchmarks).
5. **Full business-day certification** including marketplace orders from a provider sandbox,
   M-Pesa STK callbacks, rider settlements, production records, printing and daily closing
   through the UI, with a 24 h and a 72 h outage on the Windows till (L-7, L-8, L-9).
6. **eTIMS** submission after upload for documents issued offline (L-17).
7. **Retention** for ingestion records, inbox and uploaded outbound rows (L-12), and bounded
   reconciliation queries (L-6).
8. **Installer and update channel** (signed), then lift the `production` guard (L-4) per
   restaurant, only with the owner's explicit approval.

Interfaces Phase 5 builds on: `/api/seramet/hybrid/sync/v1/` device routes and admin routes
([ingestion spec](EVENT_INGESTION_SPECIFICATION.md)); local runtime routes `POST sync/upload`,
`POST reconciliation`, `GET diagnostics`; rollout capability `cloud-ingest`; platform switch
`HYBRID_INGEST_ENABLED`.
