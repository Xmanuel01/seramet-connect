# Seramet Android direct distribution

Issue [#367](https://github.com/Xmanuel01/seramet-connect/issues/367), PR [#368](https://github.com/Xmanuel01/seramet-connect/pull/368).
Certified parent: `130ba8128fdcf4f181ce920a38bbb32102f9f61c`: all seven GitHub workflows succeeded, including 108 application addresses at 320/390/430px, 10 public entry addresses and desktop navigation.

## Architecture

`android/` defines a minimal Trusted Web Activity app (application ID `ke.co.seramet.pos`, version 1.0.0/code 1) that launches the existing HTTPS POS origin. It is an Android installation package, not a browser extension. It uses the existing browser engine for web authentication, cookies, uploads, downloads and web APIs; no duplicate POS, native database, payment logic or permissive WebView bridge. The launcher validates the exact HTTPS host and preserves staff invitation query/fragment. Browser fullscreen and verified app links depend on the deployed Digital Asset Links statement for the actual signing certificate; otherwise supported browsers fall back to a Custom Tab. The APK displays the **deployed** site, not an embedded copy of PR #368. Do not sell or describe the APK as independently offline-capable. Device support is Android 6.0+ subject to having a supported browser.

## One-time release identity (owner-controlled)

Do not generate a permanent signing key in a temporary agent workspace or CI job where recovery is uncertain. On the owner's trusted machine:

1. Install a JDK with `keytool` and GitHub CLI; authenticate to GitHub as the repository owner.
2. In repository Settings → Environments, create `android-release`. Restrict deployment to the reviewed `feature/mobile-native-experience` branch for this pre-production candidate; require owner review if supported. If environment approvals are unavailable, keep signing disabled until an owner-approved reviewed commit is ready, and enable only for that build.
3. From the checked-out branch run `powershell -File android/setup-release-signing.ps1`. It prompts locally for a strong password, generates a new encrypted PKCS#12 keystore if none exists, exports only the public certificate, uploads secrets directly through GitHub CLI, pins its public SHA-256 fingerprint and enables signing. It refuses to replace an existing key. Do not send passwords or keystore into chat, commit them, or share them with restaurant staff.
4. Back up the encrypted keystore to two secure owner-controlled locations; save its password separately in a password manager. If setup failed after generation, keep the existing file and configure secrets safely from that same identity; never generate a replacement merely to retry. After publication, all direct-distribution updates must use this same key and a higher versionCode.
5. Run the `Build Seramet Android APK` workflow for the reviewed branch. Until the workflow is on main, a new push involving android packaging or an entire rerun of its trusted push workflow is required; do not use a pull-request job for signing. Approve only reviewed code in the environment. If rerunning does not re-evaluate the signing variable, push an approved packaging change and review the new run. No production web deployment is performed.

## Outputs and verification

The packaging job builds and lints the Android shell, validates package metadata and alignment and uploads `seramet-android-unsigned`. It is **not installable** and not for sharing. Once signing is enabled, the protected job checks source SHA and SHA-256, signs using SDK apksigner, verifies v2 signature and pinned certificate, and emits `seramet-android-signed` containing `Seramet-POS.apk`, `SHA256SUMS`, `signature.txt`, `source-commit.txt`, and generated `assetlinks.json`. The key never appears in artifacts. Only distribute the verified signed APK.

Before making the Android download visible on the website or invitations:

- Deploy the approved mobile web release using the existing Seramet release gate. Serve the generated **public** `assetlinks.json` at `https://pos.seramet.co.ke/.well-known/assetlinks.json` over HTTPS, verify the fingerprint exactly matches the signed APK, and do not overwrite unrelated association entries.
- Upload the verified artifact to the approved distribution location, serve `application/vnd.android.package-archive`, publish its SHA-256, and enable the download only when artifact, version, web rollout, and association are verified.
- Install clean on Android, verify icon/fullscreen, permission-scoped login, staff invitation (query and fragment), POS/menu navigation, report export, upload, resume/relaunch and logout using disposable test accounts; test update over prior signed version once one exists. Physical-device printer and hybrid/local network workflows require separate acceptance.
- Never deploy signing material or expose a fabricated APK URL.

The Android shell does not produce an iOS IPA. The existing iOS home-screen installation remains separate.
