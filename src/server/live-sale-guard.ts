import type { OrderDraft, TransactionLine, TransactionState } from "@/lib/transaction-engine";
import { usesOnlinePrice } from "@/lib/online-order-channels";
import { posDraftActions } from "@/lib/transaction-branch-scope";
import { ruleAmountMinor, vatTotals, type VatRule } from "@/lib/vat-rules";
import { parseMajorAmount, sumMinor } from "@/payments/money";
import { mpesaReferenceProblem } from "@/payments/payment-reference";
import { posInvoicePricing } from "@/payments/pos-invoice-components";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import type { D1Database } from "@/server/database/d1";
import { ServerOperationError } from "@/server/errors";
import { onlinePriceOf, readPricingRules } from "@/server/menu-catalog-read";

/**
 * What the server checks on a sale before it runs the command, so a changed or altered request
 * cannot decide its own price (TD-011):
 *
 * - each new line is an item on the branch's menu, at the branch's price for that channel;
 * - the channel is switched on, and has its table when it needs one;
 * - the order's VAT and total are worked out here from its lines, not taken from the till.
 *
 * Only for commands sent live. A sale made while the till was offline has already happened, so
 * it is recorded as it was and its price differences are noted by `catalogueDifferences`.
 * Orders from a connected app or a guest's phone carry prices the server set earlier.
 */
const MAX_LINE_QUANTITY = 1_000;

type MenuRow = {
  id: string;
  name: string;
  currency: string;
  tax_rule_id: string | null;
  service_charge_applicable: number;
  price_minor: number | null;
  payload_json: unknown;
  on_sale: number;
};

export type SaleMenu = { items: Map<string, MenuRow>; rules: VatRule[] };

type SalePayload = {
  orderId?: string;
  draft?: OrderDraft;
  input?: { paymentMethodId?: string; reference?: string };
};

function refuse(message: string): never {
  throw new ServerOperationError("VALIDATION_FAILED", 400, message);
}

const draftOf = (action: string, payload: unknown) =>
  posDraftActions.has(action) ? (payload as SalePayload | undefined)?.draft : undefined;

/** The menu rows and tax rules an order draft needs; read alongside the state, not after it. */
export async function readSaleMenu(
  db: D1Database,
  input: { tenantId: string; action: string; payload: unknown; branchId: string },
): Promise<SaleMenu | undefined> {
  const lines = draftOf(input.action, input.payload)?.lines;
  if (!Array.isArray(lines)) return undefined;
  const ids = [...new Set(lines.map((line) => line?.productId).filter((id) => Boolean(id)))];
  const [rows, rules] = await Promise.all([
    db
      .prepare(
        `SELECT m.id,m.name,m.currency,m.tax_rule_id,m.service_charge_applicable,m.payload_json,
                COALESCE(bs.selling_price_minor,m.selling_price_minor) AS price_minor,
                CASE WHEN m.active=1 AND m.sellable=1 AND bs.available=1 THEN 1 ELSE 0 END AS on_sale
         FROM menu_catalog_items m
         LEFT JOIN menu_item_branch_settings bs ON bs.tenant_id=m.tenant_id
           AND bs.menu_item_id=m.id AND bs.branch_id=?
         WHERE m.tenant_id=? AND m.id IN (SELECT value FROM json_each(CAST(? AS TEXT)))`,
      )
      .bind(input.branchId, input.tenantId, JSON.stringify(ids))
      .all<MenuRow>(),
    readPricingRules(db, input),
  ]);
  return { items: new Map((rows.results ?? []).map((row) => [row.id, row])), rules };
}

function checkLine(
  line: TransactionLine,
  stored: TransactionLine | undefined,
  menu: SaleMenu,
  onlinePrices: boolean,
  action: string,
) {
  const name = String(line.name ?? "This item").slice(0, 120);
  if (
    !Number.isInteger(line.quantity) ||
    line.quantity > MAX_LINE_QUANTITY ||
    line.quantity < (action === "amendKitchenOrder" ? 0 : 1)
  )
    refuse(`Enter a whole quantity from 1 to ${MAX_LINE_QUANTITY} for ${name}.`);
  // Already on the order at this price: it was checked when it was added.
  if (
    stored &&
    stored.productId === line.productId &&
    stored.name === line.name &&
    stored.unitPrice === line.unitPrice
  )
    return;
  const item = line.productId ? menu.items.get(line.productId) : undefined;
  if (!item || Number(item.on_sale) !== 1 || item.name.trim() !== name.trim())
    refuse(`${name} is no longer on the menu. Remove it and add it again.`);
  if (item.price_minor === null) refuse(`${name} has no price. Set one in the menu first.`);
  const online = onlinePrices ? onlinePriceOf(item.payload_json) : null;
  const priceMinor = online ?? Number(item.price_minor);
  let askedMinor: number | undefined;
  try {
    askedMinor = parseMajorAmount(line.unitPrice, item.currency);
  } catch {
    askedMinor = undefined;
  }
  if (askedMinor !== priceMinor)
    refuse(`The price of ${name} has changed. Reopen Point of sale to get the new price.`);
}

/** Refuses a sale the menu or channel does not allow, and returns the payload to run. */
export function checkLiveSale(
  state: TransactionState,
  input: { tenantId: string; branchId: string; action: string; payload: unknown },
  menu: SaleMenu | undefined,
): unknown {
  const configuration = getConfigurationRepository();
  const payload = input.payload as SalePayload | undefined;
  if (input.action === "settleInvoice") {
    const wanted = payload?.input?.paymentMethodId;
    const method = configuration
      .listPaymentMethods(input.tenantId, true)
      .find((row) => row.id === wanted || row.code === wanted);
    const problem = method && mpesaReferenceProblem(method, payload?.input?.reference);
    if (problem) refuse(problem);
    return input.payload;
  }
  const draft = draftOf(input.action, input.payload);
  if (!draft || !menu) return input.payload;
  const existing = payload?.orderId
    ? state.orders.find((order) => order.id === payload.orderId)
    : undefined;
  if (!Array.isArray(draft.lines)) refuse("Add at least one item to the order.");
  // An empty order may be held, never cooked or billed.
  if (
    !draft.lines.length &&
    ["upsertAndSendKitchen", "requestBillWithDraft"].includes(input.action)
  )
    refuse("Add at least one item to the order.");

  const channel = configuration
    .listOrderChannels(input.tenantId, false)
    .find((row) => [row.id, row.code, row.displayName].includes(draft.channel));
  if (!channel) refuse("Choose an order type that is set up for this restaurant.");
  if (!channel.enabled && existing?.channel !== draft.channel)
    refuse(`${channel.displayName} is switched off in Settings.`);
  const toKitchenOrBill = ["upsertAndSendKitchen", "requestBillWithDraft"].includes(input.action);
  if (channel.requiresTable && toKitchenOrBill && !existing?.externalSource) {
    if (!draft.table?.trim()) refuse("Choose a table first.");
    const tables = configuration.listTables(input.tenantId, input.branchId);
    if (
      existing?.table !== draft.table &&
      tables.length > 0 &&
      !tables.some((table) => [table.id, table.code].includes(draft.table!))
    )
      refuse(`Table ${draft.table} is not one of this branch's tables.`);
  }

  const storedById = new Map((existing?.lines ?? []).map((line) => [line.id, line]));
  for (const line of draft.lines)
    checkLine(line, storedById.get(line.id), menu, usesOnlinePrice(channel), input.action);

  // An app's or a guest's order keeps the totals it was accepted with.
  if (existing?.externalSource || existing?.guestContext) return input.payload;
  const currency = configuration.getTenant(input.tenantId).defaultCurrency;
  // Other commands keep a line the kitchen has as it was sent; an amendment replaces it.
  const amending = input.action === "amendKitchenOrder";
  const priced = draft.lines
    .filter((line) => {
      // Only a line already cancelled on the order is free, not one the request calls cancelled.
      if (storedById.get(line.id)?.productionStatus !== "CANCELLED") return true;
      return amending && line.productionStatus !== "CANCELLED";
    })
    .map((line) => {
      const stored = storedById.get(line.id);
      return stored?.sentAt && !amending ? stored : line;
    })
    .map((line) => {
      const item = line.productId ? menu.items.get(line.productId) : undefined;
      return {
        taxRuleId: item?.tax_rule_id ?? null,
        serviceCharge: Number(item?.service_charge_applicable ?? 0) === 1,
        amountMinor: parseMajorAmount(line.unitPrice, currency) * line.quantity,
      };
    });
  const vat = vatTotals(priced, menu.rules);
  const serviceBasisMinor = sumMinor(
    priced.filter((line) => line.serviceCharge).map((line) => line.amountMinor),
  );
  let serviceMinor = 0;
  let serviceAddedMinor = 0;
  for (const rule of menu.rules.filter((row) => row.rule_type === "SERVICE_CHARGE")) {
    const amount = ruleAmountMinor(serviceBasisMinor, rule);
    serviceMinor += amount;
    if (rule.calculation_mode === "EXCLUSIVE") serviceAddedMinor += amount;
  }
  const charge = (draft.delivery ?? existing?.delivery)?.charge;
  return {
    ...payload,
    draft: {
      ...draft,
      financialOverride: posInvoicePricing({
        currency,
        itemsMinor: sumMinor(priced.map((line) => line.amountMinor)),
        taxMinor: vat.reportedMinor,
        serviceMinor,
        exclusiveChargesMinor: vat.addedMinor + serviceAddedMinor,
        ...(charge
          ? {
              deliveryChargeMinor: charge.amountMinor,
              deliveryPayableMinor: charge.beneficiary === "RIDER" ? charge.amountMinor : 0,
            }
          : {}),
      }),
    },
  };
}
