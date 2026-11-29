# Controlled Solo-Developer Release Policy

The owner approved this policy on 27 October 2026. It replaces the requirement
for a second person's GitHub review; it does not pretend an AI report is an
independent human approval.

Main retains strict current-commit GitHub Actions checks (`validate`,
`postgres-crm`, `postgres-recovery-fixture`), administrator enforcement,
conversation resolution, and bans on force-push/deletion. It additionally
requires `owner-approved-production-candidate`, an explicit owner approval of
the exact tested commit for production promotion, except the standing presentation
authorization described below. A new push has no approval
status and cannot reuse an old commit's approval.

## Standing authorization for narrowly scoped presentation changes

The owner authorized a limited automatic approval path on 29 November 2026.
This policy amendment requires its own exact-commit owner approval and
successful CI before activation on main. Until it is merged, the existing
manual release procedure remains authoritative.

The trusted default-branch workflow `low-risk-ui-release.yml` may publish
the existing required production-candidate status on the exact tested head of
an open, non-draft, same-repository PR authored by the owner. The status
description identifies standing policy authorization, not a human review.
Ordinary PR CI remains read-only and cannot publish this status. The privileged
workflow never checks out or executes candidate code, installs candidate
dependencies, or consumes candidate artifacts.

Initially only literal presentation attribute replacements in the dashboard
route and simple CSS custom-property value replacements qualify. Dashboard
changes are confirmed with the TypeScript parser (installed from the default
branch lockfile with install scripts disabled): only string values of real
`className`, `title`, `sub` or `aria-label` JSX attributes may differ, so
lookalike text in strings, template literals, comments or JSX children is
denied. An incomplete diff or check inventory, a rename, an added/deleted file,
an executable change, a source that does not parse, or a missing, pending or
failing check denies automated authorization. The three core checks plus the
browser (`two-terminal`) and certification-contract checks, whose workflows
always run for the allowlisted paths, must all be present and successful at
the current candidate SHA.

The gate re-evaluates on every start and completion of a watched workflow. A
failed, cancelled or restarted run, or a PR that no longer qualifies, replaces
a standing authorization with a failing status until a fresh successful
evaluation. It never alters an explicit owner approval. GitHub API rate limits,
server errors and timeouts are retried a bounded number of times (four
attempts, at most 30 seconds between them) before the gate fails closed.
Main remains protected by strict current checks, conversation resolution,
administrator enforcement, and bans on force pushes and deletions.

Any financial calculation, navigation permission, integration, database,
security, backend, shared component or release-policy change stays on the
explicit owner-approval path. Expand the allowlist only by an independently
approved policy amendment. This classification is intentionally conservative;
it is not a claim that every presentation change is harmless.

The operator can merge qualifying PRs after status issuance, normal review and
visual verification without a fresh owner comment. The workflow does not
itself merge or deploy, or issue staging authorization. If a PR was draft when
its checks completed, mark it ready and rerun a monitored check. If authorization
cannot be obtained, use the existing manual procedure, never disable a gate.

Staging approval is a separate scope. It cannot create the production approval
status. Because the existing Cloudflare connection may publish main, approving
staging work is not authorization to merge main. No merge or production
promotion is authorized by merely adopting this policy.

`scripts/solo-release-approval.mjs` verifies an unedited, recent owner comment on
the intended PR, exact head SHA, action, current successful core checks from
GitHub Actions, and completion without failure of the other reported checks.
The owner must explicitly approve the final SHA before an operator records the
comment. No comment or successful production status may be fabricated from a
general request to continue working.

Comment format (replace all placeholder values):

```text
SERAMET_SOLO_RELEASE_APPROVAL_V1
{"commit":"EXACT_40_CHARACTER_SHA","pull_request":156,"scope":"staging","expires_at":"OWNER_APPROVED_UTC_EXPIRY","nonce":"FRESH_UUID_V4"}
```

Verify with `node scripts/solo-release-approval.mjs --pr 156 --comment-id ID
--sha SHA --scope staging`. Only a separate `production-promotion` approval may
use `--publish-production-status`. The two-hour window limits issuing the
approval status; GitHub commit statuses do not expire automatically. Revalidate
the approval before any operator-controlled merge or deployment.

This is an owner-controlled workflow, not two-person separation of duties.
The repository currently has only the owner as a writer, workflow credentials
default to read-only, and ordinary candidate CI does not receive permission to publish this status. The separate trusted presentation gate is the narrowly scoped exception.
Reassess status-publishing permissions before adding collaborators or granting
automation write access. An owner/admin credential remains a high-trust secret.

Staging backup/restore may run on the release candidate only when dispatched by
the owner, rerun by the owner, and matching the protected staging approved-SHA
variable. The existing backup encryption, trust-root, isolated restore and
no-replay controls remain mandatory. No passing CI or approval erases unresolved
financial, queue, recovery or acceptance defects.

The following read-only expansion is proposed in the changed scanner candidate;
it requires explicit owner acceptance of that exact commit and object-recovery
scope before dispatch. Expanded recovery on `codex/scanner-production-release` may use the
owner's exact `approved_recovery_sha` and explicit Auth/database consent before
advancing the protected staging deployment SHA. It retains the owner-only
dispatch/rerun, pinned TLS, escrowed encryption and fixed isolated-PostgreSQL
restore fences. Referenced R2 files require additional explicit object-backup
consent, the exact staging account/bucket, bounded hash-checked encrypted copies,
and independent recovery into isolated memory. No remote object restore,
object-version rewrite, file parsing or job replay is performed. A failed or
incomplete object copy cannot certify recovery. This is not deployment approval:
the exact staging owner comment and protected deployment-SHA match are still
mandatory before infrastructure changes. Production release variables are not
changed by this read-only drill.

For this incident, the existing staging deployment workflow has an explicit
`maintenance_only` option. It requires the exact staging owner-comment approval
and every backup, backlog, Data API and health gate. It updates only the existing
primary Worker. Scanner/container creation, provider-secret writes, origin
credential changes and database migrations do not run in that mode. Existing
secrets and resource identities are retained, and unscanned imports stay denied.
This is not approval to activate delivery providers or a paid scanning service.
