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
worker retry/backoff policy. **Waiting for provider** means the job is still queued.
The time shown is the next scheduled attempt, not a promise of a photograph. Do
not cancel or requeue it to clear a rate limit. **Retry failed** applies only to
failed jobs. The manager can leave the page; the worker, not the browser, retries.

For automatic searches, the two keyless indexes use the dish name for discovery
and the expanded terms for ranking. An edited query is preserved. If a provider
returns HTTP 429 or Commons returns a rate-limit error inside a successful HTTP
response, other enabled sources and cached results remain eligible. Honor numeric
and HTTP-date Retry-After values with a 60-second floor; without a usable header
wait five minutes for a rate limit. Shared cooldowns apply across tenants. Existing
quota gates, randomized scheduling and the seven-day job horizon still apply.
When no eligible provider can run before expiry, use a private upload or retry
the failed search after the limit clears. Never reset counters to force a search.

## Provider setup and rights

1. Review the [Openverse API](https://api.openverse.org/v1/) and
   [reuse guidance](https://openverse.org/about). Anonymous search works without keys.
   Openverse is the primary discovery provider, not an authority for licence validity.
2. Review [Commons reuse requirements](https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia)
   and [API etiquette](https://www.mediawiki.org/wiki/API:Etiquette). No Commons key
   is needed. Configure an operator contact URL/email for its User-Agent.
3. Only after the deployment owner approves these storage/display arrangements,
   set `SERAMET_MENU_IMAGES_ENABLED=true` through the normal protected release.
   The feature rollout flag defaults to disabled. Once enabled, no API key is needed:
   provider defaults are Openverse enabled/priority 1, Commons enabled/priority 2,
   Pexels disabled/priority 3, Unsplash disabled/priority 4, AI disabled/priority 5.
   Pexels is optional legacy functionality and is never enabled merely by adding a key.

The platform administrator panel in Image Manager persists provider enablement and
priority in the database. Both `platform.menu-images.view` and the existing platform
administrator allowlist are required; a restaurant owner cannot change this global
configuration. Unsupported Unsplash and AI cannot be enabled. No paid integration exists.

Openverse requests `license_type=commercial,modification` and `license=cc0,pdm,by`.
Only its Wikimedia-backed results are currently eligible: those have an implemented
original-source verifier and strict download-host allowlist. Unsupported source hosts
are excluded, not trusted based on indexed licence text. Approval re-reads MediaWiki
`imageinfo`/`extmetadata`, checks the original URL and licence against the candidate,
and uses current creator attribution and provider-produced image derivatives.
Changed, unverifiable or incompatible licences fail before storage. Other Openverse
sources need a source-specific verifier before they can safely be enabled.
Commons supplies additional results when Openverse produces fewer than three relevant
matches, fails, or reaches its allowance. Exact source IDs deduplicate both providers.

Commons accepts only explicitly matched CC BY, CC0 and public-domain-mark metadata
with creator/source information. NC, ND, ShareAlike, unclear licences, non-bitmap
files and metadata-labelled illustrations/AI images are excluded. This deliberately
reduces coverage. Metadata cannot establish authenticity; human approval remains
required. Do not approve photographs implying an endorsement or falsely depicting
the restaurant's own dish. Sourced images display representative-photo disclosure,
creator, source and licence links in Image Manager and supported guest menus.
POS product cards show the photo without credit links or an info button.

Downloads allow only HTTPS `images.pexels.com/photos/`,
`upload.wikimedia.org/wikipedia/commons/`, and
`thumb.wikimedia.org/wikipedia/commons/thumb/`. The latter is Wikimedia's
[official thumbnail host](https://meta.wikimedia.org/wiki/Tech/News/2026/36).
Redirects, credentials in URLs and other hosts are rejected.

## Configuration

| Variable                                  | Default             | Purpose                                                                      |
| ----------------------------------------- | ------------------- | ---------------------------------------------------------------------------- |
| `OPENVERSE_ACCESS_TOKEN`                  | absent              | Optional server-only OAuth bearer token; anonymous requests are the default  |
| `SERAMET_OPENVERSE_MINUTE_LIMIT`          | 5                   | Conservative global Openverse requests/minute; configurable up to 100        |
| `SERAMET_OPENVERSE_DAILY_LIMIT`           | 100                 | Global Openverse daily ceiling; configurable up to 1000                      |
| `PEXELS_API_KEY`                          | absent              | Optional legacy credential; Pexels remains disabled until explicitly enabled |
| `SERAMET_MENU_IMAGES_ENABLED`             | false               | Enable sourcing after terms review                                           |
| `SERAMET_WIKIMEDIA_CONTACT`               | POS website URL     | Identifiable API User-Agent contact                                          |
| `SERAMET_PEXELS_HOURLY_LIMIT`             | 200                 | Shared-key hourly ceiling                                                    |
| `SERAMET_PEXELS_MONTHLY_LIMIT`            | 20000               | Shared-key monthly ceiling                                                   |
| `SERAMET_MENU_IMAGE_BUSINESS_DAILY_LIMIT` | 250                 | Per-business external search requests per UTC day (including fallback)       |
| `SERAMET_MENU_IMAGE_BULK_LIMIT`           | 200                 | Items per queue request; maximum 500                                         |
| `SERAMET_MENU_IMAGE_STORAGE_MB`           | 100                 | Business image-storage allowance; maximum 1000                               |
| `SERAMET_MENU_IMAGE_DICTIONARY`           | built-in dictionary | JSON phrase-to-query overrides                                               |

Quotas are stored in PostgreSQL, shared by all Workers/businesses (and by credential
fingerprint for the optional Pexels adapter). Provider request leases limit concurrency; 429 responses trigger a
cooldown and automatic-source fallback. The key itself is never stored in usage
records. No automatic paid upgrade exists. Existing hosting usage still consumes
the account's existing allowance; this feature does not guarantee zero provider
hosting charges if that allowance is already exhausted.

### Bulk search recovery

For a batch that already failed, select **Retry failed** once. This retains the
latest failed query and provider per item within the current branch. Items awaiting
review remain available. If the previous search has expired, use **Missing photos**
instead. Neither action approves or replaces a photo.

On PostgreSQL, the business and provider counters are reserved in one transaction.
Cache hits, busy leases and rejected quota reservations do not spend the daily
allowance. A request that reaches a provider and receives HTTP 429 still counts.
The daily bucket resets at 00:00 UTC (03:00 in Nairobi), not at business close.
Pending searches resume via the existing durable scheduler, with staggered retries
after capacity returns. The displayed retry time is the earliest scheduled attempt,
not a guarantee of delivery. Waiting is bounded to seven days from queueing.
Failed and waiting searches do not count toward completed progress; a completed
search may still have no match or require approval.

The observed Openverse anonymous headers on 2026-11-28 advertised 100/minute and
1000/day; Seramet deliberately defaults below those values. Honour current provider
headers/terms, not this historical observation. Optional bearer tokens are not refreshed
automatically; expiry falls back to Commons and does not trigger a paid upgrade.

## Shared licensed catalogue

Automatic search checks the approved public catalogue before calling external APIs.
A relevant shared result avoids another external search and another image download.
Managers still review and approve every assignment. Choose a specific provider in the
source filter to request alternatives rather than stopping at the internal result.

Only newly approved Commons/source-verified Openverse photographs enter this catalogue.
Its public metadata contains provider data, attribution and licence evidence, never
restaurant queries, item descriptions, employee identities, or uploaded private photos.
Custom uploads and Pexels photos are not added. Existing historical assignments are
not automatically republished. Shared photos are representative, not actual-dish claims.

The catalogue references immutable existing R2 objects through internal owner/object
foreign keys. An allowlisted catalogue-ID asset route serves these explicitly public
photos without disclosing owner IDs. A second tenant gets a local assignment/history
record pointing to the same catalogue ID, not access to the first tenant's files API.
Source-level leases prevent concurrent duplicate downloads; stored-byte hashes deduplicate
identical standard/thumbnail files. Removing an assignment never deletes the shared file.
Private uploads retain existing public-menu display behaviour but never become discoverable
or assignable through this cross-business catalogue.

Platform statistics include unique shared storage bytes and best-effort daily origin bytes served.
Browser/CDN cache hits are not origin egress; total edge bandwidth remains in existing
Cloudflare analytics. No additional monitoring service or storage bucket is provisioned.
Counters are 64-bit in PostgreSQL; a telemetry write failure never blocks a stored
photo response. These counters are operational estimates, not billing records.

## Database and permissions

Migration `0044_menu_image_manager.sql` adds search, history, metadata cache and
provider-usage tables, tenant/item/object foreign keys, history/search indexes and
an in-flight uniqueness constraint. It enables PostgreSQL RLS with no anonymous or
authenticated Supabase Data API policies, matching this repository's Worker-only
access architecture. Do not add public table policies or expose service-role keys.

Additive migration `0045_shared_menu_images.sql` adds provider configuration and the
verified shared catalogue, with source uniqueness, object foreign keys and Worker-only
RLS on both tables. Schema version becomes 41. The shared asset endpoint returns image
bytes only; it does not expose the catalogue's internal tenant/object ownership columns.

Seven `menu.images.*` permissions cover view/search/upload/approve/replace/delete/
bulk. Existing roles with `setup.import` receive them in the migration; owners of
new businesses receive normal business permissions. Other roles are assigned
through the existing role editor. Viewing approved POS photos does not grant
management permissions. Shared images require all-branch authority. Branch
assignments require branch access and existing menu-item membership.

`platform.menu-images.view` plus the existing `SERAMET_PLATFORM_ADMINS` allowlist
is required for global provider management and usage. It is not a business-owner permission.

Images reuse immutable tenant-scoped PUBLIC_ASSET objects. Content hashes and
provider IDs prevent repeated storage within a business. Branch overrides live in
the existing item's payload, with shared-image fallback. Remove unassigns a photo;
it does not destroy history or files referenced elsewhere. Approval records retain
query, source metadata, creator/licence, actor, timestamps, object IDs and hashes
(the latter in existing stored-object records). Existing audit events record actions.

## Image sizing and limits

Custom uploads use the existing browser Canvas WebP encoder at 800 and 300 pixel
bounding sizes. Optional Pexels uses its permitted WebP derivatives. Commons and
Openverse results verified against Commons use the source's own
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

The optional real keyless-provider browser test uses a disposable loopback tenant, not a
production account. Set `SERAMET_MENU_IMAGES_ENABLED=true` and
`SERAMET_LIVE_PHOTO_CHECK=true`, then run:

```text
node scripts/run-pilot-e2e.mjs tests/e2e/menu-images.spec.ts
```

Install the Playwright browser expected by the lockfile, or set
`SERAMET_TEST_BROWSER` to an existing compatible executable. Screenshots are saved
under `.seramet/menu-images-*.png`. This opt-in test consumes public Openverse/Commons
requests and writes only local test records. Do not point it at production.

The direct Vitest command runs the same suite as `npm test`, with a bounded worker
count. On this Windows machine the npm PowerShell wrapper swallowed forwarded
arguments, so the direct invocation is intentional; no assertions or timeouts are
disabled or increased.

## Deployment and operational boundaries

1. Review this feature branch and run required CI; do not push directly to main.
2. Verify a current backup and restore evidence before the additive migration.
3. Apply pending migrations 0044 and 0045 through the existing protected PostgreSQL migration process.
   Verify runtime-role access and denied Supabase Data API access in the target
   environment. SQLite tests alone are not evidence of production PostgreSQL grants.
4. Deploy through existing release gates. Reuse current R2 and queue bindings;
   provision no new resources. No provider secrets are required. Optional authenticated
   access must use protected server secrets, never `VITE_*` variables.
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

Target PostgreSQL runtime-grant/backup verification remains a protected release
requirement. Pexels validation is only relevant if that optional disabled provider is
later enabled. No production migration or deployment is performed by local verification.
