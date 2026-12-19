# Frontend execution routing

`src/lib/hybrid-execution-router.ts` (pure functions, unit-tested in
`src/local-runtime/local-runtime.unit.test.ts`). **Status: rules implemented and tested; not yet
called by the POS screens.** Today every screen keeps calling the cloud exactly as before, which
is the CLOUD_ONLY mode below. Wiring the screens is a Phase 4 item, because switching a live
restaurant's writes to the till must wait for upload and conflict handling.

## Modes

| Mode                | When                                                                                          | Where requests go                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| CLOUD_ONLY          | No runtime, local execution not released for the restaurant, or authority not LOCAL_AUTHORITY | Cloud, as today                                                                                |
| HYBRID_CONNECTED    | Runtime holds LOCAL_AUTHORITY, cloud reachable                                                | Eligible commands and branch reads to the till; other reads to the cloud; other writes refused |
| HYBRID_DISCONNECTED | Runtime holds LOCAL_AUTHORITY, cloud unreachable                                              | Same as connected; the till keeps trading                                                      |
| RECOVERY            | Runtime holds authority but does not answer, or its database failed                           | Everything refused with a clear message until the runtime is restarted                         |

## Rules

- **Authority decides, not connectivity.** A lost internet connection never moves writes from
  the cloud to the till, and a restored one never moves them back. Only an explicit, audited
  authority change does.
- **Same contracts.** Local paths mirror the cloud ones: `transactions/mutate`, `transactions`,
  `menu/catalog`. Screens send the same bodies.
- **Uncertain commands go back where they were sent.** `retryTarget` returns the original target
  for PENDING or UNCERTAIN commands, with the same idempotency key, so that backend's idempotency
  record answers. An uncertain cloud transaction is never re-created locally.
- **Failures are classified** (`classifyFailure`): INTERNET_UNAVAILABLE, CLOUD_UNAVAILABLE,
  LOCAL_RUNTIME_UNAVAILABLE, BUSINESS_REFUSAL, AUTHENTICATION, CONFLICT, UNKNOWN. A 4xx refusal is
  never treated as a lost connection.
- **Connectivity snapshot** inputs: browser online flag, cloud API, local runtime, local
  database, authority, payment providers, printers, sync state, and whether the cloud's hybrid
  status releases local execution for this restaurant (Phase 1 rollout policy).

## Asset caching

The runtime can serve static files (`staticDirectory`) next to its API, the foundation for
hosting the POS's built assets on the till. The POS is a server-rendered TanStack Start
application; serving its shell offline needs a client-only build or a service worker, which is
not done in Phase 3 (see limitations). Business data is never kept in browser storage as the
record: the till's SQLite database is the record.
