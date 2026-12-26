import { plainStatus } from "@/lib/plain-status";
import type { OrderChannelDefinition } from "@/platform/types";

/**
 * An order's channel as the restaurant named it ("Uber Eats"), from the order's channel code
 * ("UBER"). A code no channel uses comes back as plain words.
 */
export function channelName(
  channels: Pick<OrderChannelDefinition, "code" | "displayName">[],
  code: string | undefined,
) {
  if (!code) return "";
  const match = channels.find((channel) => channel.code.toUpperCase() === code.toUpperCase());
  return match?.displayName ?? plainStatus(code);
}

/**
 * Words for an order's or invoice's payment status. Money a delivery app still owes reads as
 * that app's receivable ("Uber Eats receivable"), so staff see who pays without a code.
 */
export function paymentStatusLabel(status: string, appName?: string) {
  if (status === "PROVIDER_RECEIVABLE") return appName ? `${appName} receivable` : "App receivable";
  return plainStatus(status);
}
