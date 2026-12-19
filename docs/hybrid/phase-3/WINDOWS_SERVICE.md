# Windows service foundation

**Verification status: written and reviewed on Linux; NOT run on Windows in Phase 3.** The
runtime itself is platform-neutral Node.js and was exercised on Linux x64 (Node 22.24). The
Windows-specific parts below (Task Scheduler registration, ACLs, DPAPI, the spooler transport
path) have not been executed on a Windows machine and must be certified on a test till before
any pilot.

## Package

`npm run local-runtime:build` → `.seramet/local-runtime/`:

| File                                           | Content                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `seramet-runtime.mjs`                          | The runtime, one ES module (about 1.1 MiB)                        |
| `migrations/`                                  | The 47 SQLite migrations                                          |
| `install-service.ps1`, `uninstall-service.ps1` | Registration scripts                                              |
| `runtime.config.example.json`                  | Example configuration                                             |
| `BUILD.json`                                   | Version, commit, build time, required Node, SHA-256 of every file |

Node.js 22.16+ x64 (`node.exe`) is placed beside the scripts; the installer phase will pin and
ship it.

## Lifecycle

`install-service.ps1` (elevated PowerShell):

1. Checks administrator rights, 64-bit Windows and Node ≥ 22.16.
2. Copies the program to `%ProgramFiles%\Seramet\Runtime` and creates
   `%ProgramData%\Seramet\Runtime` with inheritance removed: SYSTEM and Administrators full
   control, `NT AUTHORITY\LOCAL SERVICE` modify. Data, logs, secrets and backups live there.
3. Registers a Task Scheduler task "Seramet Local Runtime": trigger **at system start-up** (no
   one needs to sign in), principal **LOCAL SERVICE** (low privilege, no network credentials),
   no time limit, a single instance, restart every minute on failure.
4. Starts it and checks `GET /local/v1/health`.

Node is not a native Windows service (no Service Control Manager integration), which is why a
start-up task is used for this foundation. A signed service host (for example a small native
wrapper or WinSW) belongs to the installer phase.

Inside the process (`runtime.ts`), start-up is: single-instance lock (`runtime.lock`, a stale
lock from a dead process is taken over and logged) → open, `quick_check`, migrate → recovery
log → loopback API → background work (sync, printing, backups, housekeeping). Shutdown on
SIGINT, SIGTERM or SIGBREAK: stop accepting requests, stop timers, let queued writes finish,
checkpoint the WAL, close the database, release the lock. An uncaught exception is logged and
the process exits with code 1 for the task's restart policy; committed work is already durable.

## Commands

```
seramet-runtime run                          # the service (default)
seramet-runtime enroll --credential-file F   # store the installation credential
seramet-runtime bootstrap                    # download the branch (resumable)
seramet-runtime status                       # diagnostics as JSON
seramet-runtime integrity-check              # full SQLite integrity check
seramet-runtime backup                       # verified backup now
seramet-runtime verify-backup FILE           # check a backup without touching the database
seramet-runtime restore FILE [--accept-loss] # restore (service stopped)
```

Option `--config FILE` or `SERAMET_RUNTIME_CONFIG`. Exit codes: 0 ok, 1 failure, 2 usage.

## Configuration

`runtime.config.json` (validated with a strict schema at start-up; unknown or unsafe values stop
start-up with a message):

| Key              | Default                                                                         | Notes                                                     |
| ---------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `environment`    | `production`                                                                    | Local authority is refused while this is `production`     |
| `host` / `port`  | `127.0.0.1` / `47821`                                                           | Loopback only                                             |
| `allowedOrigins` | `["https://pos.seramet.co.ke"]`                                                 | Scheme, host and port only                                |
| `cloudBaseUrl`   | none                                                                            | HTTPS required (loopback HTTP allowed outside production) |
| `dataDirectory`  | `%ProgramData%\Seramet\Runtime`                                                 | Protected directory                                       |
| `auth.*`         | 12 h sessions, 30 min idle, 72 h offline authorisation, 5 failures, 15 min lock | Bounded ranges                                            |
| `sync.*`         | enabled, 5 s – 5 min polling, 15 s timeout, 200 per page                        |                                                           |
| `backup.*`       | 60 min, keep 48, encrypted, optional mirror                                     |                                                           |
| `printing.*`     | enabled, 5 attempts                                                             |                                                           |
| `logging.*`      | 5 MiB files, keep 5                                                             | Secret-looking fields are redacted                        |
| `database.*`     | 5 s busy timeout, 256 statements cached, 256 MiB minimum free disk              |                                                           |

No restaurant, branch or device identifier is configured by hand: they come from enrollment.

## Removal

`uninstall-service.ps1` stops and unregisters the task. It leaves `%ProgramData%\Seramet\Runtime`
(the database holds sales that have not been uploaded) unless `-RemoveData` is given.
