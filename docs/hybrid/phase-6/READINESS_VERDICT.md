# Final production readiness verdict

**Not ready for production activation.** Ready for review and, after approval, for merging as
dormant code and for a SHADOW trial at Mona Swahili Westlands.

## Why

What is proven (automated, on this branch, 2,489+ tests, 0 failures):

- An existing restaurant can be moved onto a hub without recreating anything, and the move is
  proven: counts, keys, records and money equal; history untouched; nothing duplicated; any
  difference blocks the hub from taking sales.
- The hub trades cash sales offline (including kitchen production, refunds, voids, shift close)
  and reconciles every day with the cloud to the shilling, through outages up to 72 hours,
  crashes, lost acknowledgements, restores and closed periods.
- No existing restaurant is affected: every branch is at DEVELOPMENT, authority-bearing
  capabilities and authority leases are refused below PILOT, and PILOT needs the owner's named
  approval.
- No open critical or high security finding.

What blocks controlled production deployment ([risks](RISKS_AND_BLOCKERS.md)):

1. R-1: cashiers cannot use the hub from Seramet's screens yet. Without this, a pilot cannot sell.
2. R-4: no run on a Windows till with a real power cut and real printers.
3. R-9/R-14: migrations 0048–0050 have not been run on Postgres or applied to production.

Not blocking the Mona pilot by owner decision: the unsigned installer (R-2), with the SmartScreen
steps in the [onboarding guide](ONBOARDING.md).

## Allowed next steps (each needs the owner's approval)

| Step                                            | Ready?                                     |
| ----------------------------------------------- | ------------------------------------------ |
| Review and merge the release PR as dormant code | Yes, after review and green CI             |
| Apply migrations 0048–0050 to production        | After a staging run on Postgres (R-9)      |
| Install a hub at Westlands in SHADOW            | After the migrations; needs no screen work |
| PILOT (hub takes Westlands' sales)              | **No**: R-1 and R-4 first                  |
| Other restaurants                               | **No**: also R-2, R-3, R-5, R-8            |
