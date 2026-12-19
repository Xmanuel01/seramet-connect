export type TransactionOrderEvent = {
  orderId: string;
  branchId: string;
  connectionId: string;
  externalOrderId: string;
  kind: "READY" | "CANCELLED";
  changedAt: string;
};

export type TransactionDomainPlan = {
  orderEvents: TransactionOrderEvent[];
  availability: { branchId: string; productId: string }[];
};

export type TransactionFollowup = {
  domain: TransactionDomainPlan;
  managementBranchIds: string[];
};

export const transactionFollowupJob = "TRANSACTION_DOMAIN_FOLLOWUP";
