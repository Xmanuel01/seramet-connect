# Installation, migration and restaurant onboarding guide

For a manager setting up a branch hub for an existing Seramet restaurant. No database knowledge
and no developer tools are needed: Node.js and SQLite are inside `SerametRuntime.exe`.

## Before you start

- A 64-bit Windows 10 or 11 PC for the branch hub, with administrator rights, on the branch's
  private network (Windows network profile "Private"), 8 GB RAM recommended.
- A manager account in Seramet with the **device activation** permission.
- The branch must be at deployment stage SHADOW or later before it receives a hub in production
  ([progressive deployment](PROGRESSIVE_DEPLOYMENT.md)); every branch starts at DEVELOPMENT and
  keeps running in the cloud exactly as today.

## The installer is not code-signed

Seramet does not have a code-signing certificate yet (owner decision, 20 Dec 2026: no budget now;
Azure Artifact Signing's public trust is not open to Kenyan companies). Windows SmartScreen will
therefore say "Windows protected your PC" when the installer is opened. For Seramet's own
branches:

1. Download the installer only from the release attached to the Seramet pull request or release
   page, never from a link in an email or chat.
2. Check its SHA-256 against the value published with the release:
   `Get-FileHash .\SerametSetup-<version>-UNSIGNED.exe -Algorithm SHA256`.
3. In the SmartScreen window choose **More info** → **Run anyway**.

Consequences: automatic updates stay off (their publisher check needs a signature), and the
installer should not be offered to other restaurants until it is signed (risk R-2).

## Steps

| #   | Step (directive §3)                       | What you do                                                                                | What Seramet does                                                                                     |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 1   | Download the installer                    | Get `SerametSetup-<version>.exe` (see above)                                               | —                                                                                                     |
| 2   | Install dependencies                      | Run it, choose **Branch hub**                                                              | Installs the runtime, start-up task, firewall rules, data folder ACL; checks every file               |
| 3   | Authenticate with your Seramet account    | Sign in to Seramet on the web as a manager                                                 | —                                                                                                     |
| 4   | Select the business and branch            | The installation credential is created for one branch of the business you are signed in to | Credential names tenant, branch and device; the installer carries none                                |
| 5   | Register the hub                          | Save the credential file and run `SerametRuntime.exe enroll --credential-file F`           | Stores it with Windows DPAPI (LocalMachine, folder ACL)                                               |
| 6   | Download the business data                | Run `SerametRuntime.exe onboard`                                                           | Resumable download, read-only towards the cloud                                                       |
| 7   | Initialise the local database             | (same command)                                                                             | Applies Seramet's schema and the hub's own tables                                                     |
| 8   | Validate synchronisation and integrity    | (same command)                                                                             | Catches up with the cloud and compares counts, keys, records and money ([migration](MIGRATION.md))    |
| 9   | Connectivity and printer checks           | (same command)                                                                             | Cloud round trip; each configured printer reached (TCP connect, or Windows spooler status)            |
| 10  | Activate hybrid operation only when ready | Read the result; ask the owner to approve the PILOT stage                                  | `onboard` reports `eligibleForActivation`; it never activates. Authority needs stage PILOT + approval |

`onboard` is safe to run again: it resumes at the first unfinished step, re-checks the
point-in-time steps (verification, connectivity, printers, readiness) and reuses the download.
It exits with code 0 only when every step passed (printers may be a warning when the branch has
none). Each step and its reason are shown by name, for example:

```
DATA_DOWNLOADED      PASSED   The branch's data is on this PC
MIGRATION_VERIFIED   FAILED   2 difference(s) from the cloud; see the migration report
```

## Known gaps in this flow

- Steps 3–9 have a screen: **Download Windows app** at the foot of the navigation, opened on the hub
  PC itself (`src/components/app/WindowsAppDownload.tsx`). The commands above remain for support.
  The branch is first activated with a one-time code emailed to the restaurant
  (`src/server/branch-activation-api.ts`): its saved email, else the owner's sign-in email.
- The cashier screens do not use the hub yet (risk R-1), so a hub can be onboarded and kept in
  SHADOW, but a branch cannot trade on it until that is built.

## Terminals, repair, upgrade and uninstall

Unchanged from Phase 5: [installation guide](../phase-5/INSTALLATION_GUIDE.md),
[terminal registration](../phase-5/TERMINAL_REGISTRATION.md).
