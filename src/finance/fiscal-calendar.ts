/**
 * Pure fiscal date definitions. Input dates are authoritative local business dates,
 * not timestamps. Nothing here posts, locks, closes or reopens financial records.
 */
export type FiscalPeriodKind = "MONTHLY" | "QUARTERLY" | "ANNUAL";

export type FiscalCalendar = {
  tenantId: string;
  branchId: string;
  startMonth: number;
  currency: string;
};

export type FiscalPeriodIdentity = {
  fiscalStartYear: number;
  kind: FiscalPeriodKind;
  ordinal: number;
};

export type FiscalPeriodDefinition = FiscalCalendar &
  FiscalPeriodIdentity & {
    startDate: string;
    endDate: string;
  };

function validateCalendar(calendar: FiscalCalendar) {
  if (
    !calendar.tenantId.trim() ||
    !calendar.branchId.trim() ||
    !Number.isInteger(calendar.startMonth) ||
    calendar.startMonth < 1 ||
    calendar.startMonth > 12 ||
    !/^[A-Z]{3}$/.test(calendar.currency)
  ) {
    throw new Error("Invalid fiscal calendar");
  }
}

function validateYear(year: number) {
  if (!Number.isInteger(year) || year < 1900 || year > 9998) {
    throw new Error("Invalid fiscal start year");
  }
}

function isoDate(year: number, month: number, day: number) {
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
}

function parseBusinessDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid business date");
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  if (year < 1900 || year > 9999 || isoDate(year, month - 1, day) !== date) {
    throw new Error("Invalid business date");
  }
  return { year, month };
}

export function defineFiscalPeriod(
  calendar: FiscalCalendar,
  identity: FiscalPeriodIdentity,
): FiscalPeriodDefinition {
  validateCalendar(calendar);
  validateYear(identity.fiscalStartYear);
  const lengths: Record<FiscalPeriodKind, number> = { MONTHLY: 1, QUARTERLY: 3, ANNUAL: 12 };
  const length = lengths[identity.kind];
  if (
    !Object.hasOwn(lengths, identity.kind) ||
    !Number.isInteger(identity.ordinal) ||
    identity.ordinal < 1 ||
    identity.ordinal > 12 / length
  ) {
    throw new Error("Invalid fiscal period identity");
  }
  const first = calendar.startMonth - 1 + (identity.ordinal - 1) * length;
  return {
    ...calendar,
    ...identity,
    startDate: isoDate(identity.fiscalStartYear, first, 1),
    endDate: isoDate(identity.fiscalStartYear, first + length, 0),
  };
}

export function fiscalPeriodsForYear(calendar: FiscalCalendar, fiscalStartYear: number) {
  const periods: FiscalPeriodDefinition[] = [];
  for (const [kind, count] of [
    ["MONTHLY", 12],
    ["QUARTERLY", 4],
    ["ANNUAL", 1],
  ] as const) {
    for (let ordinal = 1; ordinal <= count; ordinal += 1) {
      periods.push(defineFiscalPeriod(calendar, { fiscalStartYear, kind, ordinal }));
    }
  }
  return periods;
}

export function fiscalPeriodsForBusinessDate(calendar: FiscalCalendar, businessDate: string) {
  validateCalendar(calendar);
  const { year, month } = parseBusinessDate(businessDate);
  const fiscalStartYear = month < calendar.startMonth ? year - 1 : year;
  // A date whose fiscal year starts before 1900 or ends after 9999 has no supported period.
  if (fiscalStartYear < 1900 || fiscalStartYear > 9998) throw new Error("Invalid business date");
  const offset = (month - calendar.startMonth + 12) % 12;
  return {
    monthly: defineFiscalPeriod(calendar, {
      fiscalStartYear,
      kind: "MONTHLY",
      ordinal: offset + 1,
    }),
    quarterly: defineFiscalPeriod(calendar, {
      fiscalStartYear,
      kind: "QUARTERLY",
      ordinal: Math.floor(offset / 3) + 1,
    }),
    annual: defineFiscalPeriod(calendar, { fiscalStartYear, kind: "ANNUAL", ordinal: 1 }),
  };
}
