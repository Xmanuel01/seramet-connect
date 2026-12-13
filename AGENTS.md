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

Read README.md for local commands. Existing release controls and runbooks remain authoritative; this file does not authorize deployment.
