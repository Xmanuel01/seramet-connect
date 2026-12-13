# Receipt logo background correction

Verified locally on 2026-12-13, branch `codex/receipt-logo-background`.

## Behavior

- New uploads with a consistently dark perimeter are converted from light artwork
  on a dark background to black artwork on white paper. Existing light-background
  logos retain their polarity. Transparent pixels are composited onto white.
- The existing logo settings offer **Invert colours** for saved logos and new
  drafts. The preview changes immediately; only **Save logo** persists it.
  Cancel does not alter the saved image. Company/branch management permissions
  and the existing authenticated API remain unchanged.
- The packed 1-bit format and printer bridge are unchanged. Padding bits outside
  the image stay white. No invoice, receipt, KOT or BOT layout was redesigned.
- No schema changes, production writes, physical jobs or deployment were made.

## Verification

- Focused conversion, existing flow and printing API tests passed (76 tests),
  followed by all 8 conversion tests passing after adding a fine gold-artwork case.
- All 28 raster/printing bridge tests passed.
- TypeScript check, targeted ESLint, production build, bundle audit and
  `git diff --check` passed.
- Playwright passed (1 test, 44.3 seconds) against a disposable loopback tenant:
  upload, pixel checks, save/read-back, inversion preview, cancel, saved-logo
  repair, reload persistence and desktop/mobile screenshots.
- The first browser attempt found a missing test printing profile. The test now
  configures a disabled printer through the existing API before visiting settings;
  it never contacts a physical bridge. No assertions or timeouts were relaxed.

Screenshots: `.seramet/logo-acceptance/desktop.png` and `mobile.png` (local only).

## Release and physical verification

Release through the normal protected review/deployment process. After release,
open **System > Printers & Devices > Receipt logo**, select **Invert colours**
for the existing negative image, inspect the preview, and save. Print a diagnostic
receipt to verify the actual hardware output. No bridge upgrade is required for
this conversion change on an already logo-capable bridge.

An old saved monochrome bitmap cannot recover fine lettering that was lost during
its original conversion. Re-upload the original high-resolution logo in that case.
This is conservative flat-background polarity correction, not arbitrary photo
background segmentation. An ambiguous image can be inverted manually in preview.
The customer's original digital logo and physical printer were not available for
this acceptance test; the reference photographs alone do not establish fidelity.
