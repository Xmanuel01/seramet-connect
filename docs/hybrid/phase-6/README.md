# Hybrid Phase 6 — migration, certification and progressive deployment

Final phase of the Seramet hybrid programme. Release PR: see the pull request that adds this
folder (consolidates Phases 1–6 into `main`).

| Deliverable (directive §15)           | Document                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| 1 Hybrid implementation               | this branch; [architecture](ARCHITECTURE.md)                                        |
| 2 Consolidated release PR             | the PR                                                                              |
| 3 Windows 64-bit installer            | artifact of the PR's "Windows runtime installer" check (unsigned)                   |
| 4 Installation and migration guide    | [onboarding](ONBOARDING.md), [migration](MIGRATION.md)                              |
| 5 Architecture documentation          | [architecture](ARCHITECTURE.md), [operating modes](OPERATING_MODES.md)              |
| 6 Security certification              | [security](SECURITY_CERTIFICATION.md)                                               |
| 7 Financial integrity certification   | [financial integrity](FINANCIAL_INTEGRITY_CERTIFICATION.md)                         |
| 8 Performance and cloud resources     | [performance](PERFORMANCE_REPORT.md)                                                |
| 9 Test results                        | [test results](TEST_RESULTS.md)                                                     |
| 10 Disaster recovery manual           | [disaster recovery](DISASTER_RECOVERY.md)                                           |
| 11 Restaurant onboarding              | [onboarding](ONBOARDING.md)                                                         |
| 12 Deployment and monitoring plan     | [progressive deployment](PROGRESSIVE_DEPLOYMENT.md), [monitoring](MONITORING.md)    |
| 13 Risks and blockers                 | [risks](RISKS_AND_BLOCKERS.md)                                                      |
| 14 Readiness verdict                  | [verdict](READINESS_VERDICT.md): **not ready for production activation**            |
| Follow-up: cashier screens on the hub | [POS on the hub](POS_HUB_ROUTING.md) (blocker R-1, code done, unverified on a till) |

## Verification of Phases 1–5 (directive §1)

| Phase                                       | Checked on this branch                                   | Result |
| ------------------------------------------- | -------------------------------------------------------- | ------ |
| 1 Foundations (rollout policy, status)      | rollout API tests; now also bounded by deployment stages | pass   |
| 2 Cloud events, sync API (0047)             | sync API tests (SQLite); Postgres tests run in CI        | pass   |
| 3 SQLite runtime, offline engine            | runtime, crash, recovery, business-day drills            | pass   |
| 4 Bidirectional sync, reconciliation (0048) | 16 drills incl. 72 h outage, forgery, closed month       | pass   |
| 5 LAN, installer, remote management (0049)  | LAN drills, benchmark; Windows runner smoke in CI        | pass   |

Defects and gaps found and fixed in Phase 6: authority could be taken over data only
count-checked (now verified by content and money); nothing tied enabling offline sales to an
owner's approval (now deployment stages); a large restaurant's download could fail on the
cloud's rate limit (now waits); the opt-in LAN benchmark could not run (no timeout). Gaps found
and not fixed: R-1, R-3, R-5, R-7 ([risks](RISKS_AND_BLOCKERS.md)).
