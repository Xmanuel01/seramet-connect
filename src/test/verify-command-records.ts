import { afterEach } from "vitest";
import type { ServerActor } from "@/lib/seramet-auth";
import type { TransactionState } from "@/lib/transaction-engine";
import { commandRecordsCheck } from "@/server/database/command-records";

/**
 * In every test, a till command that ran on a selection of the restaurant's records is run again
 * on all of them, and both must change exactly the same records in the same way.
 */
const differences: string[] = [];

// Timing runs of the full-day simulation switch it off: it does every command's work twice more.
if (process.env["SERAMET_SKIP_COMMAND_CHECK"] !== "1")
  commandRecordsCheck.verify = ({ action, selective, complete, returned, expected }) => {
    if (JSON.stringify(selective) === JSON.stringify(complete)) {
      const at = returned.findIndex((record, index) => record !== expected[index]);
      if (at >= 0 || returned.length !== expected.length)
        differences.push(
          `${action} returned another state at ${at}: ${returned[at]?.slice(0, 300)}\n  instead of ${expected[at]?.slice(0, 300)}`,
        );
      return;
    }
    const only = (left: string[], right: string[]) =>
      left.filter((change) => !right.includes(change)).map((change) => change.slice(0, 600));
    differences.push(
      `${action}\n  on selected records: ${only(selective, complete).join("\n    ")}\n  on all records: ${only(complete, selective).join("\n    ")}`,
    );
  };

/**
 * And after every commit: a screen that held the state before it, and is sent only the changes,
 * must end up with exactly what a fresh load would show the same person.
 */
const viewersOf = (permissions: typeof import("@/platform/permissions").permissions) => {
  const everything = Object.values(permissions);
  const hidden: string[] = [
    permissions.reconciliationView,
    permissions.payrollManage,
    permissions.financeView,
  ];
  return [
    { scope: "ALL", permissions: everything },
    { scope: "BRANCH", permissions: everything },
    { scope: "BRANCH", permissions: everything.filter((name) => !hidden.includes(name)) },
    { scope: "BRANCH", permissions: [permissions.ordersView], salesTerminal: false },
  ];
};

/** With a long history each comparison is slow, so then only one commit in ten is compared. */
const LONG_HISTORY = 1_500;
let longCommits = 0;

const seen = (state: TransactionState) => {
  const lines = new Set<string>();
  const add = (group: string, owner: object) => {
    for (const [key, values] of Object.entries(owner))
      if (Array.isArray(values))
        for (const value of values) lines.add(`${group}:${key} ${JSON.stringify(value)}`);
  };
  add("state", state);
  add("payments", state.paymentOperations ?? {});
  return lines;
};

if (process.env["SERAMET_SKIP_COMMAND_CHECK"] !== "1")
  commandRecordsCheck.verifyChanges = async ({ action, before, after, changes, since }) => {
    const size = after.orders.length + after.auditEvents.length + after.journalEntries.length;
    if (size > LONG_HISTORY && longCommits++ % 10) return;
    // Loaded here, because most test files never commit anything.
    const [{ filterStateForActor }, { applyChanges, describeChanges }, { permissions }] =
      await Promise.all([
        import("@/lib/transaction-read-filter"),
        import("@/lib/transaction-state-changes"),
        import("@/platform/permissions"),
      ]);
    const viewers = viewersOf(permissions);
    const tenantId = after.tenantId!;
    const branches = [
      ...new Set([...after.orders, ...after.auditEvents].map((row) => row.branchId)),
    ].slice(0, 2);
    for (const branchId of branches)
      for (const viewer of viewers) {
        const actor = {
          id: "check",
          tenantId,
          branchId,
          branchScope: { type: viewer.scope },
          permissions: viewer.permissions,
          ...(viewer.salesTerminal === false ? { salesTerminal: false } : {}),
        } as unknown as ServerActor;
        const patched = seen(
          applyChanges(
            filterStateForActor(before, actor),
            describeChanges(filterStateForActor(changes.state, actor), changes.keys, since),
          ),
        );
        const fresh = seen(filterStateForActor(after, actor));
        const missing = [...fresh].filter((line) => !patched.has(line));
        const extra = [...patched].filter((line) => !fresh.has(line));
        if (missing.length || extra.length)
          differences.push(
            `${action}: changes sent to ${viewer.scope}/${viewer.permissions.length} differ from a fresh load\n  missing: ${missing.slice(0, 3).join("\n    ").slice(0, 900)}\n  extra: ${extra.slice(0, 3).join("\n    ").slice(0, 900)}`,
          );
      }
  };

/**
 * What a till loads must show the same current work as the whole state: every open order and
 * unsettled bill, what is not billed yet, tables, drawers, stock, and the next numbers.
 */
let longOpenChecks = 0;
if (process.env["SERAMET_SKIP_COMMAND_CHECK"] !== "1")
  commandRecordsCheck.verifyOpenRecords = async ({ action, open, whole }) => {
    if (!open) {
      differences.push(`${action}: the open records could not be read`);
      return;
    }
    const size = whole.orders.length + whole.auditEvents.length + whole.journalEntries.length;
    if (size > LONG_HISTORY && longOpenChecks++ % 10) return;
    const [{ pendingPosOrders }, { nextTransactionRecordId }, { upcomingScheduledOrders }] =
      await Promise.all([
        import("@/lib/pos-workflow"),
        import("@/lib/transaction-engine"),
        import("@/orders/scheduled-orders"),
      ]);
    const shown = (state: TransactionState) => {
      const orders = state.orders.filter(
        (order) => !["PAID", "CANCELLED", "REFUNDED"].includes(order.status),
      );
      const payments = state.paymentOperations;
      const rows = (values: readonly unknown[] | undefined) =>
        (values ?? []).map((value) => JSON.stringify(value)).sort();
      return {
        orders: rows(orders),
        unpaidBills: rows(
          state.bills.filter((bill) => !["PAID", "VOID", "MERGED", "SPLIT"].includes(bill.status)),
        ),
        pending: rows(pendingPosOrders(state.orders, state.bills)),
        scheduled: [...new Set(state.orders.map((order) => order.branchId ?? ""))]
          .sort()
          .flatMap((branchId) => rows(upcomingScheduledOrders(state.orders, branchId))),
        next: [
          nextTransactionRecordId("ORD", state.orders),
          nextTransactionRecordId("INV", state.bills),
          nextTransactionRecordId("RCP", state.receipts),
        ],
        inventory: rows(state.inventory),
        recipes: rows(state.recipes),
        drawers: rows(payments?.drawerSessions.filter((drawer) => drawer.status === "OPEN")),
        cashRequests: rows(payments?.cashRequests?.filter((row) => row.status === "PENDING")),
        policies: rows(payments?.closingPolicies),
      };
    };
    const [part, all] = [shown(open), shown(whole)];
    for (const key of Object.keys(all) as Array<keyof typeof all>)
      if (JSON.stringify(part[key]) !== JSON.stringify(all[key]))
        differences.push(
          `${action}: ${key} on a till differ\n  open records: ${JSON.stringify(part[key]).slice(0, 600)}\n  whole state: ${JSON.stringify(all[key]).slice(0, 600)}`,
        );
  };

/** A command that read only part of the records must have picked the same ones as from all. */
if (process.env["SERAMET_SKIP_COMMAND_CHECK"] !== "1")
  commandRecordsCheck.verifyRead = ({ action, read, expected }) => {
    const missing = expected.filter((name) => !read.includes(name));
    const extra = read.filter((name) => !expected.includes(name));
    if (missing.length || extra.length)
      differences.push(
        `${action} read other records: missing ${missing.slice(0, 12).join(", ")}; extra ${extra.slice(0, 12).join(", ")}`,
      );
  };

afterEach(() => {
  const found = differences.splice(0);
  if (found.length)
    throw new Error(`A command gave a different result on selected records:\n${found.join("\n")}`);
});
