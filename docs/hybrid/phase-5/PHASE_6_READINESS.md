# Phase 6 readiness assessment

Phase 6 was not defined in the material available to this phase, so this assesses readiness for
any next phase that builds on a branch running on a hub with devices.

| Area                                | Ready? | Why                                                                                     |
| ----------------------------------- | ------ | --------------------------------------------------------------------------------------- |
| Branch hub with devices (API level) | Yes    | Pairing, ceilings, concurrency, reconnection and duplicates tested                      |
| Remote management channel           | Yes    | Durable, audited commands with results; new kinds are additive (inbox CHECK + executor) |
| Installer and update infrastructure | Partly | Scripts and CI exist; needs a Windows run, a signing certificate and an update key      |
| Production use in a restaurant      | No     | L5-1, L5-2, L5-4, L5-5 and the production guard                                         |
| Cloud cost evidence                 | No     | Staging measurements outstanding (L5-9)                                                 |

Recommended order before Phase 6 work starts: (1) merge the chain after review; (2) obtain the
signing certificate and update key; (3) run the Windows smoke and a physical-till drill (power
cut, 24 h and 72 h outage, real printers); (4) wire the POS screens and build the manager screens;
(5) staging measurements on Postgres.
