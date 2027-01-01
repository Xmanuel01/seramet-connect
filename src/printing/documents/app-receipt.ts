import type { AppReceipt } from "@/integrations/marketplace/app-receipt";
import type { RichBlock, RichRun, RichStyle } from "../../../printing-core/rich-render.mjs";
import { solidSeparator } from "./approved";
import { qrModules } from "./approved-rich";
import { centered, clean, compose, money, spread, wrap } from "./ruled";
import type { PrintedDocument } from "./types";

export type AppReceiptInput = {
  receipt: AppReceipt;
  /** The order's number in Seramet, to find it again. */
  orderId: string;
  business: string;
  currency: string;
  timeZone: string;
};

const DELIVERY = {
  RESTAURANT: "DELIVERY",
  APP: "APP DELIVERY",
  PICKUP: "PICKUP",
  DINE_IN: "DINE IN",
} as const;

/** A denser code needs a clean printer, and riders scan it from a moving hand. */
const DOTS_PER_MODULE = 5;

/**
 * The delivery app's own receipt, as its tablet prints it: who and where, the app's code that
 * starts the delivery, what was ordered at the app's prices, and what the rider collects.
 */
export function renderAppReceipt(
  input: AppReceiptInput,
  paper: "58mm" | "80mm",
  textColumns?: number,
): PrintedDocument {
  const { receipt, currency } = input;
  const at = (value: string | undefined) => {
    const time = Date.parse(value ?? "");
    return Number.isFinite(time)
      ? new Intl.DateTimeFormat("en-GB", {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
          timeZone: input.timeZone,
        }).format(time)
      : undefined;
  };
  const cash = (amount: number) => `${currency} ${money(amount)}`;
  const people = [
    receipt.newCustomer ? "New customer" : undefined,
    receipt.disposableItems === undefined
      ? undefined
      : `Disposable items: ${receipt.disposableItems ? "Yes" : "No"}`,
  ].filter((line): line is string => Boolean(line));
  const place = [
    receipt.doorNumber ? `Door / unit ${receipt.doorNumber}` : undefined,
    receipt.address,
    receipt.phone,
    receipt.phoneCode ? `Phone code ${receipt.phoneCode}` : undefined,
  ].filter((line): line is string => Boolean(line));
  const instructions = [receipt.handover && `[${receipt.handover}]`, receipt.instructions]
    .filter(Boolean)
    .join(" ");
  const amounts = (
    [
      ["Subtotal", receipt.subtotal],
      ["Discount", -receipt.discount],
      ...receipt.fees.map((fee) => [fee.label, fee.amount]),
      ["Tax", receipt.taxes],
      ["Tip", receipt.tip],
    ] as [string, number][]
  ).filter(([label, amount]) => label === "Subtotal" || amount !== 0);
  const due: [string, number] = receipt.cashDue
    ? ["CASH DUE", receipt.cashDue]
    : ["AMOUNT PAID", receipt.customerPaid];
  const times = [
    ["Placed", at(receipt.placedAt)],
    ["Ready by", at(receipt.readyBy)],
    ["Deliver by", at(receipt.deliverBy)],
  ].filter((row): row is [string, string] => Boolean(row[1]));
  const scan = "Scan with a phone camera to start the delivery";
  const thanks = `Thank you for ordering from ${input.business}`;

  const width = paper === "58mm" ? 32 : (textColumns ?? 42);
  const line = solidSeparator(width);
  const content = compose(width, [
    ...centered(receipt.app.toUpperCase(), width),
    spread(DELIVERY[receipt.delivery], receipt.reference, width),
    line,
    ...wrap(receipt.customer, width),
    ...people,
    ...place.flatMap((row) => wrap(row, width)),
    ...(instructions ? wrap(`INSTRUCTIONS: ${instructions}`, width) : []),
    line,
    ...receipt.items.flatMap((item) => [
      ...priced(`${item.quantity} x ${item.name}`, money(item.amount), width),
      ...item.choices.flatMap((choice) => [
        ...(choice.group ? [`  ${clean(choice.group)}`] : []),
        ...priced(`   ${choice.quantity} x ${choice.name}`, money(choice.amount), width),
      ]),
      ...(item.note ? wrap(`  NOTE: ${item.note}`, width) : []),
    ]),
    ...(receipt.orderNote ? wrap(`NOTE: ${receipt.orderNote}`, width) : []),
    line,
    ...amounts.map(([label, amount]) => spread(label, money(amount), width)),
    spread(due[0], cash(due[1]), width),
    line,
    ...times.map(([label, time]) => spread(label, time, width)),
    `Order ${input.orderId}`,
    ...centered(thanks, width),
  ]);

  const run = (s: RichStyle, value: string): RichRun => ({ s, text: clean(value) });
  const text = (s: RichStyle, value: string, pad = 3): RichBlock => ({
    t: "text",
    runs: [run(s, value)],
    pad,
  });
  const centre = (s: RichStyle, value: string): RichBlock => ({
    t: "text",
    runs: [run(s, value)],
    align: "center",
    pad: 3,
  });
  const rule: RichBlock = { t: "rule", style: "solid" };
  const gap: RichBlock = { t: "gap", h: paper === "80mm" ? 12 : 8 };
  const pair = (s: RichStyle, left: string, right: string, leftWidth = 66): RichBlock => ({
    t: "columns",
    cols: [
      { w: leftWidth, blocks: [text(s, left, 2)] },
      {
        w: 100 - leftWidth,
        blocks: [{ t: "text", runs: [run(s, right)], align: "right", pad: 2 }],
      },
    ],
  });
  const code = (url: string | undefined, caption: string): RichBlock[] => {
    if (!url) return [];
    const modules = qrModules(url);
    return [
      gap,
      { t: "qr", modules, size: (modules.length + 4) * DOTS_PER_MODULE },
      centre("payText", caption),
    ];
  };
  const blocks: RichBlock[] = [
    pair("grand", receipt.app, DELIVERY[receipt.delivery], 50),
    text("docNo", receipt.reference),
    text("docNo", receipt.customer),
    ...people.map((row) => text("infoValue", row)),
    gap,
    ...place.map((row) => text("infoValue", row)),
    ...(instructions ? [text("infoLabel", `Instructions: ${instructions}`)] : []),
    ...code(receipt.trackingUrl, scan),
    // Without a written address, the rider needs the map.
    ...(receipt.address ? [] : code(receipt.mapUrl, "Scan to see the address on a map")),
    gap,
    rule,
    ...receipt.items.flatMap((item) => [
      pair("infoLabel", `${item.quantity} x ${item.name}`, cash(item.amount)),
      ...item.choices.flatMap((choice) => [
        ...(choice.group ? [text("payText", `    ${choice.group}`, 1)] : []),
        pair("infoValue", `${choice.quantity} x ${choice.name}`, cash(choice.amount)),
      ]),
      ...(item.note ? [text("infoLabel", `Note: ${item.note}`)] : []),
    ]),
    ...(receipt.orderNote ? [text("infoLabel", `Note: ${receipt.orderNote}`)] : []),
    rule,
    ...amounts.map(([label, amount]) => pair("infoValue", label, cash(amount))),
    gap,
    pair("grand", due[0], cash(due[1]), 45),
    gap,
    rule,
    ...times.map(([label, time]) => pair("infoLabel", label, time)),
    text("small", `Order ${input.orderId}`),
    centre("payText", thanks),
    gap,
  ];
  return {
    kind: "APP_RECEIPT",
    paper,
    content,
    qrCodes: [],
    rich: { v: 1, paper, blocks },
  };
}

/** A name and its amount on one line; a long name carries on below, still indented. */
function priced(name: string, amount: string, width: number) {
  const indent = " ".repeat(name.length - name.trimStart().length);
  return wrap(name, width - amount.length - 1 - indent.length).map((row, index) =>
    index === 0 ? (indent + row).padEnd(width - amount.length) + amount : indent + row,
  );
}
