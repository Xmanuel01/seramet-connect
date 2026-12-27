/** What was typed for each drawer and currency, before it is read as money. */
export type CashCounts = Record<string, string>;
export const countKey = (drawerId: string, currency: string) => `${drawerId}:${currency}`;
