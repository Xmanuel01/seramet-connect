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
