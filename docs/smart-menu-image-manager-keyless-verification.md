# Keyless menu image sourcing and shared catalogue

Date: 2026-11-28. Branch: `codex/smart-menu-image-manager`.
Revision base: `5dba5655`. This revision is local only; production records, secrets,
bindings and release approvals were not changed.

## Implementation

- Openverse is the default primary provider, with anonymous requests, optional
  server-only bearer authentication, commercial/modification filters and creator,
  original-source and licence metadata. Commons is the default fallback.
- Pexels is disabled regardless of whether an old key exists. Unsplash and AI are
  disabled and cannot be enabled by the implementation. No new dependencies,
  subscriptions or infrastructure were introduced.
- Platform administrators can persist enablement and priority in Image Manager.
  Both the existing platform permission and administrator allowlist are required.
  Business owners without that platform authorization cannot change providers.
- Openverse candidates currently require a Wikimedia original-source verifier.
  Approval rechecks original-file identity and exact licence, obtains current creator
  metadata, and downloads the source's resized derivatives. Unsupported original
  hosts, NC/ND/ShareAlike/unclear licences and unsuitable labelled media are excluded.
- Automatic search consults the shared approved catalogue before external APIs.
  Existing licensed photographs can be approved by another business without another
  search or file download. Tenant assignments/history remain isolated. Selecting a
  specific provider explicitly searches for alternatives.
- Private uploads and Pexels photos never enter the cross-business catalogue. Only
  verified external candidate metadata is shared; restaurant queries and employee
  information are not exposed. A catalogue-only public asset route preserves object
  identity/hash validation and does not expose tenant object identifiers.
- Canonical source leases and source IDs prevent duplicate downloads. Existing
  content hashes reuse identical stored bytes. Shared storage and daily origin-byte
  best-effort 64-bit counters are available to platform administrators; edge cache traffic stays in
  existing hosting analytics.
- Existing bulk approval, uploads, history/restoration, per-branch overrides, POS
  display, representative attribution, quotas, audit logging and no automatic
  marketplace publication remain in place.

## Corrections found during verification

1. An empty primary response plus a transient fallback conflict could incorrectly
   terminate as NO_MATCH. It now remains FAILED/retryable; the durable worker retries.
2. MediaWiki now adds analytics parameters to original URLs. Source verification
   ignores only `utm_source`, `utm_campaign` and `utm_content`; it still rejects
   different paths, hosts, unknown resource parameters and changed licences.
3. Legacy menu-editor upload/removal clears stale shared-catalogue references.

## Verification

Reproducible commands and configuration are in
[the setup guide](smart-menu-image-manager.md).

- Read-only live probes: Openverse returned four relevant licensed Ugali candidates;
  Commons returned two. No API credentials were supplied.
- Final focused image/security and PostgreSQL migration checks: **53 tests passed**.
  Coverage includes provider controls, no-key requests, licence rejection, SSRF targets,
  quota suspension, fallback recovery, 110-item processing, private-upload exclusion,
  cross-business catalogue reuse, shared-file integrity/ETags/bandwidth accounting,
  history restoration and Data API RLS denial.
- Final TypeScript check passed.
- Production dependency audit passed with zero vulnerabilities.
- Final live browser test passed in **1.7 minutes**. It recovered a real transient
  provider-operation conflict through the durable queue, rather than manual replay.
- Full regression suite: **1,989 tests passed across 195 files** (841.58 seconds).
- Full lint passed with zero errors and 25 existing React refresh warnings;
  targeted lint of changed TypeScript files passed without warnings.
- Final production build and client bundle audit passed. Provider secret identifiers
  were absent from the public build. `git diff --check` passed.

The real-provider checks use public APIs and disposable local tenants, never a live
restaurant. The browser test covers platform priority changes, keyless bulk search,
explicit Openverse alternative search, individual and bulk approval, image rendering
on POS, and desktop/tablet/mobile widths. No orders or payments are created.

## Database and release

Migration `0041_shared_menu_images.sql` adds `menu_image_provider_settings` and
`menu_image_library`, source uniqueness, existing-object foreign keys and RLS with
no anonymous/authenticated Data API policies. Schema version is 41. Initial migration
0040 is still required where the original feature has not been released.

Before a protected deployment: verify backup/restore evidence, run required CI,
apply pending additive migrations, verify runtime grants and Data API denial, retain
existing R2/queue bindings, review provider terms and configure an operator contact.
Then enable `SERAMET_MENU_IMAGES_ENABLED`. No API key is required. Optional
`OPENVERSE_ACCESS_TOKEN` and legacy `PEXELS_API_KEY` must remain server secrets.
Default Openverse ceilings are 5/minute and 100/day across businesses, configurable
within bounds using `SERAMET_OPENVERSE_MINUTE_LIMIT` and `SERAMET_OPENVERSE_DAILY_LIMIT`.

## Limitations

- Openverse sources outside Wikimedia are intentionally excluded until a source-specific
  original-licence verifier and download-host policy exist. Metadata matching is not
  visual recognition; managers must approve relevance and representative use.
- Provider derivatives are resized/compressed by their existing source service;
  exact WebP, square dimensions and 50-150 KB are not guaranteed. Custom uploads
  retain existing Canvas WebP optimization. Server validation checks bytes/type,
  dimensions and size, but does not fully decode/re-encode provider pixels or guarantee
  stripping all metadata. No paid transformation service was added.
- Shared catalogue lookup examines up to 500 keyword-matched records. Existing
  item/search/history UI limits remain documented in the setup guide.
- Anonymous rate limits may change. Responses/cooldowns and conservative server
  quotas are enforced; searching never upgrades to a paid service. Existing hosting
  allowances still apply. Origin-byte counters exclude browser/CDN cache hits.
- The local browser fixture uses the repository's in-memory test object binding;
  it proves application flow, not production R2 persistence or production DB grants.
- No production deployment or migration is included in this work.

## Changed files

```text
.env.example
docs/smart-menu-image-manager.md
docs/smart-menu-image-manager-verification.md
docs/smart-menu-image-manager-keyless-verification.md
migrations/0041_shared_menu_images.sql
scripts/check-menu-photo-providers.ts
src/components/app/PhotoCredit.tsx
src/menu-images/image-state.ts
src/menu-images/library.ts
src/menu-images/matching.ts
src/menu-images/menu-images.test.ts
src/menu-images/provider-safety.ts
src/menu-images/providers.ts
src/menu-images/service.ts
src/menu-images/types.ts
src/onboarding/onboarding-service.ts
src/routes/menu-images.tsx
src/server/database/schema-version.ts
src/server/database/sqlite-test-adapter.ts
src/server/environment.ts
src/server/menu-images-api.ts
src/server/postgres-migration.test.ts
tests/e2e/menu-images.spec.ts
```
