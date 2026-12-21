# Security (Phase 5)

| Threat                                        | Control                                                                                                                                                             | Test                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Someone on the restaurant Wi-Fi calls the hub | Every network route except pairing and a minimal health answer needs a device credential; then a PIN session bound to that device                                   | "pairs a device once…"                                                             |
| A fake hub on the network                     | Devices pin the hub's exact certificate; the pairing code is only sent after the fingerprint check matches                                                          | wrong check → `HUB_IDENTITY_MISMATCH`, code still unused                           |
| Hub certificate replaced                      | Pinned connection refuses it (`HUB_IDENTITY_MISMATCH`) until the device is paired again                                                                             | "refuses a device paired with another hub…"                                        |
| Stolen till                                   | Revoke the device: credential and its sessions end at once                                                                                                          | "ends a removed device's credential…"                                              |
| Kitchen screen used to take money             | Device ceilings                                                                                                                                                     | "keeps kitchen, bar and waiter devices to their own work"                          |
| Guessing pairing codes                        | 60-bit single-use codes, 10-minute expiry, lockout per address                                                                                                      | "locks pairing after repeated wrong codes"                                         |
| Token reuse across devices                    | Sessions bound to the device                                                                                                                                        | covered in the pairing test                                                        |
| Cross-tenant / cross-branch                   | A hub serves one installation's tenant and branch; credentials are per hub; cloud commands check the device belongs to the branch                                   | credential from another hub → `TERMINAL_UNKNOWN`; command for another branch → 404 |
| Eavesdropping on the LAN                      | TLS 1.2+ with ECDSA P-256; no plaintext network listener                                                                                                            | —                                                                                  |
| Discovery spoofing                            | Discovery answers carry no secret and are never trusted; pinning decides                                                                                            | —                                                                                  |
| Browser pages abusing a terminal's local API  | Same loopback host/origin/JSON rules as the hub                                                                                                                     | relay reuses the Phase 3 checks                                                    |
| Credentials in the installer                  | None: the installer carries no cloud credential, service-role key, signing key or certificate; each installation enrols with its own credential                     | `BUILD.json` file list                                                             |
| Tampered update                               | Ed25519-signed manifest + SHA-256/size + Windows Authenticode check before any installer runs                                                                       | unit tests "signed updates"                                                        |
| Remote command abuse                          | Cloud route needs `devices.activate`, full sign-in, branch scope; commands are bounded (none edits money or stock), expire, run once, and are audited on both sides | "remote management from the cloud"                                                 |

Secrets on Windows (device credential, hub key, session pepper, backup key) are sealed with DPAPI
in the **LocalMachine** scope and protected by the data folder's ACL (LOCAL SERVICE, SYSTEM and
Administrators only). Phase 3 used the CurrentUser scope, which made every secret the service
created unreadable to an administrator's command line on the same PC and the other way round
(pairing codes, enrolment and key export run from an administrator prompt); this was found while
preparing the Windows checks and fixed here (KI-P5-DPAPI-SCOPE). Older CurrentUser secrets are
still read. DPAPI reads are cached in the process, so the relay does not start PowerShell per
request. Firewall rules open the hub's ports on the **Private** profile only.

Residual risks: see [known limitations](KNOWN_LIMITATIONS.md) (L5-3 browser devices, L5-6
certificate rotation).
