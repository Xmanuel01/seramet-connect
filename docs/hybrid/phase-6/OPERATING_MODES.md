# Operating modes, transaction authority and failover

## Modes

| Mode                             | Who records sales                          | Certified here by                                                             |
| -------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------- |
| Cloud-only (today, every branch) | Cloud                                      | full existing suite (2,468+ tests) unchanged; DEVELOPMENT stage default       |
| Hybrid, connected                | Hub (authority holder), uploads as it goes | bidirectional drills: offline session replayed once, same records and money   |
| Hybrid, disconnected             | Hub                                        | 72-hour outage drill (3 business days), business-day drill                    |
| Hub or terminal disconnected     | Terminals refuse; hub keeps selling        | LAN drills: hub down → `HUB_UNREACHABLE` → reconnect                          |
| Cloud degraded                   | Hub (if it holds authority) or nobody      | cloud offline during trading tests; client classifies failures                |
| After a power cut                | Hub, after restart                         | SIGKILL during 60 orders: every acknowledged order kept, none partial (Linux) |

## Transaction authority rules (no conflicting writes)

1. Exactly one writer per branch at a time: the cloud, or one hub holding an epoch-numbered
   authority lease (Phase 4, `hybrid_branch_authority`). While a hub holds it, the cloud's own
   write guard refuses writes for that branch (`fences cloud writes while the till holds the
branch`).
2. Authority follows the lease, not connectivity. A till with authority keeps writing locally
   while the cloud is reachable; a till without it never writes locally because the cloud is
   down. Nothing switches silently.
3. A hub may receive authority only when (a) its readiness passes, including the Phase 6
   migration verification, and (b) the branch is at deployment stage PILOT or later, which needs
   the owner's named approval (cloud returns `DEPLOYMENT_STAGE` otherwise), and (c) in a
   production installation, the Phase 3 production guard is lifted for that restaurant.
4. Handing a branch back to the cloud happens only after the hub has uploaded everything.
5. A command whose cloud outcome is uncertain is retried only against the cloud with the same
   idempotency key; it is never re-created locally (`src/lib/hybrid-execution-router.ts`).

## Cloud fallback without duplicate postings

Fallback from hub to cloud is not automatic. If a hub holding authority fails, the branch is
moved back to the cloud with a forced revocation; sales still on the dead hub are uploaded when it
(or its restored backup) returns, and anything that conflicts is held for review, never applied
twice (Phase 4 drills: forced revocation, restored outdated backup, lost acknowledgements).

## Resuming synchronisation

The sync and upload loops back off and retry; when the cloud answers again they resume from the
stored checkpoints. Covered by the outage drills above.

## Not certified here

Physical Windows tills, real printers, a real power cut, real M-Pesa/marketplace confirmations,
and the cashier screens on the hub ([risks](RISKS_AND_BLOCKERS.md)).
