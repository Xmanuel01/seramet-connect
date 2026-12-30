# POS deployment continuity

Incident: 2026-12-14, PR #314, production readiness #289.

Cloudflare Workers static assets are version-scoped. A successful new deployment can
therefore break lazy imports from an older open terminal even with immutable cache
headers. Reference: https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/

## Release preparation (offline)

1. Identify the actual serving Worker version and immutable Git commit. Obtain the
   corresponding audited original build artifact from the trusted release pipeline,
   not by scraping the live website or rebuilding an unverified commit.
2. During the approved prior release, record the output of
   `node scripts/retain-release-assets.mjs digest PATH_TO_ORIGINAL_PUBLIC/assets`
   in the protected release evidence, alongside the Git and Worker version IDs.
   The digest is not proof of provenance by itself.
3. Build the candidate in a clean workspace. Before upload, run:

   ```sh
   node scripts/retain-release-assets.mjs retain PATH_TO_PREVIOUS_PUBLIC/assets .output/public/assets VERIFIED_PREVIOUS_DIGEST
   npm run audit:bundle
   ```

   Do not compute the expected digest from an untrusted download at release time.
   The helper rejects collisions, mismatched digests, unsupported files and excessive
   asset sizes; it excludes source maps and never uploads or accesses the network.
   If it fails, discard the candidate output and investigate; never deploy a partially
   modified directory. Its internal budget is not proof of all Cloudflare platform limits.

4. Verify the candidate's full static asset inventory, cache headers, API compatibility,
   and security of retained code. Keep only a bounded set of original, approved release
   assets; never chain merged directories indefinitely or retain revoked vulnerable assets.
   A rollback candidate also needs the applicable forward asset set and schema compatibility.
5. Integrate this step into the actual native Cloudflare build/upload path and archive each
   original build. The helper is not yet automatically invoked by that path.

## Acceptance before production promotion

- Verify old and new terminal tabs against isolated disposable test tenants and a simulated
  deployment, including an old route not previously opened (a cold lazy import).
- Verify signed-in HTML no-store, hashed assets immutable, missing assets not HTML, and the
  build probe returns only an immutable identity or null with no-store.
- Verify held orders, new drafts, dispatch/KOT, offline queue replay, pending payments and
  uncertain responses. Do not refresh during an in-flight mutation. Never retry a payment
  merely because the browser failed to load a module; look up authoritative status.
- Existing POS drafts are scoped to tenant, branch, actor and device and stored in session
  storage; contact details and payment information are deliberately excluded. Test the
  supported recovery boundary rather than persisting secrets or payment data in the browser.
- Confirm bounded server event `seramet.frontend.asset_miss` reaches Cloudflare logs if
  observability is enabled. Client-only errors still require privacy-safe deduplicated
  monitoring; no new anonymous reporting endpoint is authorized by this change.
- Require full green CI, release evidence, a compatible rollback and authorized deployment.
  Use a quiet operational window, do not create production financial test transactions,
  and verify current live headers/health and staff terminals after promotion.

No production traffic, bindings, data or deployment have been changed by this PR.
