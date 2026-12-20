# SQLite and PostgreSQL compatibility

Migration `0049_hybrid_bidirectional_sync.sql` (numbered 0048 until 20 Dec 2026) is written in the repository's SQLite dialect and
compiled for PostgreSQL by `compileSqliteMigrationForPostgres` like every other migration.
Postgres-only lines (row-level security) are marked `-- POSTGRES_ONLY`.

| Concern                                            | Handling                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| JSON                                               | `json_each(CAST(? AS TEXT))`, `json_extract` — provided on Postgres by the compatibility prelude                               |
| Partial unique index (one ACTIVE epoch per branch) | supported by both                                                                                                              |
| Atomic guard in the commit                         | a `CASE` guard in the `mutation_commits` insert of the same batch; Postgres batches run SERIALIZABLE in the production adapter |
| Integer types, timestamps                          | ISO text, integers; same as earlier migrations                                                                                 |
| Schema version                                     | 48 in `schema-version.ts`, scripts and fixtures                                                                                |

Tested on both:

- SQLite (D1 test adapter): every Phase 4 integration test (cloud side) and the till (node:sqlite).
- PostgreSQL (PGlite, compiled migrations, production adapter): "Phase 4: fences cloud writers
  while a till holds the branch" — grant with compare-and-set, refusal of a stale grant, cloud
  write fenced with no event written, holder write allowed, stale epoch refused, write allowed
  after the branch returns to CLOUD.

Not run against PostgreSQL in Phase 4: the full ingestion path (`hybrid-ingestion.ts`) and the
operations store queries. They use only constructs the compiler already supports, but this is
not proven by a test (L-5). The live Supabase database was not changed.
