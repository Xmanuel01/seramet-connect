# Payment verification workflow

A cashier's typed reference is never proof of payment.

```mermaid
stateDiagram-v2
  [*] --> MANUALLY_RECORDED_UNVERIFIED: cashier records code + amount on the till (offline ok)
  MANUALLY_RECORDED_UNVERIFIED --> UNVERIFIED_IN_CLOUD: uploaded (POST payment-references)
  UNVERIFIED_IN_CLOUD --> VERIFIED: exactly one provider evidence row with the same code and amount
  UNVERIFIED_IN_CLOUD --> VERIFIED: manager decides VERIFY with reason (payments.reconcile)
  UNVERIFIED_IN_CLOUD --> REJECTED: manager decides REJECT with reason
  UNVERIFIED_IN_CLOUD --> CONFLICT: code already used on another invoice or till
  VERIFIED --> EXTERNALLY_VERIFIED_ON_TILL: inbox PAYMENT_REFERENCE_VERIFIED
  EXTERNALLY_VERIFIED_ON_TILL --> SETTLED: till settles that invoice, that amount, that method, that code
```

- **Recording** (`LocalTransactionService.recordPaymentReference`): needs `payments.collect`;
  code 6–40 characters, normalised; positive amount not above what the invoice still owes minus
  other unverified references; non-cash method; one use per code and method on the till.
- **Evidence** (`hybrid-operations-store.ts`): eligible unmatched inbound provider statement
  lines (`state:externalTransactions`) and bank lines (`payments:bankTransactions`) scoped to
  the branch, currency and configured connection/account. A match needs the same normalized
  code and exact positive amount, no contradictory candidate and no previous use. Reason-only
  manual verification is refused; managers can reject. Already-posted cloud collections
  are deliberately left pending until source-linked allocation avoids double-counting.
- **Re-checking**: on every upload of references and on every inbox read by that till, so
  evidence that arrives later (a statement imported in the afternoon) still verifies the code.
  This was a gap found by the test and fixed.
- **Settlement on the till**: only cash settles offline. A non-cash settlement is allowed only for
  a reference the cloud verified, for exactly that invoice, amount, method and code; the cloud
  replays it under the same rules. Recorded, pending (unverified), verified, settled and rejected
  stay distinct states.
- **Callbacks** cannot duplicate a local payment: the till's settlement is replayed with the till
  command's idempotency key, and the code can be used once per method across the restaurant.
- **Day closing** is refused while a hybrid till has unverified references (`PAYMENTS_UNVERIFIED`).

Tested end to end in "settles an M-Pesa bill only after the cloud matched the reference to
provider evidence": an offline code is refused as a settlement, a second use of the same code is
refused, the evidence row verifies one code and not the other, the till settles the verified
bill, the cloud agrees, the manager rejects the other code, and the closing blocker clears.
Not tested in Phase 4: card slips, refunds confirmed by a provider, settlement-file
reconciliation, and real Daraja callbacks (limitation L-9).
