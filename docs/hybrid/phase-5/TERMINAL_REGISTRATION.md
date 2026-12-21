# Registering branch devices

## Pairing

1. A manager on the hub (loopback) or a SUPERVISOR device creates a code:
   `POST /local/v1/lan/pairing-codes {terminalType, name, allowedWorkflows?}` (permission
   `devices.activate`), or on the hub PC: `SerametRuntime.exe pairing-code --type CASHIER --name "Till 2"`.
   The answer has the code (`XXXX-XXXX-XXXX`, 60 bits, single use, 10 minutes by default) and the
   **hub check**: the first 12 hex digits of the hub certificate's SHA-256 fingerprint.
2. On the device: `SerametRuntime.exe pair --code XXXX-XXXX-XXXX --check 1a2b3c4d5e6f [--hub 192.168.1.20:47823]`
   or `POST http://127.0.0.1:47821/local/v1/terminal/pair`.
3. The device reads the hub's certificate without trusting it, compares it with the check value,
   and only then sends the code — over a connection pinned to that exact certificate. The hub
   returns a device credential (`stl1.` + 256 random bits). The device keeps it in its secret
   store (DPAPI on Windows); the hub stores only an HMAC of it.

Wrong codes are counted per network address: 5 failures lock pairing from that address for 15
minutes (configurable, bounded). Every attempt is in `local_audit_log`.

## Device types and ceilings

| Type                         | Default workflows                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| CASHIER                      | order, kitchen, billing, payment, drawer, refund, delivery, inventory                                          |
| SUPERVISOR                   | all, plus manager routes (diagnostics, backups, sync, reconciliation, authority, device management, readiness) |
| KITCHEN_DISPLAY, BAR_DISPLAY | kitchen                                                                                                        |
| DISPATCH                     | kitchen, delivery                                                                                              |
| WAITER                       | order, billing                                                                                                 |

The list is the device's _ceiling_; a restaurant can narrow or widen it per device at pairing
(e.g. a waiter tablet that also takes cash). The signed-in person's own permissions still apply
under it. Hub set-up routes (`installation/*`) are never available over the network.

## Sessions are bound to the device

A PIN session signed in on a device is stored with that device's id (`local_sessions.terminal_id`)
and is refused from any other device or from the hub's loopback API, and the other way round.

## Revocation

`POST /local/v1/lan/terminals/revoke {terminalId, reason}`, `SerametRuntime.exe revoke-terminal ID --reason R`,
or remotely (`REMOTE_REVOKE_TERMINAL`). The credential stops at once and every session signed in on
that device is revoked in the same transaction. The device's status shows `REVOKED`.
