# Deployment and rollback

Nothing in this PR is merged, deployed or applied to any live database. These steps are for the
owner's release, under the existing controls (owner approval comment for the exact commit,
release gate, `docs/PRODUCTION_READINESS.md`). This file grants no permission.

## Order of release

1. Phase 1 (`hybrid/01-foundation`) and its review fixes (#365) are merged first. Retarget this
   PR to the branch they land on, update it with that branch, and rerun every check on the exact
   candidate.
2. Back up production (existing procedure). Confirm production schema is 46 and the pending
   migration 0046 has been applied (PRR-359-SCHEMA).
3. Apply migration 0047 with the existing migrator (`npm run migrate:postgres`, one transaction,
   advisory lock). It only adds columns with defaults, three tables, two partial indexes, one
   trigger and RLS. It does not rewrite existing rows; on PostgreSQL, adding a column with a
   constant default is a catalogue change.
4. Deploy the Worker built from the approved commit. Production's exact schema gate means the
   previous Worker answers `503` between steps 3 and 4, as for every migration release; keep the
   gap short.
5. Verify (read-only):
   - `SELECT MAX(version) FROM schema_migrations` → 47;
   - `SELECT COUNT(*) FROM tenant_state_read_models WHERE event_capture = 1` → 0;
   - `SELECT COUNT(*) FROM domain_events` and `FROM sync_devices` → 0;
   - a normal sale on the pilot restaurant succeeds and writes no event;
   - `GET /api/seramet/hybrid/status` still reports `mode: cloud`.

Nothing is activated by the release: every restaurant stays cloud-only with capture off until a
platform administrator sets a `cloud-sync` rule in the rollout policy **and** a manager enrolls an
installation. No existing restaurant is migrated, and existing terminals need no installation.

## Activating for a pilot (later, owner decision)

1. Platform administrator: `PUT /api/seramet/platform/hybrid/rollout?tenantId=…` with a rule
   `{ "capability": "cloud-sync", "branchId": "<branch>", "deviceId": "<hardware device>", "enabled": true }`.
2. Manager: `POST /api/seramet/hybrid/sync/v1/devices` for that hardware device with a new
   registration key; hand the one-time credential to the installation.
3. Watch `GET …/sync/v1/monitor` (lag, failures) and the Phase 2 resource queries.

## Disable and rollback

| Situation                              | Action                                                                                                                                                                                                          | Effect                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Stop one installation                  | `POST …/devices/{id}/revoke`, or revoke its hardware device                                                                                                                                                     | Refused on next request; capture off if it was the last.                                  |
| Stop all sync for a restaurant at once | Rollout `PUT` with `cloud-sync` denied (or master `enabled:false`)                                                                                                                                              | Every installation refused immediately. Capture stays on until installations are revoked. |
| Stop event recording                   | Revoke every installation of the restaurant                                                                                                                                                                     | `event_capture = 0`; retention empties the stream within the configured windows.          |
| Application rollback                   | Deploy the previous approved artifact **only together with** the schema it expects, per the exact gate. Because 0047 is additive and older code ignores it, the supported path is fix-forward on schema 47.     | No data loss: events are not accounting records.                                          |
| Schema rollback                        | Not required and not recommended. If ever needed: revoke all installations, confirm capture is 0, then drop `sync_event_failures`, `sync_devices`, `domain_events` and the two columns in a reviewed migration. | No business data is stored in these objects.                                              |

Killing a process or reverting code is never needed to protect accounting here: Phase 2 has no
local authority and no offline writes.
