# Marketplace integration workflow

**What Phase 4 implements is the hybrid side only. No marketplace provider was called, simulated
or tested in Phase 4.** Uber Eats, Glovo and Bolt Food integration code stays as it is in the cloud.

```mermaid
sequenceDiagram
  participant P as Marketplace provider
  participant C as Cloud (existing webhook handler)
  participant T as Till
  P->>C: order webhook (provider dedup by external id, existing)
  C->>C: create order (cloud-owned record) → domain event pos.order.created
  T->>C: GET events (next poll, or after reconnect)
  C-->>T: order record → kitchen routing on the till (Phase 3 printing)
  T->>C: commands/delegate (accept, status, cancel) while online, under the till's epoch
  C->>P: provider status call (existing code, cloud only)
  Note over T,C: offline: the till cannot change the order (CLOUD_RECORD_NEEDS_CONNECTION)
  Note over C: branch status alert ORDERS_NOT_DELIVERED_TO_TILL while the till is not online
```

| Requirement                                          | Phase 4 state                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhooks received by the cloud                       | unchanged (cloud only)                                                                                                                                                                                                                         |
| External id mapping, duplicate webhooks              | unchanged, existing provider handlers                                                                                                                                                                                                          |
| Durable delivery to the branch                       | the order is a cloud record; the till receives it through the event stream and catches up after outages (checkpointed, at-least-once)                                                                                                          |
| Changes from the till                                | delegated to the cloud while online, under the till's epoch, idempotent by key (tested: "fences cloud writes … and forwards its changes to cloud records")                                                                                     |
| No false acknowledgement                             | Phase 4 adds no acknowledgement to providers. Whether the existing handlers acknowledge on receipt or on acceptance is unchanged and was not reviewed for hybrid branches (limitation L-7).                                                    |
| Visibility when an order cannot reach the restaurant | `GET branches/{id}/status` → `undeliveredOrders` and alert `ORDERS_NOT_DELIVERED_TO_TILL` when the till is not online. The count includes every new order event the till has not pulled, so it is an upper bound; it is not covered by a test. |
| Credentials, branch mappings                         | unchanged, configuration in the cloud; nothing hardcoded by Phase 4                                                                                                                                                                            |
