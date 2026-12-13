# Known issues and evidence

| ID | Status | Description | Evidence / next step |
| --- | --- | --- | --- |
| KI-001 | Candidate validated, not deployed | Historical CI dependency audit, inventory fixture and interrupted menu-import browser failures. | [#289](https://github.com/Xmanuel01/seramet-connect/issues/289), [#290](https://github.com/Xmanuel01/seramet-connect/pull/290); candidate-specific six checks passed on c72947e. Main-based docs PR #291 head 735690b5 failed dependency audit on 13 Dec ([CI run](https://github.com/Xmanuel01/seramet-connect/actions/runs/49084874208)); cross-spawn critical/high and minimatch moderate findings, downstream checks skipped. Resolve using the separately approved stabilisation candidate, then validate exact release SHA. Do not claim production resolution. |
| KI-002 | Production unverified | Marketplace Release 2 merged 2026-11-30, historical build success, current production identity unknown. | [#280](https://github.com/Xmanuel01/seramet-connect/pull/280), [release gate](PRODUCTION_READINESS.md). |
| KI-003 | Reported; needs reproduction | Owner reported marketplace integration/order-entry complexity and prior missing Uber Eats orders/connection. | Reproduce against authorized branch and redacted diagnostics; separate UI discoverability from webhook/connection failures; do not replay live orders. |

Add observed vs expected, reproducible steps, scope, severity, evidence, issue/PR and status. Never mark an issue resolved solely from a merge or a mock.
