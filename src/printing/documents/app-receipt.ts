import type { AppReceipt } from "@/integrations/marketplace/app-receipt";
import type {
  PrintTypography,
  RichBlock,
  RichRun,
  RichStyle,
} from "../../../printing-core/rich-render.mjs";
import { solidSeparator } from "./approved";
import { qrModules } from "./approved-rich";
import { centered, clean, compose, money, spread, wrap } from "./ruled";
import type { PrintedDocument } from "./types";

export type AppReceiptInput = {
  receipt: AppReceipt;
  business: string;
  currency: string;
  timeZone: string;
  /** The branch's chosen receipt font. */
  font?: PrintTypography["family"];
  /** Live, attributed lookup only; never stored in the provider receipt snapshot. */
  resolvedPlace?: { name?: string; address: string };
};

const DELIVERY = {
  RESTAURANT: "DELIVERY",
  APP: "DELIVERY",
  PICKUP: "PICKUP",
  DINE_IN: "DINE IN",
} as const;

/** Wide enough for a phone to read from a moving hand, as on the app's own slip. */
const DOTS_PER_MODULE = 6;
const SCAN = "Scan using a QR scanner app to start delivery";

/**
 * The delivery app's own slip. Apps send the order, not a printable slip, so the lines, their
 * order and their wording follow what Uber's tablet prints (owner's photos, 1 Jan 2027). Every
 * value is what the app sent for this order; a line it sent nothing for is left out.
 */
export function renderAppReceipt(
  input: AppReceiptInput,
  paper: "58mm" | "80mm",
  textColumns?: number,
): PrintedDocument {
  const { receipt, currency } = input;
  const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { ...options, timeZone: input.timeZone });
  const day = format({ month: "long", day: "numeric" });
  const clock = format({ hour: "numeric", minute: "2-digit" });
  const at = (value: string | undefined) => {
    const time = Date.parse(value ?? "");
    return Number.isFinite(time) ? `${day.format(time)}, ${clock.format(time)}` : undefined;
  };
  const scheduled = at(receipt.scheduledFor);
  const until = Date.parse(receipt.scheduledUntil ?? "");
  const window =
    scheduled && (Number.isFinite(until) ? `${scheduled} - ${clock.format(until)}` : scheduled);
  const cash = (amount: number) => `${currency} ${money(amount)}`;
  const present = (rows: (string | undefined | false)[]) =>
    rows.filter((row): row is string => Boolean(row));
  const people = present([
    receipt.newCustomer && "New customer",
    receipt.disposableItems !== undefined &&
      `Disposable items: ${receipt.disposableItems ? "Yes" : "No"}`,
  ]);
  const writtenAddress = (
    receipt.addressLines?.length ? receipt.addressLines : [receipt.address ?? ""]
  )
    .flatMap((row) => row.split(/\r?\n/))
    .map((row) => row.trim())
    .filter(Boolean);
  const place = present([
    receipt.doorNumber,
    ...writtenAddress,
    ...(input.resolvedPlace
      ? [
          "Google Maps address:",
          input.resolvedPlace.name &&
          !writtenAddress.some(
            (row) => row.toLowerCase() === input.resolvedPlace!.name!.toLowerCase(),
          )
            ? input.resolvedPlace.name
            : undefined,
          input.resolvedPlace.address,
        ]
      : []),
    receipt.phone,
    receipt.phoneCode && `Phone code: ${receipt.phoneCode}`,
  ]);
  const hasWrittenAddress =
    Boolean(writtenAddress.length && receipt.addressIsComplete !== false) ||
    Boolean(input.resolvedPlace);
  const missingWrittenAddress = receipt.delivery === "RESTAURANT" && !hasWrittenAddress;
  const showMap = missingWrittenAddress && Boolean(receipt.mapUrl);
  const mapNote = missingWrittenAddress ? "Written address not supplied by app" : undefined;
  const instructions = present([
    receipt.handover && `[ ${receipt.handover} ]`,
    receipt.instructions?.replace(/\s+/g, " ").trim(),
  ]).join(" ");
  const amounts = (
    [
      ["Subtotal", receipt.subtotal],
      ["Discount", -receipt.discount],
      ...receipt.fees.map((fee) => [titled(fee.label), fee.amount]),
      ["Tax", receipt.taxes],
      ["Tip", receipt.tip],
    ] as [string, number][]
  ).filter(([label, amount]) => label === "Subtotal" || amount !== 0);
  const due: [string, string] = receipt.cashDue
    ? ["Cash Due", cash(receipt.cashDue)]
    : ["Amount paid", cash(receipt.customerPaid)];
  const times = (
    [
      ["Placed at", at(receipt.placedAt)],
      ["Deliver by", at(receipt.deliverBy)],
    ] as const
  ).flatMap(([label, time]) => (time ? [`${label} ${time}`] : []));
  const thanks = `Thank you for ordering from ${input.business}`;

  const width = paper === "58mm" ? 32 : (textColumns ?? 42);
  const line = solidSeparator(width);
  const content = compose(width, [
    spread(receipt.app, DELIVERY[receipt.delivery], width),
    receipt.reference,
    ...(window ? ["SCHEDULED", ...wrap(window, width)] : []),
    line,
    ...wrap(receipt.customer, width),
    ...people,
    ...place.flatMap((row) => wrap(row, width)),
    ...(mapNote ? wrap(mapNote, width) : []),
    ...(instructions ? wrap(`Instructions: ${instructions}`, width) : []),
    ...(showMap
      ? [...wrap("Delivery location (Google Maps):", width), ...wrap(receipt.mapUrl, width)]
      : []),
    line,
    ...receipt.items.flatMap((item) => [
      ...priced(`${item.quantity} x ${item.name}`, cash(item.amount), width),
      ...item.choices.flatMap((choice) => [
        ...(choice.group ? [`  ${clean(choice.group)}`] : []),
        ...priced(`   ${choice.quantity}x ${choice.name}`, cash(choice.amount), width),
      ]),
      ...(item.note ? wrap(`  Note: ${item.note}`, width) : []),
    ]),
    ...(receipt.orderNote ? wrap(`Note: ${receipt.orderNote}`, width) : []),
    line,
    ...amounts.map(([label, amount]) => spread(label, cash(amount), width)),
    spread(...due, width),
    line,
    ...times.flatMap((row) => wrap(row, width)),
    ...centered(thanks, width),
  ]);

  const big = paper === "80mm";
  const run = (s: RichStyle, value: string): RichRun => ({ s, text: clean(value) });
  const text = (s: RichStyle, value: string, pad = 2): RichBlock => ({
    t: "text",
    runs: [run(s, value)],
    pad,
  });
  const gap = (height: number): RichBlock => ({
    t: "gap",
    h: big ? height : Math.ceil(height * 0.6),
  });
  const pair = (
    left: [RichStyle, string],
    right: [RichStyle, string],
    leftWidth = 62,
    indent = 0,
  ): RichBlock => ({
    t: "columns",
    cols: [
      ...(indent ? [{ w: indent, blocks: [gap(1)] }] : []),
      { w: leftWidth - indent, blocks: [text(...left)] },
      {
        w: 100 - leftWidth,
        blocks: [{ t: "text", runs: [run(...right)], align: "right", pad: 2 }],
      },
    ],
  });
  // The clock time goes on its own line, as on the app's slip.
  const timeLines = (row: string) => {
    const [date = "", time = ""] = row.split(/(?<=,) /);
    return [text("payText", date, 0), text("payText", time)];
  };
  const code = receipt.trackingUrl ? qrModules(receipt.trackingUrl) : undefined;
  // A separate code for navigation must never replace the provider's start-delivery code.
  const mapCode =
    showMap && receipt.mapUrl && receipt.mapUrl.length <= 600
      ? qrModules(receipt.mapUrl)
      : undefined;
  const blocks: RichBlock[] = [
    pair(["title", receipt.app], ["value", DELIVERY[receipt.delivery]], 64),
    text("docNo", receipt.reference),
    ...(window ? [gap(16), text("status", "SCHEDULED"), text("docNo", window)] : []),
    gap(12),
    text("docNo", receipt.customer),
    gap(8),
    ...people.map((row) => text(row === "New customer" ? "infoLabel" : "infoValue", row)),
    ...(place.length ? [gap(16), ...place.map((row) => text("infoValue", row))] : []),
    ...(mapNote ? [text("infoLabel", mapNote)] : []),
    ...(instructions ? [gap(8), text("infoLabel", `Instructions: ${instructions}`)] : []),
    ...(mapCode
      ? [
          gap(8),
          text("infoLabel", "Delivery location - scan to open Google Maps"),
          {
            t: "qr",
            modules: mapCode,
            size: (mapCode.length + 4) * (big ? 5 : 4),
            align: "left",
          } as RichBlock,
        ]
      : []),
    ...(code
      ? [
          gap(8),
          {
            t: "qr",
            modules: code,
            size: (code.length + 4) * (big ? DOTS_PER_MODULE : 4),
            align: "left",
          } as RichBlock,
          text("infoValue", SCAN),
        ]
      : []),
    gap(18),
    ...receipt.items.flatMap((item) => [
      pair(["docNo", `${item.quantity} x ${item.name}`], ["infoValue", cash(item.amount)]),
      ...item.choices.flatMap((choice) => [
        ...(choice.group
          ? [
              {
                t: "columns",
                cols: [
                  { w: 10, blocks: [gap(1)] },
                  { w: 90, blocks: [text("infoValue", choice.group)] },
                ],
              } as RichBlock,
            ]
          : []),
        pair(
          ["infoValue", `${choice.quantity}x ${choice.name}`],
          ["infoValue", cash(choice.amount)],
          66,
          18,
        ),
      ]),
      ...(item.note ? [text("infoLabel", `Note: ${item.note}`)] : []),
      gap(22),
    ]),
    ...(receipt.orderNote ? [text("infoLabel", `Note: ${receipt.orderNote}`), gap(22)] : []),
    ...amounts.map(([label, amount]) => pair(["infoValue", label], ["infoValue", cash(amount)])),
    gap(18),
    ...(receipt.cashDue
      ? [
          text("status", due[0]),
          { t: "text", runs: [run("title", due[1])], align: "right", pad: 2 } as RichBlock,
        ]
      : [pair(["infoLabel", due[0]], ["docNo", due[1]])]),
    gap(18),
    ...(times.length === 2
      ? [
          {
            t: "columns",
            cols: times.map((row) => ({ w: 50, blocks: timeLines(row) })),
          } as RichBlock,
        ]
      : times.flatMap(timeLines)),
    { t: "rule", style: "solid" },
    { t: "text", runs: [run("payText", thanks)], align: "center", pad: 3 },
    gap(12),
  ];
  return {
    kind: "APP_RECEIPT",
    paper,
    content,
    qrCodes: [],
    rich: {
      v: 1,
      paper,
      blocks,
      ...(input.font
        ? { typography: { family: input.font, size: "normal" as const, spacing: 1 as const } }
        : {}),
    },
  };
}

const titled = (label: string) => label.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

/** A name and its amount on one line; a long name carries on below, still indented. */
function priced(name: string, amount: string, width: number) {
  const indent = " ".repeat(name.length - name.trimStart().length);
  return wrap(name, width - amount.length - 1 - indent.length).map((row, index) =>
    index === 0 ? (indent + row).padEnd(width - amount.length) + amount : indent + row,
  );
}
