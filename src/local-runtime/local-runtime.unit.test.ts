import { describe, expect, it } from "vitest";
import {
  classifyFailure,
  executionMode,
  retryTarget,
  routeRequest,
  type ConnectivitySnapshot,
} from "@/lib/hybrid-execution-router";
import {
  configureTransactionRecordIdNamespace,
  transactionRecordIdNamespace,
} from "@/lib/transaction-engine";
import { parseRuntimeConfig } from "@/local-runtime/config";
import {
  localCommandPolicies,
  referencedRecords,
  tenderOf,
} from "@/local-runtime/local-command-policy";
import { recordNamespaceFor } from "@/local-runtime/bootstrap";
import { redact } from "@/local-runtime/logger";
import { PinVault } from "@/local-runtime/pin-vault";
import { QueueFullError, SerialQueue } from "@/local-runtime/serial-queue";

const connected: ConnectivitySnapshot = {
  internet: true,
  cloudApi: "AVAILABLE",
  localRuntime: "AVAILABLE",
  localDatabase: "OK",
  localAuthority: "LOCAL_AUTHORITY",
  paymentProviders: "AVAILABLE",
  printers: "AVAILABLE",
  sync: "CURRENT",
  localExecutionReleased: true,
};

describe("execution routing", () => {
  it("follows authority, not connectivity", () => {
    expect(executionMode(connected)).toBe("HYBRID_CONNECTED");
    expect(executionMode({ ...connected, internet: false })).toBe("HYBRID_DISCONNECTED");
    expect(executionMode({ ...connected, cloudApi: "UNAVAILABLE" })).toBe("HYBRID_DISCONNECTED");
    expect(executionMode({ ...connected, localAuthority: "SHADOW" })).toBe("CLOUD_ONLY");
    expect(executionMode({ ...connected, localAuthority: "SUSPENDED", internet: false })).toBe(
      "CLOUD_ONLY",
    );
    expect(executionMode({ ...connected, localExecutionReleased: false })).toBe("CLOUD_ONLY");
    expect(executionMode({ ...connected, localRuntime: "NOT_INSTALLED" })).toBe("CLOUD_ONLY");
    expect(executionMode({ ...connected, localRuntime: "UNAVAILABLE" })).toBe("RECOVERY");
    expect(executionMode({ ...connected, localDatabase: "FAILED" })).toBe("RECOVERY");
  });

  it("sends eligible commands to the till and refuses other writes under local authority", () => {
    const base = { localBaseUrl: "http://127.0.0.1:47821/" };
    expect(
      routeRequest({ ...base, mode: "CLOUD_ONLY", method: "POST", cloudPath: "/api/x" }),
    ).toEqual({ target: "CLOUD", url: "/api/x" });
    expect(
      routeRequest({
        ...base,
        mode: "HYBRID_DISCONNECTED",
        method: "POST",
        cloudPath: "/api/seramet/transactions/mutate",
        locallyEligible: true,
      }),
    ).toEqual({ target: "LOCAL", url: "http://127.0.0.1:47821/local/v1/transactions/mutate" });
    expect(
      routeRequest({
        ...base,
        mode: "HYBRID_CONNECTED",
        method: "GET",
        cloudPath: "/api/seramet/transactions?branchId=b1",
      }),
    ).toEqual({ target: "LOCAL", url: "http://127.0.0.1:47821/local/v1/transactions?branchId=b1" });
    expect(
      routeRequest({
        ...base,
        mode: "HYBRID_CONNECTED",
        method: "POST",
        cloudPath: "/api/seramet/transactions/mutate",
        locallyEligible: false,
      }),
    ).toMatchObject({ target: "REFUSE", code: "CLOUD_REQUIRED_UNDER_LOCAL_AUTHORITY" });
    expect(
      routeRequest({ ...base, mode: "HYBRID_CONNECTED", method: "GET", cloudPath: "/api/reports" }),
    ).toEqual({ target: "CLOUD", url: "/api/reports" });
    expect(
      routeRequest({ ...base, mode: "RECOVERY", method: "GET", cloudPath: "/api/reports" }),
    ).toMatchObject({ target: "REFUSE", code: "LOCAL_RUNTIME_RECOVERY" });
  });

  it("retries an uncertain command only where it was first sent", () => {
    expect(retryTarget({ idempotencyKey: "k", target: "CLOUD", outcome: "UNCERTAIN" })).toBe(
      "CLOUD",
    );
    expect(retryTarget({ idempotencyKey: "k", target: "LOCAL", outcome: "PENDING" })).toBe("LOCAL");
    expect(retryTarget({ idempotencyKey: "k", target: "CLOUD", outcome: "CONFIRMED" })).toBeNull();
    expect(retryTarget({ idempotencyKey: "k", target: "LOCAL", outcome: "REJECTED" })).toBeNull();
  });

  it("never mistakes a business refusal for a lost connection", () => {
    expect(classifyFailure({ target: "CLOUD", networkError: true, online: false })).toBe(
      "INTERNET_UNAVAILABLE",
    );
    expect(classifyFailure({ target: "CLOUD", networkError: true, online: true })).toBe(
      "CLOUD_UNAVAILABLE",
    );
    expect(classifyFailure({ target: "LOCAL", networkError: true })).toBe(
      "LOCAL_RUNTIME_UNAVAILABLE",
    );
    expect(classifyFailure({ target: "CLOUD", status: 422 })).toBe("BUSINESS_REFUSAL");
    expect(classifyFailure({ target: "LOCAL", status: 422 })).toBe("BUSINESS_REFUSAL");
    expect(classifyFailure({ target: "CLOUD", status: 401 })).toBe("AUTHENTICATION");
    expect(classifyFailure({ target: "CLOUD", status: 409 })).toBe("CONFLICT");
    expect(classifyFailure({ target: "CLOUD", status: 503 })).toBe("CLOUD_UNAVAILABLE");
    expect(classifyFailure({ target: "LOCAL", status: 503 })).toBe("LOCAL_RUNTIME_UNAVAILABLE");
    expect(classifyFailure({ target: "CLOUD", status: 500 })).toBe("UNKNOWN");
  });
});

describe("local command policy", () => {
  it("keeps cloud-only work off the till", () => {
    for (const action of [
      "closeBusinessDay",
      "closeFinancialPeriod",
      "initiateMpesaPayment",
      "receivePurchaseOrder",
      "acceptMarketplaceOrder",
    ])
      expect(localCommandPolicies[action]).toBeUndefined();
    expect(localCommandPolicies["cancelOrder"]?.sensitive).toBe(true);
    expect(localCommandPolicies["settleInvoice"]?.tender).toBe("settleInvoice");
  });

  it("finds the records a command touches and the tender it uses", () => {
    expect(
      referencedRecords({ orderId: "ORD-1", input: { invoiceId: "BILL-1" }, billIds: ["BILL-2"] }),
    ).toEqual([
      { entityType: "state:orders", entityId: "ORD-1" },
      { entityType: "state:bills", entityId: "BILL-1" },
      { entityType: "state:bills", entityId: "BILL-2" },
    ]);
    expect(referencedRecords({ receiptId: "RCT-1", obligationIds: ["KOT-1", "KOT-2"] })).toEqual([
      { entityType: "state:receipts", entityId: "RCT-1" },
      { entityType: "state:kitchenPrintObligations", entityId: "KOT-1" },
      { entityType: "state:kitchenPrintObligations", entityId: "KOT-2" },
    ]);
    expect(referencedRecords(null)).toEqual([]);
    expect(
      tenderOf(localCommandPolicies["settleInvoice"]!, { input: { paymentMethodId: "cash" } }),
    ).toEqual({ methodId: "cash" });
    expect(
      tenderOf(localCommandPolicies["requestRefund"]!, { input: { method: "mpesa" } }),
    ).toEqual({ category: "MPESA" });
    expect(tenderOf(localCommandPolicies["holdOrder"]!, {})).toBeUndefined();
  });
});

describe("runtime configuration", () => {
  it("defaults to loopback, production and the hosted POS origin", () => {
    const config = parseRuntimeConfig({});
    expect(config.host).toBe("127.0.0.1");
    expect(config.environment).toBe("production");
    expect(config.allowedOrigins).toEqual(["https://pos.seramet.co.ke"]);
  });

  it("refuses unsafe settings", () => {
    expect(() => parseRuntimeConfig({ host: "0.0.0.0" })).toThrow(/Invalid local runtime/);
    expect(() => parseRuntimeConfig({ cloudBaseUrl: "http://pos.seramet.co.ke" })).toThrow(/HTTPS/);
    expect(() =>
      parseRuntimeConfig({ environment: "production", cloudBaseUrl: "http://localhost:8787" }),
    ).toThrow(/HTTPS/);
    expect(() =>
      parseRuntimeConfig({ allowedOrigins: ["https://pos.seramet.co.ke/path"] }),
    ).toThrow(/scheme, host and port/);
    expect(() => parseRuntimeConfig({ port: 70_000 })).toThrow(/Invalid local runtime/);
  });
});

describe("record identity", () => {
  it("gives each installation a stable, distinct namespace", () => {
    const first = recordNamespaceFor("tenant-a", "device-1");
    expect(first).toMatch(/^L[0-9A-HJKMNP-TV-Z]{7}$/);
    expect(recordNamespaceFor("tenant-a", "device-1")).toBe(first);
    expect(recordNamespaceFor("tenant-a", "device-2")).not.toBe(first);
    expect(recordNamespaceFor("tenant-b", "device-1")).not.toBe(first);
  });

  it("accepts only safe namespaces and leaves the cloud unchanged by default", () => {
    expect(transactionRecordIdNamespace()).toBeUndefined();
    expect(() => configureTransactionRecordIdNamespace("bad-ns")).toThrow();
    configureTransactionRecordIdNamespace("LABCDEFG");
    expect(transactionRecordIdNamespace()).toBe("LABCDEFG");
    configureTransactionRecordIdNamespace(undefined);
    expect(transactionRecordIdNamespace()).toBeUndefined();
  });
});

describe("logging and the write queue", () => {
  it("redacts secret-looking fields", () => {
    expect(
      redact({ userId: "u1", pin: "1234", nested: { sessionToken: "abc", amount: 10 } }),
    ).toEqual({
      userId: "u1",
      pin: "[redacted]",
      nested: { sessionToken: "[redacted]", amount: 10 },
    });
  });

  it("runs writes one at a time, in order, and refuses a backlog past its limit", async () => {
    const queue = new SerialQueue(2);
    const order: number[] = [];
    let running = 0;
    const task = (value: number) => async () => {
      running += 1;
      expect(running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(value);
      running -= 1;
      return value;
    };
    const first = queue.run(task(1));
    const second = queue.run(task(2));
    await expect(queue.run(task(3))).rejects.toBeInstanceOf(QueueFullError);
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    await expect(queue.run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await queue.run(task(4))).toBe(4);
    expect(order).toEqual([1, 2, 4]);
  });
});

describe("PIN verifier sealing", () => {
  it("opens only values sealed with this key for the same person and column", () => {
    const vault = new PinVault("a-random-secret-from-the-store");
    const sealed = vault.seal("c2FsdA==", "tenant-1", "user-1", "salt_base64");
    expect(sealed).toMatch(/^enc:v1:/);
    expect(sealed).not.toContain("c2FsdA");
    expect(vault.open(sealed, "tenant-1", "user-1", "salt_base64")).toBe("c2FsdA==");
    // Moved to another person or column, or opened with another till's key: refused.
    expect(vault.open(sealed, "tenant-1", "user-2", "salt_base64")).toBeNull();
    expect(vault.open(sealed, "tenant-1", "user-1", "hash_base64")).toBeNull();
    expect(
      new PinVault("another-till").open(sealed, "tenant-1", "user-1", "salt_base64"),
    ).toBeNull();
    // A plain value is never accepted as a verifier.
    expect(vault.open("c2FsdA==", "tenant-1", "user-1", "salt_base64")).toBeNull();
    expect(vault.open(null, "tenant-1", "user-1", "salt_base64")).toBeNull();
  });

  it("seals only the PIN table's salt and hash", () => {
    const vault = new PinVault("secret");
    const row = { tenant_id: "t", user_id: "u", salt_base64: "s", hash_base64: "h", iterations: 1 };
    const sealed = vault.sealRow("employee_pin_credentials", row);
    expect(sealed["iterations"]).toBe(1);
    expect(vault.open(sealed["salt_base64"], "t", "u", "salt_base64")).toBe("s");
    expect(vault.open(sealed["hash_base64"], "t", "u", "hash_base64")).toBe("h");
    expect(row.hash_base64).toBe("h");
    expect(vault.sealRow("users", row)).toBe(row);
  });
});
