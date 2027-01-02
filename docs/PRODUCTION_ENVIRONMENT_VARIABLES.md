# Production Environment Variables

No secret values belong in this document, source control, browser variables or generated client
bundles.

| Name                                     | Location                 | Secret | Purpose                                                                                                 |
| ---------------------------------------- | ------------------------ | ------ | ------------------------------------------------------------------------------------------------------- |
| `SERAMET_ENVIRONMENT`                    | Worker variable          | No     | `staging` or `production`                                                                               |
| `SERAMET_DATABASE_PROVIDER`              | Worker variable          | No     | Must be `postgres`                                                                                      |
| `SERAMET_HYPERDRIVE`                     | Worker binding           | Yes    | Hyperdrive PostgreSQL connection                                                                        |
| `SERAMET_WORK_QUEUE`                     | Queue binding            | No     | Durable job producer/consumer                                                                           |
| `SERAMET_OBJECTS`                        | R2 binding               | No     | Tenant object storage                                                                                   |
| `SERAMET_IDENTITY_PROVIDER`              | Worker variable          | No     | Must be `supabase`                                                                                      |
| `SERAMET_SUPABASE_URL`                   | Worker variable          | No     | Trusted Auth project URL                                                                                |
| `SERAMET_SUPABASE_PUBLISHABLE_KEY`       | Worker variable          | No     | Public Auth API key; not DB authority                                                                   |
| `SERAMET_PUBLIC_ORIGIN`                  | Worker variable          | No     | Canonical HTTPS application origin                                                                      |
| `SERAMET_CALLBACK_BASE_URL`              | Worker variable          | No     | Trusted HTTPS callback origin                                                                           |
| `SERAMET_ALLOWED_ORIGINS`                | Worker variable          | No     | Explicit browser origins                                                                                |
| `SERAMET_JWT_SECRET`                     | Worker secret            | Yes    | Guest capability-token signing secret                                                                   |
| `SERAMET_SECRET_STORE`                   | Worker variable          | No     | Managed secret-store selector                                                                           |
| `SERAMET_BUILD_ID`                       | Worker variable          | No     | Immutable release identifier                                                                            |
| `SERAMET_APP_VERSION`                    | Worker variable          | No     | Application version                                                                                     |
| `SERAMET_GOOGLE_PLACES_API_KEY`          | Optional Worker secret   | Yes    | Server-only Place Details key for merchant-delivery print-time enrichment; unused without branch opt-in |
| `SERAMET_GOOGLE_PLACES_RECEIPT_BRANCHES` | Optional Worker variable | No     | Exact comma-separated `tenantId/branchId` pairs; absent means disabled                                  |
| `SERAMET_POSTGRES_URL`                   | CI secret only           | Yes    | Direct migration connection; never a Worker var                                                         |

Production must set `SERAMET_REQUIRE_BEARER=true`, `SERAMET_ENABLE_DEV_AUTH=false`,
`SERAMET_ENABLE_LOCAL_DATABASE=false`, and `SERAMET_ALLOW_TEST_PROVIDERS=false`. Readiness fails
closed when required bindings are absent or origins are not HTTPS.

### Optional Uber receipt address resolution

Before setting the allowlist, obtain approval of Google Maps Platform terms for the printed receipt
and bridge spool use, restrict the key to Places API (New), set billing/quota limits, and enable only
the authorized branches. Never put the key in a browser variable or source control. The lookup
requests only display name and formatted address (Google may charge at the Pro tier); the provider
place ID is the only order-derived input. A lookup is attempted only when rendering a merchant-delivery
slip without a full provider address. It is transient, attributed on the slip, has a 1.5-second timeout
and no application cache or retry. If not enabled or unavailable, the receipt includes a separately
labelled Maps QR rather than inventing an address. Do not remove or weaken signed print identity
or reservation safeguards if a different lookup result prevents reauthorizing a previous grant.
