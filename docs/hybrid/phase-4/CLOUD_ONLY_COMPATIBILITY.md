# Existing cloud-only compatibility

**Nothing changes for a restaurant that does not use a hybrid till.**

| Change                             | Effect on cloud-only restaurants                                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migration 0048                     | additive tables and nullable/defaulted columns on `sync_devices`; no existing data rewritten                                                                           |
| Writer guard in `commitMutation`   | computed only when the restaurant has hybrid event capture on (`event_capture = 1`), which no production restaurant has; otherwise the commit statements are unchanged |
| Replay context in `commitMutation` | only when a caller passes one (ingestion); normal requests run as before                                                                                               |
| `closeBusinessDay` pre-check       | queries only devices with an authority epoch in that branch; none exist for cloud-only branches, so the result is empty                                                |
| New API routes                     | under the hybrid sync path, gated by `HYBRID_INGEST_ENABLED` (unset → off) and the tenant rollout policy (no rules → off)                                              |
| Till changes                       | only in the local runtime, which no restaurant runs                                                                                                                    |

Evidence: the full repository suite passes on this branch (see [certification](CERTIFICATION.md)),
including the finance, POS concurrency and closing tests that exercise `commitMutation` and
`closeBusinessDay` without hybrid capture. Printing is unchanged: the Phase 3 local print
service and the cloud print bridge were not modified, and their tests pass.
