# Smart Menu Image Manager

## Scope and architecture

Feature branch: `codex/smart-menu-image-manager`. No production resources, settings,
records or credentials are changed by the implementation or local tests.

Open Menu management -> Generate Images, or System -> Image Manager. The default
search targets missing photographs. All filtered items, selected items and category
filters are available. Searches never replace an assigned photograph. Managers
review candidates, choose one, and explicitly approve replacements. Upload, remove,
history and restore use the same tenant and branch checks.

This checkout uses Supabase-hosted PostgreSQL through Hyperdrive, R2 through the
existing `SERAMET_OBJECTS` binding, and the existing durable worker queue. It does
not use a new Supabase Storage bucket, paid transformation service, AI, embeddings,
or image-generation API. Existing financial, marketplace and printer flows are
unchanged. Sourced photos are not published to external marketplaces.

Search metadata is cached for 24 hours. Durable jobs survive leaving the page;
cancelled/rejected searches cannot be approved by a late response. The UI polls
status without blocking POS operations. Transient provider failures use the existing
worker retry/backoff policy. Retry failed items explicitly after quota exhaustion.

## Provider setup and rights

1. Review the [Pexels API documentation](https://www.pexels.com/api/documentation/)
   and [Pexels licence](https://www.pexels.com/license/). Obtain a free API key for
   this application. Add `PEXELS_API_KEY` using the existing protected Worker-secret
   process. Never place it in a `VITE_` variable, browser storage, a commit or chat.
2. Review [Commons reuse requirements](https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia)
   and [API etiquette](https://www.mediawiki.org/wiki/API:Etiquette). No Commons key
   is needed. Configure an operator contact URL/email for its User-Agent.
3. Only after the deployment owner approves these storage/display arrangements,
   set `SERAMET_MENU_IMAGES_ENABLED=true` through the normal protected release.
   Default is disabled. Without a Pexels key, automatic search uses Commons.

Commons accepts only explicitly matched CC BY, CC0 and public-domain-mark metadata
with creator/source information. NC, ND, ShareAlike, unclear licences, non-bitmap
files and metadata-labelled illustrations/AI images are excluded. This deliberately
reduces coverage. Metadata cannot establish authenticity; human approval remains
required. Do not approve photographs implying an endorsement or falsely depicting
the restaurant's own dish. Sourced images display representative-photo disclosure,
creator, source and licence links in Image Manager, POS and supported guest menus.

Downloads allow only HTTPS `images.pexels.com/photos/`,
`upload.wikimedia.org/wikipedia/commons/`, and
`thumb.wikimedia.org/wikipedia/commons/thumb/`. The latter is Wikimedia's
[official thumbnail host](https://meta.wikimedia.org/wiki/Tech/News/2026/36).
Redirects, credentials in URLs and other hosts are rejected.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PEXELS_API_KEY` | absent | Server-only free Pexels API credential |
| `SERAMET_MENU_IMAGES_ENABLED` | false | Enable sourcing after terms review |
| `SERAMET_WIKIMEDIA_CONTACT` | POS website URL | Identifiable API User-Agent contact |
| `SERAMET_PEXELS_HOURLY_LIMIT` | 200 | Shared-key hourly ceiling |
| `SERAMET_PEXELS_MONTHLY_LIMIT` | 20000 | Shared-key monthly ceiling |
| `SERAMET_MENU_IMAGE_BUSINESS_DAILY_LIMIT` | 250 | Per-business uncached searches/day |
| `SERAMET_MENU_IMAGE_BULK_LIMIT` | 200 | Items per queue request; maximum 500 |
| `SERAMET_MENU_IMAGE_STORAGE_MB` | 100 | Business image-storage allowance; maximum 1000 |
| `SERAMET_MENU_IMAGE_DICTIONARY` | built-in dictionary | JSON phrase-to-query overrides |

Quotas are stored in PostgreSQL, shared by all Workers/businesses using the same
Pexels key. Provider request leases limit concurrency; 429 responses trigger a
cooldown and automatic-source fallback. The key itself is never stored in usage
records. No automatic paid upgrade exists. Existing hosting usage still consumes
the account's existing allowance; this feature does not guarantee zero provider
hosting charges if that allowance is already exhausted.

## Database and permissions

Migration `0040_menu_image_manager.sql` adds search, history, metadata cache and
provider-usage tables, tenant/item/object foreign keys, history/search indexes and
an in-flight uniqueness constraint. It enables PostgreSQL RLS with no anonymous or
authenticated Supabase Data API policies, matching this repository's Worker-only
access architecture. Do not add public table policies or expose service-role keys.

Seven `menu.images.*` permissions cover view/search/upload/approve/replace/delete/
bulk. Existing roles with `setup.import` receive them in the migration; owners of
new businesses receive normal business permissions. Other roles are assigned
through the existing role editor. Viewing approved POS photos does not grant
management permissions. Shared images require all-branch authority. Branch
assignments require branch access and existing menu-item membership.

`platform.menu-images.view` plus the existing `SERAMET_PLATFORM_ADMINS` allowlist
is required for shared provider usage. It is not a business-owner permission.

Images reuse immutable tenant-scoped PUBLIC_ASSET objects. Content hashes and
provider IDs prevent repeated storage within a business. Branch overrides live in
the existing item's payload, with shared-image fallback. Remove unassigns a photo;
it does not destroy history or files referenced elsewhere. Approval records retain
query, source metadata, creator/licence, actor, timestamps, object IDs and hashes
(the latter in existing stored-object records). Existing audit events record actions.

## Image sizing and limits

Custom uploads use the existing browser Canvas WebP encoder at 800 and 300 pixel
bounding sizes. Pexels uses its permitted WebP derivatives. Commons uses its own
advertised derivatives, preserving its format and standard thumbnail sizes; exact
800x800/300x300 dimensions and 50-150 KB are not guaranteed. Portrait/landscape
images are contained in square UI frames without stretching or destructive cropping.
No extra paid transform infrastructure is required.

The server checks magic/type, bounded file size (5 MB), dimensions (8192 maximum
edge, 24 MP), provider host and timeout. It rejects SVG and animated WebP. It does
not perform a full server-side pixel decode or promise complete metadata stripping
of provider-returned derivatives. Custom uploads are re-encoded by the browser.

## Verification

Run the normal repository checks plus targeted image checks:

```text
npm run typecheck
npm run lint
node node_modules/vitest/vitest.mjs run --maxWorkers=2
npm run build
npm run audit:bundle
node node_modules/vite-node/dist/cli.mjs --config vitest.config.ts scripts/check-menu-photo-providers.ts
```

The optional real Commons browser test uses a disposable loopback tenant, not a
production account. Set `SERAMET_MENU_IMAGES_ENABLED=true` and
`SERAMET_LIVE_PHOTO_CHECK=true`, then run:

```text
node scripts/run-pilot-e2e.mjs tests/e2e/menu-images.spec.ts
```

Install the Playwright browser expected by the lockfile, or set
`SERAMET_TEST_BROWSER` to an existing compatible executable. Screenshots are saved
under `.seramet/menu-images-*.png`. This opt-in test consumes public Commons
requests and writes only local test records. Do not point it at production.

The direct Vitest command runs the same suite as `npm test`, with a bounded worker
count. On this Windows machine the npm PowerShell wrapper swallowed forwarded
arguments, so the direct invocation is intentional; no assertions or timeouts are
disabled or increased.

## Deployment and operational boundaries

1. Review this feature branch and run required CI; do not push directly to main.
2. Verify a current backup and restore evidence before the additive migration.
3. Apply migration 0040 through the existing protected PostgreSQL migration process.
   Verify runtime-role access and denied Supabase Data API access in the target
   environment. SQLite tests alone are not evidence of production PostgreSQL grants.
4. Deploy through existing release gates. Reuse current R2 and queue bindings;
   provision no new resources. Add the Pexels secret separately if desired.
5. Complete terms/configuration review, enable sourcing and perform an authorised
   non-live-business smoke test. Never create restaurant test records implicitly.
6. Disable sourcing via the flag if providers fail. Approved stored photos, ordering,
   history, uploads and removal remain independent of external provider availability.

Known boundaries: branch overrides are managed one selected branch at a time, or
shared across all branches; there is no single multi-branch copy dialog. Search
lists cover up to 10,000 active items and 1,000 recent searches. Expired unapproved
metadata is cleaned when workers run, not by a new cron. Unreferenced objects from
an interrupted approval are retained and counted toward storage until reviewed;
no destructive file garbage collector was introduced. Legacy menu-editor uploads
retain their existing behaviour; full photo history applies to Image Manager actions.

Live Pexels validation and target PostgreSQL migration verification remain release
requirements when credentials/environment access are supplied. No production
migration or deployment is performed by local verification.
