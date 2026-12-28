# Windows 64-bit installer

## What it contains

| File                                                              | What it is                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SerametRuntime.exe`                                              | The local runtime (hub or terminal) as a Node.js single executable application: Node 24 with the runtime bundle injected. SQLite is Node's built-in `node:sqlite`, so there is no separate database engine or server to install. Local API, branch-network listener, discovery, synchronisation and upload workers, print service, backups, migrations runner and update checker are all in this one process. |
| `migrations/`                                                     | The repository's SQL migrations the runtime applies to its database (49).                                                                                                                                                                                                                                                                                                                                     |
| `SerametPrintBridge.exe`                                          | The existing Seramet Print Bridge (unchanged), started at each staff sign-in.                                                                                                                                                                                                                                                                                                                                 |
| `configure-runtime.ps1`, `remove-runtime.ps1`, `print-bridge.ps1` | Configuration, start-up task, firewall, ACLs; removal with data choice; closing and restarting the printer service around an upgrade.                                                                                                                                                                                                                                                                         |
| `BUILD.json`                                                      | Version, commit, Node version, `signed`, and the SHA-256 of every file.                                                                                                                                                                                                                                                                                                                                       |

Built by `scripts/build-windows-installer.mjs` on Windows (CI: `.github/workflows/windows-installer.yml`)
with NSIS 3 (`installer/windows/seramet.nsi`). `--stage-only` builds everything except the
executables on any OS, for review.

## Behaviour

| Need                                  | How                                                                                                                                                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No questions                          | Opened by hand it asks nothing: it installs the PC as the branch hub, closes itself and opens Seramet. The installed app is called **Seramet**. Other roles: command line below        |
| No developer tools or database set-up | Everything is in the executable; the database is created and migrated on first start                                                                                                   |
| Windows start-up                      | Task Scheduler task at system start, as LOCAL SERVICE, before anyone signs in                                                                                                          |
| Automatic service recovery            | Task restarts every minute if the process stops (RestartCount 999); the runtime recovers its database and queues on start (Phase 3)                                                    |
| Installation and repair               | Running the same installer again repairs; settings and data are kept                                                                                                                   |
| Safe upgrades                         | Service stopped → hub data backed up and verified (upgrade aborts if it fails) → files replaced → `verify-install` → service started; the runtime refuses a database newer than itself |
| Opening Seramet                       | The runtime has no window. A **Seramet** icon on the desktop and in the Start menu opens the address in `allowedOrigins` in the default browser (`configure-runtime.ps1`)              |
| Uninstall with data choice            | Keep data (default) or remove it; removal refused while sales are not uploaded (`uninstall-check`, exit 3) unless `/FORCE=1`                                                           |
| Terminal and branch registration      | Command line (`/ROLE=terminal`, `/HUB=host:port`, `/LAN=1`); enrolment and pairing as in the [guide](INSTALLATION_GUIDE.md)                                                            |
| Installer integrity                   | `.sha256` next to the installer; `verify-install` checks every installed file against `BUILD.json`; Authenticode once signed                                                           |
| Code signing                          | [CODE_SIGNING.md](CODE_SIGNING.md). For unsigned builds `BUILD.json` says `"signed": false`                                                                                            |

## Automated checks

`scripts/smoke-windows-installer.mjs` runs on the GitHub Windows runner after each build: silent
install as hub → service answers → start-up task with restart → firewall rule Private only →
`verify-install` → integrity check → pairing code beside the running service → TLS on the branch
port → repair keeps configuration → pre-upgrade backup present → uninstall keeping data → data
still there → reinstall over it → uninstall removing data → data and firewall rules gone. Since 0.5.1
it first installs each published version and upgrades it (configuration kept, backup taken), and checks
the Seramet icons.

**Status:** on commit 81ea0e2 the "Windows runtime installer" check built the unsigned installer
(45.9 MiB) on GitHub's Windows runner (windows-2025-vs2026, Node 24.24) and all 23 checks above
passed. That is a disposable virtual machine, not a till: TD-370-WINDOWS-CERT stays open for a
physical till with real printers, a power cut and 8 GB of memory. A version-to-version upgrade is
exercised from 0.5.1.
