import type { CustomerDeliveryDetails, CustomerSummary } from "@/crm/types";
import type { OrderDraft, TransactionOrder } from "@/lib/transaction-engine";

export type PosCustomerIdentity = {
  id: string;
  customerCode: string;
  displayName: string;
  /** Unmasked phone, when this user may see contact details. */
  phone?: string;
  /** Saved from the customer's last delivery order, to fill the next one in. */
  delivery?: CustomerDeliveryDetails;
};

/** A masked phone ("07*****123") is never copied into an order. */
export function identityFromSummary(
  customer: Pick<CustomerSummary, "id" | "customerCode" | "displayName" | "phone" | "delivery">,
): PosCustomerIdentity {
  return {
    id: customer.id,
    customerCode: customer.customerCode,
    displayName: customer.displayName,
    ...(customer.phone && !customer.phone.includes("*") ? { phone: customer.phone } : {}),
    ...(customer.delivery ? { delivery: customer.delivery } : {}),
  };
}

export type PosCustomerSelection = {
  tenantId: string;
  branchId: string;
  orderId: string | null;
  customer: PosCustomerIdentity | null;
};

export function resolvePosCustomer(
  scope: { tenantId: string; branchId: string },
  order: Pick<TransactionOrder, "id" | "customer" | "customerId" | "customerCode"> | null,
  selection: PosCustomerSelection | null,
): PosCustomerIdentity | null {
  if (
    selection?.tenantId === scope.tenantId &&
    selection.branchId === scope.branchId &&
    selection.orderId === (order?.id ?? null)
  ) {
    return selection.customer;
  }
  return order?.customerId
    ? {
        id: order.customerId,
        customerCode: order.customerCode ?? "",
        displayName: order.customer,
      }
    : null;
}

export function linkedOrderCustomer(
  customer: PosCustomerIdentity | null,
  fallbackName: string,
): Pick<OrderDraft, "customer" | "customerId" | "customerCode"> {
  return customer
    ? {
        customer: customer.displayName,
        customerId: customer.id,
        customerCode: customer.customerCode,
      }
    : { customer: fallbackName };
}
