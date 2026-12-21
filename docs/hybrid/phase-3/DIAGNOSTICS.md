# Diagnostics

`GET /local/v1/diagnostics` (`settings.branch.manage`) and `seramet-runtime status`. Computed on
request; nothing is sent to the cloud. No customer, payment instrument, token or credential data
(tested).

| Section                       | Fields                                                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `runtime`                     | version, API version, Node version, platform, environment, CPU % since the last read, RSS, heap, uptime           |
| `installation`                | state, tenant, branch, device, record namespace                                                                   |
| `authority`                   | mode, epoch, granted by and when, reason (no fencing token)                                                       |
| `database`                    | schema versions, file and WAL size, free disk, write-queue depth and longest wait                                 |
| `sync`                        | inbound checkpoint, cloud head, configuration revision, consecutive failures, last success, last error, next poll |
| `outbound`                    | HELD count, oldest unuploaded commit, high-water mark, `uploadEnabled: false`                                     |
| `printing`                    | job counts by status (PENDING, SENT, FAILED, UNCERTAIN …)                                                         |
| `backup`                      | last backup time and size                                                                                         |
| `unverifiedPaymentReferences` | count of offline M-Pesa/card references waiting for verification                                                  |

`GET /local/v1/health` (no sign-in) gives the minimum a monitor needs: version, installation
state, authority mode, database state. Logs: `%ProgramData%\Seramet\Runtime\logs\runtime.log`,
JSON lines, rotated at 5 MiB, 5 files kept.
