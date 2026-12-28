# POS screens on the branch hub (blocker R-1)

Status: **implemented and tested in node against a real hub; not yet run in a real browser or
on a Windows till.** Nothing is switched on: every branch stays cloud-only until its deployment
stage is PILOT (owner approval), `offline-sales` is requested for it, and its hub holds the
branch's authority lease.

## What changed

| Part                       | File                                                                                                                             | Change                                                                                                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hub client                 | `src/lib/hybrid-hub-client.ts`                                                                                                   | Gathers the router's inputs (cloud status, local service health, last authority seen), resolves the mode, holds the hub PIN session, sends requests, follows hub notifications.                                                  |
| Shared sales connection    | `src/hooks/use-transaction-engine.ts`                                                                                            | Reads, writes and the unconfirmed-order check go to the hub in hub modes; cloud path unchanged in CLOUD_ONLY.                                                                                                                    |
| Menu                       | `src/hooks/use-operational-menu.ts`                                                                                              | Read from the hub's `GET menu` (same catalogue function and shape) in hub modes.                                                                                                                                                 |
| Hub sign-in                | `src/components/app/HubSignInDialog.tsx`                                                                                         | PIN dialog in `AppShell`, shown only in hub modes when the hub has no session for this person (first use, or after the hub's 30-minute idle limit).                                                                              |
| Status label               | `src/lib/pos-sync-status.ts`, `pos.tsx`                                                                                          | "Branch hub", "Branch hub · internet down", "Branch hub not answering".                                                                                                                                                          |
| Unconfirmed-order marker   | `src/lib/pos-command-recovery.ts`                                                                                                | Records where the command was first sent (`target`), so it is retried and checked only there.                                                                                                                                    |
| Hub lookup of a command    | `src/local-runtime/http-server.ts`                                                                                               | `GET transactions?commandKey=` on the hub, same contract as the cloud's.                                                                                                                                                         |
| Release of `offline-sales` | `src/hybrid/rollout-contract.ts`                                                                                                 | The cloud status may now report `offline-sales` as effective. It can be requested for a branch only at PILOT or later (existing stage check), and it only lets a till look for its hub; the hub still needs the authority lease. |
| Page security rule         | `src/server.ts`                                                                                                                  | The page's Content-Security-Policy now lets it call `127.0.0.1:47821` / `localhost:47821` (it allowed only the print bridge, so a browser would have blocked every hub request).                                                 |
| Offline page               | `public/pos-offline-sw.js`, `src/lib/pos-offline-shell.ts`, `src/lib/app-context.tsx`, `src/components/auth/OfflineHubStart.tsx` | See [offline page](#offline-page).                                                                                                                                                                                               |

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
- While the hub holds the branch it prints kitchen and bar tickets, bills, invoices and receipts
  itself (`POST print/document`, `src/lib/hub-printing.ts`), with or without internet. The screen
  names the record; the hub draws it from its own copy with the layouts the cloud uses. Until
  2026-12-28 these went through `/api/seramet/printing/authorize` and failed without internet.
- Not there yet: the logo, image-mode layouts and the M-Pesa QR print only when selling online.
- Day close, period close, suppliers, procurement, payroll, marketplace and guest orders need the
  cloud; under hub authority the screens refuse them with a clear message instead of sending them
  to the fenced cloud.

## Cutover check for each till (before a branch goes to PILOT)

1. Online, open the POS and confirm the sync badge shows no offline commands pending.
2. After the hub takes authority, open the POS: the label reads **Branch hub** and the PIN dialog
   appears once. Allow the browser's local network prompt if Chrome or Edge shows one (an
   administrator can pre-approve the site through the browser's local network access policy).
3. Ring a test sale and void it, then check it on another till.
4. While online, open the POS on that till and leave it for a minute: it saves the other selling
   pages for outages by itself.

## Offline page

So a till can reload, or reopen after a power cut, during an internet outage and keep selling
through the hub. Only on tills whose branch is released for hub selling and whose hub holds the
branch; cloud-only tills register nothing and keep nothing, and a till whose branch goes back to
the cloud removes both parts at its next cloud start.

1. **Copy of the selling pages** (`public/pos-offline-sw.js`, a service worker registered at `/`
   after a cloud start on a hub till). Selling pages (`/pos`, `/orders`, `/kitchen`, `/bar`,
   `/pending`, `/invoices`, `/receipts`, `/delivery`, `/refunds`): network first, with a 4-second limit, then
   the saved copy. Hashed build files (`/assets/*`): saved copy first. Icons and manifests:
   network first. A new Seramet version drops the old version's build files. The worker also saves the
   selling pages nobody opened yet, with the files each names, once per version. It never stores or
   answers `/api/*`, other sites, writes, or any other page.
2. **Start-up record** (`src/lib/pos-offline-shell.ts`, kept in the browser's IndexedDB): the
   signed-in person (no tokens) and the restaurant set-up the cloud returned at the last
   successful start. Used only when the cloud cannot be reached, the record is at most 72 hours
   old (the hub's offline authorisation period), it is for the restaurant last used in this
   browser, and the hub on this computer holds the branch. Removed on sign-out and when a
   sign-in is rejected.
3. **Who can open it**:
   - Same tab reloaded (the interactive sign-in is still in the tab): the POS opens as the same
     person; the hub asks for their PIN if its session ended.
   - Browser restarted (power cut, tab closed): only the person saved on the till can open it, by
     entering their PIN, which the hub checks. Anyone else signs in once the internet is back
     (KI-P6-OFFLINE-START-ONE-PERSON).
4. When the internet returns, the app checks the session with the cloud and reloads the set-up.
   A cloud session that expired during the outage sends the person to sign in again, as today.
5. **A tab opened by a hub PIN check** (3, second case) never takes on the browser's cloud
   session cookie, which may belong to whoever last signed in to the cloud on this till. While
   its hub session lasts, the tab keeps the PIN person, also after the internet returns, and the
   browser refuses its requests to the cloud API (`installHubPinCloudGuard` in
   `src/lib/auth-client.ts`; public sign-in and sign-out routes stay open), so the till keeps
   selling through the hub. When the person signs out, or the hub session ends or expires, the
   tab is treated as newly opened: with internet, the cloud sign-in page; without, the PIN check
   of 3. A cloud sign-in in the tab replaces the hub PIN check.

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
- `src/lib/pos-offline-sw.test.ts` (4): the service worker in a sandbox: saved page and files
  open offline, an unsaved selling page falls back to the POS page, a new version drops old files,
  API, other sites, writes and other pages untouched, redirects and errors never saved.
- `src/lib/pos-offline-shell.test.ts` (8): page and record kept only on hub tills and removed on
  cloud-only ones; offline start only while the hub holds the branch, not for SHADOW, a stopped
  hub, an old record, another restaurant, or a restart while the cloud answers.

## Not tested here (needs a real till)

- A real Chrome or Edge on `https://pos.seramet.co.ke` calling `http://127.0.0.1:47821`
  (Private Network Access preflight, Local Network Access prompt, mixed-content rules).
- React rendering of the hook and the offline start in hub modes (the repository has no
  browser-hook test harness; the rules they call are tested above) and the browser workflow suite
  against a hub.
- The service worker in a real Chrome or Edge: install, the copy surviving a restart, and the
  page opening with the network cable out.
- A Windows hub with two terminals, power cut and real printers (R-4).

See [risks](RISKS_AND_BLOCKERS.md) and `docs/KNOWN_ISSUES.md` (KI-P6-HUB-NOT-ON-POS and the
KI-P6-POS-HUB-\* entries).
