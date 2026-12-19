# Shared business logic

## Principle

The till does not have its own copy of Seramet's rules. It runs the cloud's commit path:

```
LocalTransactionService.execute
  └─ D1AuthoritativeTransactionRepository.commitMutation      (src/server/database/…)
       └─ applyServerMutation(action, payload, actor)          (src/lib/seramet-repository.ts)
            └─ TransactionEngine.*                              (src/lib/transaction-engine.ts)
```

`commitMutation` is the same function the Worker calls for `POST /api/seramet/transactions/mutate`.
It loads the working set, applies the engine, validates invoice ledgers, writes records,
`mutation_commits` (idempotency), audit rows, Phase 2 domain events and the read-model revision
in one transaction. Locally it runs against SQLite through the D1-compatible adapter, which is
what the existing test suite already does with the same migrations.

## Where rules live today (inventory)

| Rule set                                                                                            | Location                                                                                | Runs on the till?                                               |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Orders, kitchen obligations, bills, splits, payments, receipts, drawers, refunds, delivery, wastage | `transaction-engine.ts`, `seramet-repository.ts`                                        | Yes, unchanged                                                  |
| Pricing, tax and service charge                                                                     | engine with `tax_service_rules` and menu configuration                                  | Yes, unchanged                                                  |
| Inventory movements on sale                                                                         | engine (recipe/stock records in the transaction state)                                  | Yes, unchanged                                                  |
| Ledger postings and invoice ledger validation                                                       | authoritative repository                                                                | Yes, unchanged                                                  |
| Branch scoping and permissions                                                                      | `transaction-branch-scope.ts` (moved from `seramet-api.ts`), `authorizeSerametMutation` | Yes, shared                                                     |
| Menu catalogue for sale                                                                             | `src/server/menu-catalog-read.ts` (moved from `seramet-api.ts`)                         | Yes, shared                                                     |
| PIN verification                                                                                    | `verifyPin` in `src/server/pos-auth-service.ts`                                         | Yes, shared                                                     |
| Kitchen ticket and receipt layout                                                                   | `local-print-bridge` renderers and shared templates                                     | Yes, shared                                                     |
| Business day close, period close, procurement, payroll, M-Pesa/card provider flows, marketplace     | Cloud modules and Postgres functions                                                    | **No**: cloud-only in Phase 3 ([policy](OFFLINE_OPERATIONS.md)) |
| PostgreSQL-only rules                                                                               | Postgres RPCs used by cloud-only modules (period close, reporting)                      | No                                                              |

No business rule was duplicated. The local-only code is policy (which commands may run offline,
cash-only settlement, single-writer ownership), infrastructure and bookkeeping.

## Money

The engine stores amounts as JavaScript numbers in major units and rounds with its own helpers;
the cloud and the till therefore round identically. The local runtime's own money fields
(`local_payment_references.amount_minor`, drawer floats) are integer minor units. Moving the
engine itself to integer minor units is a separate, cloud-wide change and is not part of Phase 3
(TD-PNNN-ENGINE-MONEY).

## Parity evidence

`local-runtime-business-day.integration.test.ts` → "prices, bills and settles the same commands
to the same amounts": six baskets across dine-in, takeaway and delivery are ordered, billed and
settled in cash in the cloud repository, then the same commands run on the till; subtotal, tax,
total and paid match exactly for every bill. Because both sides execute the same functions, a
divergence would indicate configuration drift (different menu or tax rules), which is what the
test detects.
