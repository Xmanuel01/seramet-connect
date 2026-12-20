# POS screens on the branch hub (blocker R-1)

Status: **implemented and tested in node against a real hub; not yet run in a real browser or
on a Windows till.** Nothing is switched on: every branch stays cloud-only until its deployment
stage is PILOT (owner approval), `offline-sales` is requested for it, and its hub holds the
branch's authority lease.

## What changed

| Part                       | File                                     | Change                                                                                                                                                                                                                           |
| -------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hub client                 | `src/lib/hybrid-hub-client.ts`           | Gathers the router's inputs (cloud status, local service health, last authority seen), resolves the mode, holds the hub PIN session, sends requests, follows hub notifications.                                                  |
| Shared sales connection    | `src/hooks/use-transaction-engine.ts`    | Reads, writes and the unconfirmed-order check go to the hub in hub modes; cloud path unchanged in CLOUD_ONLY.                                                                                                                    |
| Menu                       | `src/hooks/use-operational-menu.ts`      | Read from the hub's `GET menu` (same catalogue function and shape) in hub modes.                                                                                                                                                 |
| Hub sign-in                | `src/components/app/HubSignInDialog.tsx` | PIN dialog in `AppShell`, shown only in hub modes when the hub has no session for this person (first use, or after the hub's 30-minute idle limit).                                                                              |
| Status label               | `src/lib/pos-sync-status.ts`, `pos.tsx`  | "Branch hub", "Branch hub · internet down", "Branch hub not answering".                                                                                                                                                          |
| Unconfirmed-order marker   | `src/lib/pos-command-recovery.ts`        | Records where the command was first sent (`target`), so it is retried and checked only there.                                                                                                                                    |
| Hub lookup of a command    | `src/local-runtime/http-server.ts`       | `GET transactions?commandKey=` on the hub, same contract as the cloud's.                                                                                                                                                         |
| Release of `offline-sales` | `src/hybrid/rollout-contract.ts`         | The cloud status may now report `offline-sales` as effective. It can be requested for a branch only at PILOT or later (existing stage check), and it only lets a till look for its hub; the hub still needs the authority lease. |

Every screen that uses `useTransactionEngine` follows the same rule, because the hook is the one
place they send orders, kitchen and bar tickets, bills, payments, refunds, voids, drawer and shift
commands: POS (dine-in, takeaway, delivery, held orders), orders, kitchen, bar, pending, receipts,
delivery and refunds.

## How the till decides

```mermaid
flowchart TD
  A[Screen reads or sends] --> B{Cloud status: offline-sales effective here?<br/>last answer kept per branch}
  B -- no / never answered --> C[CLOUD_ONLY: today's path,<br/>127.0.0.1 never contacted]
  B -- yes --> D{Local service on this computer}
  D -- none / terminal not paired --> C
  D -- answers, authority SHADOW --> C
  D -- answers, LOCAL_AUTHORITY --> E{Internet / cloud}
  E -- reachable --> F[HYBRID_CONNECTED: hub]
  E -- not reachable --> G[HYBRID_DISCONNECTED: hub]
  D -- stopped answering after holding authority --> H[RECOVERY: refuse, say so]
```

- The cloud check result is reused for 5 minutes when cloud-only (10 seconds in hub modes) and
  refreshed in the background, so a cloud-only till never waits for it on a sale. Only a till
  whose branch was last seen released, or a brand-new browser, waits for the first check.
- On a terminal (Phase 5), the same loopback address is the terminal's relay; `terminal/status`
  tells the client it is a terminal, and the hub's health comes through the relay.

## Rules that keep a sale from being recorded twice

1. **Authority decides, not connectivity** (Phase 3 router, unchanged). Losing the internet never
   moves writes to the hub; a hub that stops answering never moves them back to the cloud
   (RECOVERY instead).
2. **No browser offline queue in hub modes.** Offline commands are the hub's job. The browser's
   queue is only used, and only replayed, in CLOUD_ONLY.
3. **Unconfirmed orders are retried and checked where they were sent** (`target` on the
   recovery marker). A cloud order is never re-sent to the hub, and the reverse.
4. **Browser-held cloud commands block hub sales** on that till until a manager resolves them;
   otherwise a sale queued for the cloud could be rung up again on the hub and both recorded.
5. **Same command key on retry**: the hub's idempotency record answers a repeat (`duplicate`).
6. **Revision conflicts** (409 `CONFLICT`): as in the cloud path, the till re-reads the hub and
   resends once with the same key only if nothing the command names changed.
7. **Refusals are not outages**: a 4xx from the hub (M-Pesa while offline, a cloud-only step,
   missing permission) is shown as the hub's message; only no answer or `HUB_UNREACHABLE` counts
   as the hub being unavailable.

## Payments, printing and what stays cloud-only

- Cash settles on the hub. M-Pesa, card and other external tenders are refused by the hub
  (Phase 3 tender rule); the screens show the refusal. Recording an M-Pesa reference offline
  (`payments/references`) has no screen yet.
- Kitchen tickets, bar tickets and receipts print as today through the till's print bridge; their
  print obligations and reprint records are hub commands.
- Day close, period close, suppliers, procurement, payroll, marketplace and guest orders need the
  cloud; under hub authority the screens refuse them with a clear message instead of sending them
  to the fenced cloud.

## Cutover check for each till (before a branch goes to PILOT)

1. Online, open the POS and confirm the sync badge shows no offline commands pending.
2. After the hub takes authority, open the POS: the label reads **Branch hub** and the PIN dialog
   appears once. Allow the browser's local network prompt if Chrome or Edge shows one (an
   administrator can pre-approve the site through the browser's local network access policy).
3. Ring a test sale and void it, then check it on another till.
4. Keep the POS tab open. The page itself still loads from the cloud: during an internet outage an
   open tab keeps selling through the hub, but a reload cannot load the page until the offline POS
   shell exists (TD-370-UI-ROUTING).

## Tested here

- `src/lib/hybrid-hub-client.test.ts` (17): cloud-only never touches loopback; remembered
  release; SHADOW and unpaired terminals stay on the cloud; another branch's status refused;
  internet loss keeps the hub; hub loss after authority goes to RECOVERY; terminal relay and
  unreachable hub; withdrawal of the release; PIN sign-in, session end; refusal vs outage;
  only CORS-allowed headers sent; send rules; status label.
- `src/local-runtime/local-runtime-pos-routing.integration.test.ts` (3), against a real hub with
  the browser's origin: SHADOW → authority → withdrawal; PIN sign-in; drawer, menu, dine-in,
  takeaway, delivery, held order, internet down mid-shift, same-key retry recorded once,
  command lookup, M-Pesa refused as a business rule, cash payments and receipts, a cloud-only
  step refused, supervisor shift close, change notifications; hub stop → RECOVERY → restart.
- `src/lib/pos-command-recovery.test.ts`: the `target` rule.

## Not tested here (needs a real till)

- A real Chrome or Edge on `https://pos.seramet.co.ke` calling `http://127.0.0.1:47821`
  (Private Network Access preflight, Local Network Access prompt, mixed-content rules).
- React rendering of the hook in hub modes (the repository has no browser-hook test harness;
  the rules it calls are tested above) and the browser workflow suite against a hub.
- A Windows hub with two terminals, power cut and real printers (R-4).

See [risks](RISKS_AND_BLOCKERS.md) and `docs/KNOWN_ISSUES.md` (KI-P6-HUB-NOT-ON-POS and the
KI-P6-POS-HUB-\* entries).
