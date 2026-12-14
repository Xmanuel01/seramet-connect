# Smart Menu Image Manager: implementation and verification

Historical report for the initial Pexels/Commons implementation. The keyless provider
revision and current release requirements are documented in
[the revised report](smart-menu-image-manager-keyless-verification.md).

Date: 2026-11-28. Branch: `codex/smart-menu-image-manager`.
Base: `e5891e2b`. No production deployment, migration, credentials or restaurant
records were changed. Existing uncommitted printing work remains in its separate
checkout and is not part of this feature.

## Implemented

- Real official Pexels/Commons search adapters, provider fallback, licence filtering,
  creator/source attribution, configurable culinary terminology and metadata ranking.
- Menu-management entry point; missing/all/selected/category batch search; editable
  individual queries; alternative selection; explicit approve/replace/reject/skip.
- Durable processing, progress, cancellation, failed-item retry, response caching,
  global provider limits/leases and per-business quotas.
- Custom upload, tenant-scoped immutable storage, source/hash reuse, history,
  restoration and non-destructive removal. Shared and branch-specific assignments.
- Approved images and representative-photo credits on POS and guest menus; menu
  list credits; sourced photographs excluded from marketplace export.
- Granular server permissions, tenant/branch checks, RLS, input limits, strict remote
  allowlists, no redirects, timeouts, audit events and administrator usage statistics.
- No new runtime dependency, AI service, subscription, bucket or paid resource.

## Evidence

The opt-in Playwright test uses a disposable local business and real Commons API
responses. It searches two Ugali catalog records, selects a licensed candidate,
approves one individually and the other from the bulk review controls through the
actual authenticated endpoint, checks the stored images load, and navigates to POS
with an existing trusted-terminal fixture session. It creates no order or payment.

The final run passed in 57.5 seconds, including automatic worker retry after a
temporary provider-operation conflict. It also verified no horizontal overflow at 1440x1000,
768x1024 and 390x844. Screenshots were visually inspected:

- `.seramet/menu-images-1440.png`
- `.seramet/menu-images-768.png`
- `.seramet/menu-images-390.png`
- `.seramet/menu-images-pos.png`

Targeted tests cover 110 durable item searches, relevance/no-match handling,
provider outage/quota fallback, cache reuse, duplicate work, custom uploads,
replacement consent, stale state, rejection during download, storage failure,
tenant and branch isolation, permission denial and restoration. The PostgreSQL
migration test uses PGlite and verifies RLS hides all four new tables from a
non-bypass Data API probe role, including denied inserts.

Pexels was tested using provider-shaped responses and failures, but **not with a
live credential**: `PEXELS_API_KEY` is not configured. The read-only Commons metadata
probe passed. No claim of live Pexels certification is made.

Validation results:

| Check                                          | Result                                               |
| ---------------------------------------------- | ---------------------------------------------------- |
| `npm run typecheck`                            | Passed                                               |
| `npm run lint`                                 | Passed; 0 errors, 25 existing React refresh warnings |
| `npm run build`                                | Passed                                               |
| `npm run audit:bundle`                         | Passed; client bundle secret/demo identifier audit   |
| `npm audit --omit=dev --audit-level=high`      | Passed; 0 vulnerabilities                            |
| Real Commons browser workflow                  | Passed; 3 viewports plus approved photo on POS       |
| Focused provider/security and PostgreSQL tests | Passed; 33 tests                                     |
| Complete Vitest suite, two workers             | Passed; 1,969 tests in 195 files (759.53 seconds)    |

The initial unbounded suite hit existing 5-second test deadlines while this PC was
running concurrent checks. Investigation confirmed npm swallowed the requested
worker limit. The final suite is invoked directly, with two workers and unchanged
assertions/timeouts. The first browser attempts also exposed Wikimedia's newer
thumbnail host, which is now explicitly allowed, and a test-session distinction
between management access and trusted POS access; no access control was bypassed.

## Files

Created:

```text
docs/smart-menu-image-manager.md
docs/smart-menu-image-manager-verification.md
migrations/0042_menu_image_manager.sql
scripts/check-menu-photo-providers.ts
src/components/app/PhotoCredit.tsx
src/menu-images/types.ts
src/menu-images/matching.ts
src/menu-images/providers.ts
src/menu-images/provider-safety.ts
src/menu-images/image-state.ts
src/menu-images/service.ts
src/menu-images/menu-images.test.ts
src/routes/menu-images.tsx
src/server/menu-images-api.ts
tests/e2e/menu-images.spec.ts
```

Modified:

```text
scripts/run-pilot-e2e.mjs
src/components/app/nav.ts
src/components/app/nav.test.ts
src/guest/guest-service.ts
src/guest/types.ts
src/hooks/use-operational-menu.ts
src/integrations/marketplace/marketplace-service.ts
src/integrations/marketplace/menu-price-source.test.ts
src/lib/menu-image-mapping.ts
src/lib/menu-product.ts
src/lib/seramet-api.ts
src/onboarding/onboarding-service.ts
src/onboarding/use-setup-centre.ts
src/platform/module-access-registry.ts
src/platform/permissions.ts
src/platform/role-access-catalogue.ts
src/platform/standard-roles.ts
src/routeTree.gen.ts
src/routes/guest.$restaurant.menu.tsx
src/routes/menu-import.tsx
src/routes/pos.tsx
src/server/database/schema-version.ts
src/server/database/sqlite-test-adapter.ts
src/server/environment.ts
src/server/postgres-migration.test.ts
src/server/workers.ts
```

## Release requirements and limitations

See [setup and operating instructions](smart-menu-image-manager.md) for variables,
API setup, migration, rights review, limits and rollback. Production still requires
the normal protected review/release, backup verification, Migration 0042, target
runtime-role verification and configuration. No direct main push is appropriate.

Provider-derived dimensions/formats are preserved when needed; Commons can return
its standard thumbnail sizes rather than exact 300-pixel squares. Full server-side
pixel decoding and guaranteed removal of every provider metadata field are not
implemented. Branch copies are applied through the selected branch, not a single
multi-branch dialog. Legacy upload history is not retroactively reconstructed.
Interrupted approvals can retain unreferenced stored objects; they count toward
the allowance and are not automatically deleted. Physical storage usage is subject
to the existing cloud account's allowances, not a promise of unlimited free hosting.
