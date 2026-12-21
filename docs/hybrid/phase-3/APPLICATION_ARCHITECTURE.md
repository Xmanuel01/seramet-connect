# Architecture overview and local application architecture

## System view

```mermaid
flowchart LR
  subgraph Browser["Browser (existing POS, unchanged in Phase 3)"]
    UI[POS screens]
    Router["hybrid-execution-router.ts<br/>(rules; not yet wired)"]
  end
  subgraph Till["Windows till: seramet-runtime (Node 22, background service)"]
    API["Local API<br/>127.0.0.1:47821 /local/v1"]
    App["Application services<br/>auth · transactions · authority · print · backup · diagnostics"]
    Domain["Shared domain (same code as cloud)<br/>TransactionEngine · applyServerMutation<br/>D1AuthoritativeTransactionRepository"]
    DB[("SQLite (WAL, synchronous=FULL)<br/>cloud schema 47 + local schema 1")]
    Sync["Sync client<br/>bootstrap · inbound events · held outbox"]
    Print["Print queue<br/>ESC/POS · TCP · Windows spooler"]
    Jobs["Background jobs<br/>sync · print retry · backup · housekeeping"]
  end
  subgraph Cloud["Cloud (Cloudflare Worker + Postgres)"]
    SyncAPI["Phase 2 sync API v1<br/>+ Phase 3 snapshot endpoints"]
    CloudDomain["Same shared domain"]
    PG[(Postgres)]
  end
  Printer[[Kitchen/bar/receipt printers]]
  UI --> Router
  Router -- "cloud-only (today)" --> CloudDomain
  Router -. "local authority (Phase 4 UI)" .-> API
  API --> App --> Domain --> DB
  App --> Print --> Printer
  Jobs --> Sync
  Jobs --> Print
  Sync -- "device credential, HTTPS" --> SyncAPI --> PG
  CloudDomain --> PG
```

The runtime never exposes the database: the only listener is the loopback HTTP API. The POS keeps
calling the cloud exactly as today; nothing routes to the local runtime until the routing module
is wired into the screens (a Phase 4 item, see [routing](FRONTEND_ROUTING.md)).

## Modules

`src/local-runtime/` is a modular monolith with ports and adapters. Business rules never import
SQLite, HTTP or Windows code.

| Layer                     | Module(s)                                                                                                                                                          | Depends on                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- |
| Presentation              | Existing POS (browser); `src/lib/hybrid-execution-router.ts` decides where a request goes                                                                          | Local API contract        |
| Local API                 | `http-server.ts` (routes, validation, origin/host checks, sessions, SSE)                                                                                           | Application services      |
| Application services      | `core.ts` (composition), `transaction-service.ts`, `auth.ts`, `authority.ts`, `print-service.ts`, `backup.ts`, `diagnostics.ts`                                    | Domain, persistence ports |
| Shared domain             | `src/lib/transaction-engine.ts`, `src/lib/seramet-repository.ts` (`applyServerMutation`), `src/lib/transaction-branch-scope.ts`, `src/server/menu-catalog-read.ts` | Nothing local-specific    |
| Local persistence         | `database.ts` (D1-compatible adapter over `node:sqlite`), `local-schema.ts`                                                                                        | `node:sqlite`             |
| Cloud persistence adapter | `src/server/database/authoritative-transaction-repository.ts` runs on either database                                                                              | D1 interface              |
| Event infrastructure      | Phase 2 `src/hybrid/domain-events.ts` capture inside the commit; local `domain_events` is the outbox                                                               | Commit                    |
| Synchronisation           | `cloud-client.ts`, `bootstrap.ts`, `sync-client.ts`, `src/hybrid/snapshot-contract.ts`                                                                             | Sync API v1               |
| Authentication            | `auth.ts` with the cloud's `verifyPin` (`src/server/pos-auth-service.ts`)                                                                                          | Local tables              |
| Printing                  | `print-service.ts`, `bridge-modules.ts` (the bridge's renderers and transports)                                                                                    | Shared ticket templates   |
| Background jobs           | `runtime.ts` (timers), `serial-queue.ts` (one writer)                                                                                                              | Services                  |
| Diagnostics, config, host | `diagnostics.ts`, `config.ts`, `paths.ts`, `instance-lock.ts`, `logger.ts`, `secret-store.ts`, `main.ts`                                                           | -                         |

### One writer

All writes (commands, inbound event pages, staff refreshes, backups) go through one bounded
`SerialQueue` (limit 200). Two commands never race on the same revision, and a backlog is
refused with a clear error rather than queued without end.

### What changed in existing code

Small, behaviour-preserving changes so the cloud and the till share one implementation:

- `transaction-engine.ts`: optional record-id namespace (`configureTransactionRecordIdNamespace`).
  Unset in the cloud, so cloud identifiers are unchanged (tested).
- `seramet-repository.ts` / `authoritative-transaction-repository.ts`: an optional trusted
  `additionalStatements` hook, so local bookkeeping rows commit in the same transaction as the
  business change; paged working-set and by-key readers for the snapshot endpoints.
- `seramet-api.ts`: branch-scope helpers moved to `transaction-branch-scope.ts` and the menu
  catalogue read moved to `menu-catalog-read.ts` (pure moves, shared by the local API).
- `hybrid-sync-api.ts`: four device-authenticated snapshot routes ([sync client](SYNC_CLIENT.md)).
