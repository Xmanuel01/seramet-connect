# Portions, drinks and goods counts

Owner request, 31 December 2026 ([#477](https://github.com/Xmanuel01/seramet-connect/issues/477)).
A count is one pot of food or one kind of bought goods at one branch, for example 25 portions of
Maharagwe or 48 sodas. Menu items are linked to it, and each sale takes from it.

| Page                                                      | Counts                   | Who enters numbers        | Who sets it up     |
| --------------------------------------------------------- | ------------------------ | ------------------------- | ------------------ |
| Kitchen, Portions (`/portions`)                           | Food made in the kitchen | `kitchen.portions.record` | `inventory.adjust` |
| Inventory, Items, Drinks & goods tab (`/inventory-items`) | Bought to sell as it is  | `inventory.adjust`        | `inventory.adjust` |

Everyone at the branch sees the warnings, and every number under the bell ("See all portions and
drinks"), also without access to those pages.

## Rules

- **Shared pot:** several menu items can take from one count, and one item can take from several
  counts. "Takes" is how many one sale uses, such as 25 shots from a bottle counted in shots.
- **When it counts:** once an item is sent to the kitchen or billed. A held order takes nothing.
  Cancelling an item gives back what that order took. An order from before the count existed never
  adds to it.
- **Every sale counts:** live tills, offline tills when they upload, delivery apps and guest orders.
  The movement is written in the same database transaction as the sale
  (`src/item-counts/sale-counts.ts`).
- **At zero:** a live till cannot add or send it. Sales already made elsewhere are always recorded,
  so the number can go below zero and shows as 0. Paying a bill is never refused. "Stop selling an
  item when none are left" can be switched off for the branch.
- **Low:** fewer than the warning number (5 to start with, one for food and one for goods, and any
  item can have its own). Each device shows one small message in the top bar when items run low and
  again when they sell out. Taps go through it, and the bell keeps the list until more are added.
- **No daily reset:** what is left carries over. Use "Count again" to correct it and "Take off", with
  a reason, for waste.
- Every change is kept in `item_count_movements` with the person, time and order.

## Printers

- Each station's printer gets only the items made there. "Where each category is made" (Printers,
  Kitchen) sets a whole menu category; one item can differ in Menu.
- "Dispatch prints the whole order" adds one more ticket with every item, on the printer that has the
  Dispatch station ticked. Without such a printer no dispatch ticket is created, so the till is never
  held up by it. It also prints where the kitchen uses screens.

## Known limits (#477)

- `KI-477-GOODS-NOT-RECEIVED`: receiving a purchase order does not add to a goods count, and counts
  do not post stock value or cost of sales. Deliveries are typed in on the page.
- `KI-477-GUEST-SOLD-OUT`: the guest QR menu does not mark a sold-out item. The number
  still goes down when the order is recorded.
- `KI-477-HUB-COUNTS`: a till working through a branch PC does not refuse a sold-out item. Its sales
  are taken off when they reach the cloud.
