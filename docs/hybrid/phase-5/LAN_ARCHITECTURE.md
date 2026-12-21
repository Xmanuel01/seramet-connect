# Multi-terminal branch network

## Shape

```
 cloud (Supabase + Cloudflare Worker) ── one HTTPS client per branch ──┐
                                                                         │
   ┌──────────────────────── branch network (LAN) ──────────────────────┼───┐
   │                                                                     │   │
   │   HUB PC  SerametRuntime.exe  role "hub"                            │   │
   │     127.0.0.1:47821  local API (hub's own POS screen)               │   │
   │     0.0.0.0:47823    same API over HTTPS for branch devices  ◄──────┘   │
   │     UDP 47824        discovery answers                                  │
   │     SQLite (WAL)     the branch's ONLY local database                   │
   │     serial write queue · outbound queue · print service · backups       │
   │        ▲            ▲              ▲               ▲                    │
   │   TLS pinned   TLS pinned     TLS pinned      TLS pinned               │
   │        │            │              │               │                    │
   │   Till 2       Supervisor PC   Kitchen screen   Dispatch / bar         │
   │   role "terminal": 127.0.0.1:47821 relay, no business database          │
   └──────────────────────────────────────────────────────────────────────────┘
```

- **Hub**: every Phase 3/4 installation is a hub. Phase 5 adds an optional HTTPS listener
  (`lan.enabled`, off by default) that serves the _same_ routes through the same handler
  (`createLocalApi` in `src/local-runtime/http-server.ts`), so validation, permissions,
  idempotency and the serial write queue are identical for every device.
- **Terminal**: `role: "terminal"`. It runs only a relay (`src/local-runtime/lan/terminal-relay.ts`)
  on the usual local address, so the POS calls the same URL whether it sits on the hub or a
  terminal. A terminal has no business database and never records a sale itself.
- **Why not a database per till**: two databases would each number orders, take payments and
  move stock, and would have to be reconciled. One hub per branch keeps one sequence, one
  payment record and one stock ledger, and the cloud sees one writer per branch (Phase 4's
  authority epoch).

## Real-time updates

Every commit notifies all server-sent-event subscribers on both the loopback and network sides
(`GET /local/v1/events`), so an order taken on one till reaches the kitchen screen at once. The
relay passes the event stream through.

## Concurrency and duplicates

- All writes from all devices go through the hub's single `SerialQueue` and one SQLite
  transaction each; revision checks reject stale writes.
- Every transaction command carries an idempotency key. The relay retries a command only when
  it carries a key (`retrySafe`), and the hub records each key once
  (`local_outbound_commands.idempotency_key UNIQUE`). Tested: the same key sent at once from two
  tills creates one order; the same payment pressed on two tills creates one payment.
- Other POSTs (receipt printing, payment references) are never retried by the relay.

## Discovery

Terminals find the hub by a UDP broadcast (`SERAMET-HUB-DISCOVER/1 <nonce>` to port 47824);
the hub answers with its id, HTTPS port and the first 12 hex digits of its certificate
fingerprint. Discovery is a convenience only: nothing is trusted because of it. A fixed
`terminal.hubAddress` disables it. When the hub's address changes (DHCP), the relay looks again
at most every 30 s and accepts only the same hub id and pinned certificate.

## Reconnection

A terminal that cannot reach the hub answers `503 HUB_UNREACHABLE` with `retryable: true` and
records nothing. Sessions live in the hub's database, so they survive a hub restart. Tested:
hub stopped mid-shift → command refused as unreachable → hub restarted → the same command
retried with its key → recorded once.

## Printing

Printers are driven by the hub's print service (network printers, or printers attached to the
hub). Printers attached by USB to a terminal keep using the existing Seramet Print Bridge on that
terminal (bundled in the installer). Printer disconnection behaviour is Phase 3's (jobs retried
with bounded attempts, marked for review).
