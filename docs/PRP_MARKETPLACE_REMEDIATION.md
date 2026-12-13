# Marketplace remediation | 2026-12-13

Tracking: [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), TD-001. Owner: marketplace engineering; release decisions: coordinator.
Inspected main baseline `88223c7a549339a43bdb9efb39f16d35da77596b`; read AGENTS.md, CLAUDE.md and six registers from `origin/docs/engineering-debt-register-20261213` (93338b6e).
Implementation and tests: [b03d351dc1c08105d838f47485974878f6e7e95f](https://github.com/Xmanuel01/seramet-connect/commit/b03d351dc1c08105d838f47485974878f6e7e95f) on `fix/prp-marketplace-policies` against `fix/prp-0a-0c-stabilisation` at `c72947e767ad89f80851e12f50cf5d96321a64a8`. This evidence file is the only subsequent change at submission. No deployment or merge claimed. This is an isolated supplement, not an edit to the shared registers.

## Findings and evidence

Line references below are to the implementation commit. Route = src/routes/marketplace.tsx; marketplace helpers and their tests are in src/integrations/marketplace/. Local automated evidence is not live certification.

| Register ID | Priority | Decision and implementation | Evidence |
| --- | --- | --- | --- |
| HC-001 (HC001) | High | Order selection and scope changes reset preparation to that connection's parsed default, capped by maximum. Route:135,175; types.ts:188-240. | policies.test.ts compares two stores, clamping and malformed values; policy-service.test.ts verifies independent persisted stores. |
| HC-002 (HC002) | Medium | Store default pause duration and delay are editable and overridable. Legacy fallback: 30 minutes, immediate. Route:135,345,1594. | Policy save/read and idempotency tests; pass-2-integration-engine.test.ts timed pause and supersession. |
| HC-003 (HC003) | Medium | Item/modifier unavailability supports elapsed minutes, next local midnight and manual restoration. Existing connections remain manual until changed. Route:525; operations-view.ts:56. | Invalid durations, Nairobi and New York boundaries; runtime recovery and stale override tests. |
| HC-004 (HC004) | Medium | Custom pause delay and duration; zero delay means immediate. Midnight measured from scheduled start. Seven-day safety horizon per interval, not a provider guarantee. Runtime:999,1338,1346. | DST 23/25-hour days, cross-midnight start, invalid values, horizon rejection, due-only execution and cancellation. |
| HC-005 (HC005) | Medium | Per-store SLA now uses the shared parser (20 minutes only if absent/invalid); editor permits 1-240. Route:286. | Explicit, inherited and malformed thresholds plus persistence. |
| HC-006 (HC006) | Low | Retained 15 s diagnostics/state and 30 s display clock as technical load controls. Route:240; refresh.ts. | Fake timers verify visibility gating, resumption and cleanup of both intervals. |
| HC-007 (HC007) | Low | Retain one-minute integer minimum; default up to 240, maximum up to 480. Policy writes reject invalid combinations. Runtime:740. | Manual acceptance rejects zero, fractional, nonfinite and above-store-limit values before queueing. |
| HC-008 (HC008) | Low | Retain canonical tabs, orderStages and provider progress mapping; these are application states, not tenant text settings. No localization change. | operations-view and order-progress suites, module-access-registry, provider contracts and webhook tests. |
| HC-009 (HC009) | Medium | MarketplaceConnections.tsx uses readiness.ts:10. Receipt-only providers do not imply acceptance. Unsupported steps and simulations do not get success marks. | Pending vs processed matching outbox event, receipt-only, unavailable provider and simulation tests. |
| HC-010 (HC010) | Low | Retain received-date branch-local midnight outside History; no change to financial cutoff rules. Active orders survive rollover. Route:308; operations-view.ts:9. | Same timestamps in Nairobi vs UTC; active vs closed and History. |
| HC-011 (HC011) | Low | Default to one store. Explicit bulk opt-in, named branch/store confirmation and explicit eligible IDs. Reset on scope changes. Route:191,348,533-550; src/lib/seramet-api.ts:769 rejects omitted/empty scope. | availability-scope.ts tested for selection, disabled sync, missing capability, other tenant/branch; runtime rejects ineligible targets. Browser confirmation still needs smoke verification. |

## Persistence and rollback

GET/POST /api/seramet/integrations/marketplace/policy (src/lib/seramet-api.ts:652) uses full authentication, integration-settings permission, configuration write rate limiting and existing configuration invalidation. policy-service.ts:18-118 scopes rows by actor tenant and authorized branch, checks delivery provider, validates six fields and reason, compares payload revision, and batches conditional update plus audit_events. No secret, mapping, menu, status or credential rewrite is requested. Identical retry is a no-op. The editor refreshes authoritative configuration; a settings save is not a provider action.

Existing runtime capabilities, sync flags, permission checks, outbox versions and provider confirmation remain authoritative. A queue response is not proof of external success. Manual availability clients must pass connectionIds; automated runtime paths are unchanged by the API scope check. No schema migration. To back out, use an authorized compatible prior build, review pending timed overrides and restore previous defaults from the audit through authorized settings. Reverting code does not cancel queued provider actions or undo persisted values.

## Local verification

- Isolated npm ci: 483 packages installed, 484 audited, zero reported vulnerabilities. No shared dependency changes.
- `node node_modules/vitest/vitest.mjs run src/integrations/marketplace src/integrations/pass-2-integration-engine.test.ts src/integrations/pass-3-provider-contracts.test.ts src/platform/module-access-registry.test.ts src/lib/seramet-api-uber-webhook.test.ts --maxWorkers=1`: **155 passed, 10 files, 40.06 s**. Node emitted its experimental SQLite warning. SQLite tests cover denied writes, tenant/branch isolation, payload preservation, stale revisions, a concurrent change, identical retry and audit failure rollback.
- `npm run typecheck`: exit 0. `node node_modules/eslint/bin/eslint.js` with the 16 changed TS/TSX paths: exit 0. `git diff --cached --check`: exit 0.
- No result claimed for earlier interrupted whole-repository lint/typecheck processes. Whole-repo lint, full validation/build, PostgreSQL and browser workflows are not certified by the focused checks.

## Remaining handoff

- **PRR-289-marketplace-ui** (medium, pending; marketplace QA): local logic and SQLite tests do not drive a browser. On a disposable authenticated two-store fixture verify order/store/branch changes, reload after save, invalid schedule feedback, cancel/confirm bulk requests and inspect actual target IDs, limited-role access and History at rollover. Record browser evidence before operational sign-off.
- **PRR-289-marketplace-provider** (high, pending; integration owner): provider contracts and test adapter only. No authorized live provider or external mutations exercised. Verify supported sandbox scheduling, delayed confirmation, partial mapping feedback, failure/retry and recovery against redacted diagnostics; KI-003 missing-order report is not reproduced or resolved here.
- **PRR-289-marketplace-persistence** (medium, pending; database/integration owner): disposable SQLite verified, managed PostgreSQL and full HTTP session flow unverified. Exercise save, revision race, audit failure rollback and configuration rehydration on an isolated production-compatible database. Separate setup/relink flow replaces provider payload (src/onboarding/onboarding-service.ts:3684); verify retention on re-link before relying on policy survival across reconfiguration. No onboarding changes in this scope.
- **PRR-289-marketplace-release** (high, pending; coordinator): stacked on open [#290](https://github.com/Xmanuel01/seramet-connect/pull/290), not main. Prior approval is superseded. Check base changes and retarget only after coordination, run fresh required CI on the actual candidate and verify compatible rollback, build identity and schema. Coordinator reported recovery passed on main 88223c7a (328 public tables); that is not verification of this candidate. No #290/#291 merge, production write, workflow dispatch or deployment performed here.

## PR #295 manual-action review follow-up (2026-12-13)

Scope: HC-002/003/004/011, [#289](https://github.com/Xmanuel01/seramet-connect/issues/289). Original review head `09ac9331`; local working tree over coordinator commit `825c161a` at handoff. Marketplace engineering, medium, locally tested; combined commit and CI pending.

- **PRR-289-marketplace-retry** ([4903395495](https://github.com/Xmanuel01/seramet-connect/pull/295#discussion_r4903395495)): a lost response could previously create a second override and provider update. src/routes/marketplace.tsx:500,615 retains the original clock and per-request UUIDs for matching, unresolved actions. src/lib/seramet-api.ts:123,779,873 requires a valid idempotencyKey or Idempotency-Key header on manual availability and store-status POSTs. Existing clients must send a key. In src/integrations/runtime/integration-runtime.ts:989,1114,1448 the tenant/connection-scoped claim binds the payload fingerprint, predecessor and override version. A retry reuses the durable outbox key without resetting the mapping; a missing enqueue can be repaired. Changed payloads and superseded overrides are rejected. The claim records a version binding, not provider success.
- **PRR-289-marketplace-partial** ([4903395496](https://github.com/Xmanuel01/seramet-connect/pull/295#discussion_r4903395496)): earlier store writes could disappear from the response after a later failure. Runtime:1025 now isolates each distinct target and returns its outbox status, REJECTED or UNKNOWN. Mixed acknowledgements return HTTP 207 with ok=false. Route:720 displays counts and named item/store results; ambiguous transport or enqueue outcomes are not described as rolled back. Retry reuses keys for the batch, including the already processed stores. Related [4903395481](https://github.com/Xmanuel01/seramet-connect/pull/295#discussion_r4903395481): runtime:1420,1582,2234 checks enabled provider configuration and adapter definitions before manual updates and dispatch, even if the connection remains active.

Checks: `node node_modules/vitest/vitest.mjs run src/integrations/marketplace src/integrations/pass-2-integration-engine.test.ts src/integrations/pass-3-provider-contracts.test.ts --maxWorkers=2` passed **131 tests in 9 files**, including nine new manual-actions.test.ts tests. Covered HTTP key enforcement and mixed responses with the test runtime, post-dispatch replay, enqueue interruption before/after durable insertion, payload conflict, supersession, missing mappings, duplicate targets and disabled adapter. Repository `npm run typecheck`, ESLint on the five affected TS/TSX files and scoped diff whitespace check passed.

Limits: client retry state is in memory for the mounted route, not persisted across reloads. API retries must preserve the original key and payload; an expired time window can be rejected. This is not an exactly-once guarantee for a provider that loses its own acknowledgement. PRR-289-marketplace-ui/provider/persistence remain applicable: QA should exercise a dropped response in a browser, verify the same request keys/times and per-store results on retry, then confirm outbox uniqueness and adapter delivery on an isolated PostgreSQL/provider sandbox. No production activity.

### PRR-289-marketplace-persistence update | 2026-12-13

Review follow-up for [#295](https://github.com/Xmanuel01/seramet-connect/pull/295), #289 and #292, commits 825c161a and 260cad37. This supersedes the initial local handoff above. No schema change.

- Relinking previously replaced six saved operational settings (reproduced in the onboarding test before the correction). The same store and environment now retain those defaults and credentials-only updates retain routing. Explicitly changing store or environment does not copy those defaults. The focused onboarding regression passed.
- The authenticated HTTP route already invalidates tenant configuration. All three setup-centre request tests passed, including real SQL in disposable embedded PostgreSQL: tenant revision advanced once, subsequent GET saw the change, stale POST returned 409, one audit attributed to the manager, and a deliberately rejected audit rolled back the change. This is not a managed-database or hardware test.
- The worker selection probe missed modifier-only restoration, store reopening and unconfirmed price/ready-time edits without other activity. Updated src/server/workers.ts; sweep-work and pass-2 integration suites passed (85 tests, including the embedded PostgreSQL sweep). Schedule rejection now compares both mapping and outbox state. Counts overlap other suites; do not sum them.
- Remaining release blockers: fresh CI against the revised base, protected release approval, two-store browser acceptance and sandbox provider evidence as above. Confirm an isolated retry produces only one provider operation before enabling live provider activity.

### PRR-289-marketplace-ui update | 2026-12-13

Local Playwright on f93b43b2 plus tests/e2e/marketplace-policy.spec.ts: one passed (57.0 s)
with the repository-pinned Chromium headless shell and disposable local database. Verified
two stores on one branch, invalid preparation input disabling save, separate values,
save and reload, only the local policy POST among integration writes, and HTTP 403
for restricted GET and POST. Included in the pilot runner. The initial launch failed
before app execution because the pinned shell was absent; installed it and reran.
This covers policy editing, not live marketplace delivery, lost-response browser
recovery, cross-branch UI selection, closing at rollover or physical device acceptance.
