# ADR-001: Local runtime technology

Status: accepted for Phase 3 (2026-12-19). Deciders: implementation per the owner's Phase 3
directive; to be confirmed by the owner in PR review.

## Context

The till needs a background process that keeps working when the browser closes or the internet
drops: an embedded database, the transaction engine, a local API, printing, sync, backups and
health. Seramet's business rules (pricing, tax, billing, payments, stock, kitchen obligations,
ledger postings) are about 10,800 lines of TypeScript in `src/lib/transaction-engine.ts`,
`src/lib/seramet-repository.ts` and `src/server/database/authoritative-transaction-repository.ts`.
That repository already runs on SQLite in the test suite through a D1-compatible adapter and the
repository's own SQLite-dialect migrations. The existing Windows print bridge
(`local-print-bridge/`) is a Node.js 22 program with ESC/POS rendering and raw TCP and Windows
spooler transports.

## Options evaluated

| Criterion                | Node.js 22+ (chosen)                                                                        | Rust                                                     | Go                             | Electron                                         |
| ------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------ | ------------------------------------------------ |
| Reuse of business rules  | Runs the existing TypeScript unchanged (one implementation)                                 | Rewrite of the engine, or embed a JS engine              | Rewrite of the engine          | Same as Node                                     |
| SQLite                   | Built-in `node:sqlite` (22.5+), no native add-on to compile, ship or rebuild                | rusqlite, mature                                         | modernc/cgo, mature            | Same as Node                                     |
| Memory (measured / typ.) | **80–85 MiB RSS idle, 176 MiB after 300 orders** (measured, Linux, see benchmarks)          | Typically far lower (not measured)                       | Typically lower (not measured) | Adds a Chromium process tree; several hundred MB |
| CPU idle                 | **0.12 %** of one core over 60 s (measured, Linux)                                          | Lower (not measured)                                     | Lower (not measured)           | Higher                                           |
| Start-up                 | **168 ms** to a healthy API including migration check (measured, Linux)                     | Faster                                                   | Faster                         | Slower                                           |
| Windows x64              | Official builds; the print bridge already ships on it                                       | Yes                                                      | Yes                            | Yes                                              |
| Printing                 | Reuses the bridge's ESC/POS encoder and transports directly                                 | New implementation                                       | New implementation             | Same as Node                                     |
| Service support          | Any service host (Task Scheduler foundation now; a signed service wrapper in the installer) | Native                                                   | Native                         | Not a service                                    |
| Maintenance              | Same language, tests and team as the cloud                                                  | Second language and toolchain, two engines to keep equal | Same problem                   | Same as Node plus Chromium updates               |
| Packaging                | One 1.1 MiB ES module + migrations, run by a pinned Node runtime                            | Single binary                                            | Single binary                  | Large installer                                  |

## Decision

Node.js 22.16 or later (x64), with the built-in `node:sqlite` module. The runtime is TypeScript
in `src/local-runtime/`, bundled with `rolldown` (Vite 8's bundler, already installed through `vite`; not a new
dependency, but imported directly by the build script, see TD-PNNN-BUILD-ROLLDOWN) into
`.seramet/local-runtime/seramet-runtime.mjs` (`npm run local-runtime:build`) together with the
migrations and the Windows scripts. No new npm dependency is added. Electron is not used: the POS
stays a web application in the browser, which already exists, and the runtime has no UI.

## Consequences

- Business rules exist once. The local commit path is the cloud commit path on another database,
  so parity is a property of the design and is checked by a test, not maintained by hand.
- Memory is higher than a Rust or Go service would use. The measured idle footprint (80–85 MiB)
  is within the directive's 150 MB idle target; the footprint after a 300-order burst (176 MiB) is
  above it and is tracked as a limitation with its cause (the engine loads the branch working set
  per command; see [benchmarks](RESOURCE_BENCHMARKS.md)).
- `node:sqlite` still prints an "experimental" warning in Node 22. Its API surface used here
  (`DatabaseSync`, prepared statements, `backup()`) is stable in practice; the installer must pin
  a tested Node version and the build records it.
- The runtime must ship with a Node runtime. The installer (Phase 4/5) bundles a pinned
  `node.exe`; Node's single-executable application format is an option to evaluate then.
