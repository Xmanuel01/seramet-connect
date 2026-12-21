# Signed updates

Off until configured (`updates.manifestUrl` and `updates.trustedKeys` empty by default).

1. Release: build and sign the installer, write a manifest
   `{product, version, channel, publishedAt, minimumVersion?, installer: {url, fileName, sha256, bytes}}`,
   sign it: `SERAMET_UPDATE_SIGNING_KEY=… node scripts/sign-update-manifest.mjs manifest.json`
   (writes `manifest.json.sig`), publish both next to the installer (for example a GitHub release).
   Sign and publish a fresh manifest (new `publishedAt`) at least every 30 days, even without a
   new release: installations refuse an older one, so an old manifest cannot be replayed.
2. Installation: `SerametRuntime.exe check-update [--apply]` (an optional daily task can run it):
   two HTTPS requests to the release host — never to Supabase or the Seramet Worker.
3. Checks, all required: Ed25519 signature over the manifest's exact bytes by a configured key;
   same channel; `publishedAt` at most 30 days ago; HTTPS installer address; strictly newer version (never a downgrade); a required
   stepping release first; download size and SHA-256 equal to the manifest's; with `--apply`,
   Windows' Authenticode status `Valid` and signer subject equal to `updates.publisher`.
   Without a configured publisher an update is downloaded and verified but never started.
4. The installer runs as `/S`; finding the existing installation, it takes the
   [safe upgrade](WINDOWS_INSTALLER.md#behaviour) path.

Tested: unit tests for signature, tampering, untrusted key, downgrade, stepping release, channel
and HTTPS. Not tested: a real download and Authenticode check on Windows (no signed release exists).
