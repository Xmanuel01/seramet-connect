# Seramet engineering agent instructions

Applies to the whole repository. Read the closest nested instructions too. Claude Code and Codex share this policy.

Before any implementation, read [engineering roadmap](docs/IMPLEMENTATION_ROADMAP.md), [hardcoding register](docs/HARDCODED_FEATURES.md), [technical debt](docs/TECHNICAL_DEBT.md), [known issues](docs/KNOWN_ISSUES.md), and [release gate](docs/PRODUCTION_READINESS.md). Consult [architecture](docs/ARCHITECTURE.md) and linked existing runbooks for affected boundaries.

- Inspect real source, existing configuration and schema before changing behavior. Do not duplicate existing mechanisms.
- Never introduce tenant-specific business assumptions, fake successful integrations, dummy production data or nonfunctional controls. Distinguish legitimate technical constants and safety invariants from configurable business policy.
- Use authoritative server-side, tenant/branch-scoped configuration; enforce permissions, validation, audit and idempotency. Preserve financial and inventory integrity and provider capability restrictions.
- Record newly verified findings with unique IDs, file/line, inspected SHA, impact, priority, owner/issue, remediation and acceptance tests. Mark hypotheses and uninspected areas explicitly. Update registers in the implementing PR; never mark fixed without evidence.
- Use isolated branches and scoped PRs; do not silently include unrelated changes. Run targeted and required repository validation, and link exact-candidate results. Do not disable failing checks.
- Production promotion requires explicit owner authorization for the exact candidate under existing release controls, verified live build/schema compatibility and rollback evidence. Never bypass safeguards or reuse expired approvals. Do not test synthetic financial transactions on production.
- Never commit secrets, customer data, or generated deployment credentials. Do not change production infrastructure unless authorized.

## Mandatory unresolved-work handoff

Whenever an agent encounters any issue it cannot safely or completely resolve in the current task, it must record it in the appropriate Markdown file under docs/ before concluding, even if the issue is outside the assigned scope, requires another agent, lacks access/permissions, is blocked by external services, has failed tests, or needs an owner decision. A chat response or GitHub issue alone is not sufficient.

- HARDCODED_FEATURES.md: hardcoded business rules, mock behavior and static configuration.
- KNOWN_ISSUES.md: bugs, regressions, broken or incomplete functionality, reproduction and failed tests.
- TECHNICAL_DEBT.md: architectural weaknesses, workarounds, maintenance and security debt.
- PRODUCTION_READINESS.md: deployment, environment access, release gates, backup, rollback and operational verification blockers.
- IMPLEMENTATION_ROADMAP.md: deferred implementation and follow-up audit work.
- ARCHITECTURE.md: unresolved architecture decisions and boundary questions, with links to the corresponding debt or roadmap entry.

Search for an existing entry first and update it rather than creating duplicates. Preserve existing IDs. For new findings during concurrent work, reserve an issue number in the shared GitHub tracker and use CATEGORY-ISSUE_NUMBER (append a unique descriptive suffix for distinct findings in that issue); check for collisions against the latest target branch before merging. Do not independently allocate the next numeric ID in parallel. Record a stable ID, date, affected module, severity, status, source/commit or log reference, what was attempted, exact blocker, operational impact, next actionable step, prerequisites/owner decision, and acceptance evidence required. Link related issues or PRs. Redact secrets and personal data; distinguish verified facts from hypotheses. Never claim a fix or deployment without evidence.

Commit the documentation on the appropriate authorized branch and include it in the task PR or a separate documentation-only PR if needed. Do not bypass branch protection or release controls. If repository write access itself is unavailable, provide the exact proposed Markdown entry and destination path in the handoff, explicitly state that it has not been persisted, and record it once access is restored during a subsequent authorized task. Report the entry ID, file path and commit/PR link in the final task summary.

Read README.md for local commands. Existing release controls and runbooks remain authoritative; this file does not authorize deployment.
