# Identity, Device and Branch Threat Model

## Assets and trust boundaries

Protected assets include tenant configuration, employee identities, device credentials, POS sessions, PIN credentials, branch assignments, operational records and ownership authority. Trust boundaries exist between the public browser, activated POS device, external identity provider, Seramet API, authoritative database and background runtime.

## Primary abuse cases

| Threat | Control |
| --- | --- |
| Internet PIN guessing | Since SEC-358 (owner request, 18 Dec 2026) staff may sign in with email or employee code and PIN from any device, so a PIN can be tried from the internet. Per-account failure counters and lockout apply, plus caps of 30 tries per network and 10 per identifier every 15 minutes for sign-ins without a till. A locked, revoked or retired till credential is still refused. Sessions without a till carry no device and cannot sell, invoice, take payments or handle cash via a staff PIN, even for the owner. |
| Employee enumeration | Unknown employee and wrong PIN return the same public error; employee tiles are opt-in and branch scoped. |
| Stolen browser state | Device and POS credentials are opaque HttpOnly cookies; server-side digests, status and versions remain authoritative and revocable. |
| POS PIN used for administration | Sensitive setup, role, employee, ownership and device mutations require full authentication. |
| Tenant or branch header tampering | The server resolves membership and assignments, validates requested scope and requires explicit branch-switch/all-branch permissions. |
| Duplicate registration or branch submission | Request hash plus scoped idempotency key replays equivalent success and rejects changed payloads. Database uniqueness is the final guard. |
| Duplicate first branch | Registration creates one marked bootstrap branch; onboarding updates that identifier and hides additional creation until activation. |
| Final owner removal | Database triggers reject ending, deleting or disabling the final active owner. |
| Unauthorized ownership transfer | Active ownership, permission, recently issued full session, verified target identity, explicit phrase and reason are required. Sessions are revoked after transfer. |
| PIN disclosure | Only salted KDF output and metadata are stored. APIs, audit, diagnostics and employee lists exclude PIN material. |
| Cross-branch employee login | The employee must be assigned to the activated device's branch and is issued a single-branch POS actor. |
| Partial branch provisioning | Branch, profile, hierarchy, closure, warehouse, owner assignments, idempotency record and audit are one database batch. |
| Destructive duplicate cleanup | Dry-run dependency counts precede action. Only empty candidates can be closed automatically; operational data is never deleted. |

## Residual risks

- A short PIN has limited entropy. Rate controls, lockout and short sessions are mandatory compensating controls. Since SEC-358, device binding protects only selling, payments and cash, not sign-in itself. Anyone who knows a staff email or code can lock that person out for the lockout period by entering wrong PINs. Businesses using 4-digit PINs are the weakest case and should move to 6 digits.
- Email and employee code are unique only within one business. A sign-in without a till uses the PIN to choose between businesses; a true tie, or a staff member with several branches and no main branch, is refused, and only after the PIN is proven, so the response does not reveal which identifiers exist. Locked matches count for ambiguity. More than five candidates returns the same failure as an unknown identifier; use a unique email or the enrolled till.
- Browser cookies are bearer credentials. TLS, secure cookie deployment, endpoint origin checks and rapid revocation remain required.
- Shared POS terminals require physical controls and prompt manual locking.
- Offline employee PIN verification is intentionally not implemented. Authentication fails closed when the server is unavailable.
- Ownership transfer depends on external identity security. MFA and provider session policy should be enabled before pilot.
- The active account owner may sell and take payments from a browser with full account authentication, not only an enrolled POS terminal (owner decision, 30 October 2026). Ownership is read from the authoritative `account_owners` record, so other administrators, managers and email-invited staff still need an enrolled terminal. A compromised owner login can therefore take payments from anywhere, so owner MFA should be treated as required before pilot.

