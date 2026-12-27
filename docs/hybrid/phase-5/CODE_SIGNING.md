# Code signing

Seramet does not yet have a Windows code-signing certificate, so **every installer built today is
unsigned**. Its name, `Seramet-POS-<version>.exe`, no longer says so (owner decision 2026-12-27):
`BUILD.json` records `"signed": false`, and the release notes and download dialog say it. Nothing in the pipeline creates a
temporary, test or self-signed identity.

## What Seramet needs to buy and supply (owner decision)

One of:

1. **Azure Trusted Signing** (Microsoft's managed signing service; identity-validated; the key never
   leaves Microsoft's HSM). Needs an Azure subscription, a validated organisation identity
   (company registration documents), a certificate profile, and a service principal for CI.
   Configure: repository variable `SERAMET_SIGNING=azure`, the dlib and metadata paths, and
   `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` as secrets of the protected
   `windows-signing` environment. (The workflow currently passes the PFX variables only; add the
   Azure ones when this route is chosen.)
2. **An OV or EV code-signing certificate** from a public CA (for example DigiCert, Sectigo,
   GlobalSign), issued to the registered company. Since 2023 these keys must live on hardware
   (a token or a cloud HSM); a cloud HSM with a signtool-compatible plug-in is needed for CI. With
   a PFX-exportable arrangement: `SERAMET_SIGNING=pfx`, `SERAMET_SIGN_PFX_BASE64`,
   `SERAMET_SIGN_PFX_PASSWORD` as `windows-signing` environment secrets.

Either way, also generate the **update signing key** (Ed25519, separate from Authenticode):
`openssl genpkey -algorithm ed25519 -out update-signing.pem` and
`openssl pkey -in update-signing.pem -pubout`. Keep the private key only in the release
environment (`SERAMET_UPDATE_SIGNING_KEY`); put the public key in installations' `updates.trustedKeys`.

## Pipeline

`scripts/sign-windows.mjs` signs `SerametRuntime.exe`, `SerametPrintBridge.exe` and then the
installer with SHA-256 digests and an RFC 3161 timestamp, and runs `signtool verify /pa` on each.
The `signed` job of the workflow runs only by hand from `main`, in the protected `windows-signing`
environment, and fails if the result is unsigned or Windows does not report a valid signature.
Pull requests never see signing secrets.
