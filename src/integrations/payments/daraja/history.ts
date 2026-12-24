import { parseMajorAmount } from "@/payments/money";

export type DarajaHistoryWindow = { start: string; end: string; offset: number };
export type DarajaHistoryRow = {
  receipt: string;
  occurredAt: string;
  amountMinor: number;
  accountReference?: string;
};
export type DarajaHistoryPage = { rows: DarajaHistoryRow[]; nextOffset: number | null };

export function validateHistoryWindow(input: DarajaHistoryWindow, now = Date.now()) {
  const start = Date.parse(input.start);
  const end = Date.parse(input.end);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start >= end ||
    start < now - 48 * 3600_000 ||
    end > now ||
    !Number.isSafeInteger(input.offset) ||
    input.offset < 0 ||
    input.offset > 100_000
  )
    throw new Error("Select a valid M-Pesa history window within the last 48 hours");
  return { start, end };
}

export function darajaHistoryDate(iso: string) {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** Validate the entire page before accepting any rows. Never interpret an error or missing
 * payload as an empty final page. Offset advances by actual row count, not an assumed page size. */
export function parseHistoryPage(
  raw: unknown,
  input: DarajaHistoryWindow,
  organizationName: string,
): DarajaHistoryPage {
  const root = raw as Record<string, unknown> | null;
  const code = String(root?.["ResponseCode"] ?? "");
  if (!["1000", "1001"].includes(code) || !root?.["ResponseRefID"])
    throw new Error("M-Pesa history request was not successful");
  let values: unknown = root["Response"] ?? root["Transaction"];
  if (typeof values === "string") values = JSON.parse(values);
  if (!Array.isArray(values)) throw new Error("M-Pesa history response has no transaction list");
  if (values.length === 1 && Array.isArray(values[0])) values = values[0];
  if (!Array.isArray(values) || values.length > 1000 || (code === "1001" && values.length !== 0))
    throw new Error("Unrecognized M-Pesa history page");
  const seen = new Set<string>();
  const rows = values.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid history row");
    const row = value as Record<string, unknown>;
    const receipt = String(row["transactionId"] ?? "").toUpperCase();
    const occurredAt = String(row["trxDate"] ?? "");
    const time = Date.parse(occurredAt);
    const amountMinor = parseMajorAmount(String(row["amount"] ?? ""), "KES");
    if (
      !/^[A-Z0-9]{6,40}$/.test(receipt) ||
      seen.has(receipt) ||
      !["c2b-pay-bill-debit", "c2b-buy-goods-debit"].includes(String(row["transactiontype"])) ||
      row["organizationname"] !== organizationName ||
      !/Z$|[+-]\d{2}:\d{2}$/.test(occurredAt) ||
      !Number.isFinite(time) ||
      time < Date.parse(input.start) ||
      time > Date.parse(input.end) ||
      amountMinor <= 0
    )
      throw new Error("M-Pesa history row has invalid or out-of-scope evidence");
    seen.add(receipt);
    const accountReference =
      typeof row["billreference"] === "string" ? row["billreference"].trim() : "";
    return {
      receipt,
      occurredAt: new Date(time).toISOString(),
      amountMinor,
      ...(accountReference ? { accountReference } : {}),
    };
  });
  return { rows, nextOffset: rows.length ? input.offset + rows.length : null };
}
