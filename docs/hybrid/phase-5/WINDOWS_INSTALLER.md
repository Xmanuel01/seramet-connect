# Windows 64-bit installer

## What it contains

| File                                          | What it is                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SerametRuntime.exe`                          | The local runtime (hub or terminal) as a Node.js single executable application: Node 24 with the runtime bundle injected. SQLite is Node's built-in `node:sqlite`, so there is no separate database engine or server to install. Local API, branch-network listener, discovery, synchronisation and upload workers, print service, backups, migrations runner and update checker are all in this one process. |
| `migrations/`                                 | The repository's SQL migrations the runtime applies to its database (49).                                                                                                                                                                                                                                                                                                                                     |
| `SerametPrintBridge.exe`                      | The existing Seramet Print Bridge (unchanged), started at each staff sign-in.                                                                                                                                                                                                                                                                                                                                 |
| `configure-runtime.ps1`, `remove-runtime.ps1` | Configuration, start-up task, firewall, ACLs; removal with data choice.                                                                                                                                                                                                                                                                                                                                       |
| `BUILD.json`                                  | Version, commit, Node version, `signed`, and the SHA-256 of every file.                                                                                                                                                                                                                                                                                                                                       |

Built by `scripts/build-windows-installer.mjs` on Windows (CI: `.github/workflows/windows-installer.yml`)
with NSIS 3 (`installer/windows/seramet.nsi`). `--stage-only` builds everything except the
executables on any OS, for review.

## Behaviour

| Need                                  | How                                                                                                                                                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No developer tools or database set-up | Everything is in the executable; the database is created and migrated on first start                                                                                                   |
| Windows start-up                      | Task Scheduler task at system start, as LOCAL SERVICE, before anyone signs in                                                                                                          |
| Automatic service recovery            | Task restarts every minute if the process stops (RestartCount 999); the runtime recovers its database and queues on start (Phase 3)                                                    |
| Installation and repair               | Running the same installer again repairs; settings and data are kept                                                                                                                   |
| Safe upgrades                         | Service stopped → hub data backed up and verified (upgrade aborts if it fails) → files replaced → `verify-install` → service started; the runtime refuses a database newer than itself |
| Uninstall with data choice            | Keep data (default) or remove it; removal refused while sales are not uploaded (`uninstall-check`, exit 3) unless `/FORCE=1`                                                           |
| Terminal and branch registration      | Role page (hub/terminal, hub address, allow devices); enrolment and pairing as in the [guide](INSTALLATION_GUIDE.md)                                                                   |
| Installer integrity                   | `.sha256` next to the installer; `verify-install` checks every installed file against `BUILD.json`; Authenticode once signed                                                           |
| Code signing                          | [CODE_SIGNING.md](CODE_SIGNING.md). Unsigned builds are named `…-UNSIGNED.exe` and `BUILD.json` says `"signed": false`                                                                 |

## Automated checks

`scripts/smoke-windows-installer.mjs` runs on the GitHub Windows runner after each build: silent
install as hub → service answers → start-up task with restart → firewall rule Private only →
`verify-install` → integrity check → pairing code beside the running service → TLS on the branch
port → repair keeps configuration → pre-upgrade backup present → uninstall keeping data → data
still there → reinstall over it → uninstall removing data → data and firewall rules gone.

**Status:** the NSIS script compiles with warnings treated as errors (NSIS 3.09 on Linux), and
the runtime bundle that goes into the executable runs as the hub, the terminal and every CLI
command on Linux. The Windows build and smoke test have **not** run yet at the time of writing;
their result is on the pull request's "Windows runtime installer" check. A physical till has not
been used (TD-370-WINDOWS-CERT stays open).
