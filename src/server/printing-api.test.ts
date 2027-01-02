import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";
import { createServer } from "node:net";
import { once } from "node:events";
import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  handlePrintingApi,
  deriveBridgeSigningKey,
  printSigningMaster,
  authorizeDelivery,
  kitchenTicketNeverReleased,
  kitchenClaimGate,
  fenceUnsentKitchenTicket,
  signPrintJob,
} from "@/server/printing-api";
import { authenticateSerametRequest, type ServerActor } from "@/lib/seramet-auth";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { MemoryTransactionRepository } from "@/lib/seramet-repository";
import { permissions } from "@/platform/permissions";
import { financialTextColumns, printerConfigurationSchema } from "@/printing/printer-configuration";
import { createEmptyTransactionState, type TransactionState } from "@/lib/transaction-engine";
import { APP_RECEIPT_KEY, type AppReceipt } from "@/integrations/marketplace/app-receipt";
import { getConfigurationRepository } from "@/platform/repositories/configuration-repository";
import { appReceiptsToPrint } from "@/server/app-receipt-printing";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { loadTenantConfigurationState } from "@/server/database/authoritative-configuration";
import { validateRenderJob } from "../../printing-core/thermal-layout.mjs";
import { prepareReceiptLogo } from "../../printing-core/receipt-logo.mjs";
// @ts-expect-error Shared JavaScript print bridge.
import { verifyPrintAuthorization } from "../../local-print-bridge/authorization.mjs";
// @ts-expect-error Shared JavaScript bridge renderer.
import { encodePrintDocument } from "../../local-print-bridge/raster-renderer.mjs";

vi.mock("@/lib/seramet-auth", async (original) => ({
  ...(await original<object>()),
  authenticateSerametRequest: vi.fn(),
}));
let db: SqliteD1TestDatabase;
let actor: ServerActor;
let branchId: string;
const repository = new MemoryTransactionRepository();
const signingKey = crypto.randomUUID() + crypto.randomUUID();
beforeEach(async () => {
  db = createMigratedTestDatabase();
  branchId = crypto.randomUUID();
  const tenantId = crypto.randomUUID();
  actor = {
    id: crypto.randomUUID(),
    name: "Disposable manager",
    tenantId,
    branchId,
    branch: "Disposable branch",
    roleIds: [],
    assignedBranchIds: [branchId],
    assignedBranches: [{ id: branchId, name: "Disposable branch" }],
    permissions: [permissions.settingsHardwareView, permissions.settingsHardwareManage],
    branchScope: { type: "BRANCH", branchId },
    role: "Branch Manager",
    authLevel: "FULL",
  } as ServerActor;
  vi.mocked(authenticateSerametRequest).mockResolvedValue(actor);
  await db
    .prepare(
      "INSERT INTO tenants(id,slug,legal_name,trading_name,default_currency,timezone,locale,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      tenantId,
      tenantId,
      "Disposable",
      "Disposable",
      "KES",
      "Africa/Nairobi",
      "en-KE",
      new Date().toISOString(),
      new Date().toISOString(),
    )
    .run();
  await db
    .prepare("INSERT INTO branches(tenant_id,id,code,name,timezone) VALUES (?,?,?,?,?)")
    .bind(tenantId, branchId, branchId, "Disposable branch", "Africa/Nairobi")
    .run();
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
});
const request = (path: string, input?: unknown) =>
  new Request(
    `http://localhost/api/seramet/printing/${path}`,
    input
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        }
      : undefined,
  );
const env = () => ({
  SERAMET_DB: db,
  SERAMET_ENVIRONMENT: "development",
  SERAMET_PRINT_SIGNING_KEY: signingKey,
});
const configuration = () =>
  printerConfigurationSchema.parse({
    branchId,
    name: "Disposable thermal",
    bridgeId: crypto.randomUUID(),
    transport: "TCP",
    host: "127.0.0.1",
    roles: ["BILL", "RECEIPT"],
  });

it("binds explicit raster capabilities and canonical layout; text diagnostics cannot alter an existing identity", async () => {
  const raster = {
    command: "GS_V_0",
    printableWidthDots: 576,
    dpi: 203,
    maxBandHeight: 128,
    maxHeightDots: 8192,
    maxBytes: 524288,
  };
  const config = { ...configuration(), renderingMode: "RASTER_ESC_POS", raster };
  const printer = (
    await (await handlePrintingApi(request("printers", config), env(), repository))!.json()
  ).printer;
  const input = { printerId: printer.id, documentType: "TEST", recordId: crypto.randomUUID() };
  const issue = async (data: unknown) =>
    await (await handlePrintingApi(request("authorize", data), env(), repository))!.json();
  const first = await issue(input);
  const decoded = JSON.parse(Buffer.from(first.authorization.payload, "base64url").toString());
  expect(decoded.profile.renderingMode).toBe("RASTER_ESC_POS");
  // Image printers get the approved typeset layout (v3), with the ruled text kept
  // for a text-mode fallback; the legacy text-grid raster layout is not sent.
  expect(decoded.v).toBe(3);
  expect(decoded.profile.raster).toEqual(raster);
  expect(decoded.document).toBeUndefined();
  expect(decoded.logo).toBeUndefined();
  expect(decoded.rich.paper).toBe(config.paperWidth);
  expect(JSON.stringify(decoded.rich.blocks[0])).toContain("PRINTER TEST - NOT A SALE");
  expect(JSON.stringify(decoded.rich)).toContain("INVOICE");
  expect(decoded.content).toContain("PRINTER TEST - NOT A SALE");
  await expect(issue({ ...input, testRenderingMode: "TEXT_ESC_POS" })).rejects.toMatchObject({
    status: 409,
  });
  const text = await issue({
    ...input,
    recordId: crypto.randomUUID(),
    testRenderingMode: "TEXT_ESC_POS",
  });
  const textJob = JSON.parse(Buffer.from(text.authorization.payload, "base64url").toString());
  expect(textJob.profile.renderingMode).toBe("TEXT_ESC_POS");
  expect(textJob.v).toBe(1);
  expect(textJob.document).toBeUndefined();
  const changed = await signPrintJob(
    { ...decoded, profile: { ...decoded.profile, raster: { ...raster, printableWidthDots: 640 } } },
    await deriveBridgeSigningKey(signingKey, actor.tenantId, branchId, printer.bridgeId),
  );
  await expect(
    handlePrintingApi(request("consume", { authorization: changed }), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
  // Image (raster) mode is allowed on Windows-spooled USB printers too.
  expect(
    printerConfigurationSchema.safeParse({ ...config, transport: "WINDOWS", osPrinterName: "test" })
      .success,
  ).toBe(true);
  expect(
    printerConfigurationSchema.safeParse({ ...config, raster: { ...raster, command: "UNKNOWN" } })
      .success,
  ).toBe(false);
});

it("consumes one global attempt across terminals, old evidence, ledger loss and bounded recovery", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const input = { printerId: printer.id, documentType: "TEST", recordId: crypto.randomUUID() };
  const issued = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  const competing = await Promise.allSettled(
    Array.from({ length: 12 }, () =>
      handlePrintingApi(
        request("consume", { authorization: issued.authorization }),
        env(),
        repository,
      ),
    ),
  );
  expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(competing.filter((r) => r.status === "rejected")).toHaveLength(11);
  const original = JSON.parse(Buffer.from(issued.authorization.payload, "base64url").toString());
  const key = await deriveBridgeSigningKey(signingKey, actor.tenantId, branchId, printer.bridgeId);
  const changed = await signPrintJob({ ...original, content: "substituted" }, key);
  await expect(
    handlePrintingApi(request("consume", { authorization: changed }), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
  const expired = await signPrintJob({ ...original, expiresAt: Date.now() - 1 }, key);
  await expect(
    handlePrintingApi(request("consume", { authorization: expired }), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
  for (const recoveryId of [crypto.randomUUID(), crypto.randomUUID()]) {
    const recovered = await authorizeDelivery(db, actor, {
      ...original,
      recoveryId,
      expiresAt: Date.now() + 90000,
    });
    const authorization = await signPrintJob(recovered, key);
    await handlePrintingApi(request("consume", { authorization }), env(), repository);
    await expect(
      handlePrintingApi(
        request("consume", { authorization: issued.authorization }),
        env(),
        repository,
      ),
    ).rejects.toMatchObject({ status: 409 });
  }
  await expect(
    authorizeDelivery(db, actor, { ...original, recoveryId: crypto.randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await db
      .prepare("SELECT COUNT(*) n FROM audit_events WHERE action='PRINT_DELIVERY_RESERVED'")
      .first(),
  ).toEqual({ n: 3 });
});

it("rejects self-signed but unissued capabilities and branch substitutions", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const key = await deriveBridgeSigningKey(signingKey, actor.tenantId, branchId, printer.bridgeId);
  const authorization = await signPrintJob(
    {
      v: 1,
      id: crypto.randomUUID(),
      tenantId: actor.tenantId,
      branchId,
      bridgeId: printer.bridgeId,
      actorId: actor.id,
      deliveryAttempt: 0,
      expiresAt: Date.now() + 90000,
      target: { id: printer.id },
    },
    key,
  );
  await expect(
    handlePrintingApi(request("consume", { authorization }), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
});

it("revokes issued delivery when the configured printer changes", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const issued = await (await handlePrintingApi(
    request("authorize", {
      printerId: printer.id,
      documentType: "TEST",
      recordId: crypto.randomUUID(),
    }),
    env(),
    repository,
  ))!.json();
  await handlePrintingApi(request("printers", { ...printer, host: "10.0.0.8" }), env(), repository);
  await expect(
    handlePrintingApi(
      request("consume", { authorization: issued.authorization }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await db
      .prepare("SELECT COUNT(*) n FROM audit_events WHERE action='PRINT_DELIVERY_RESERVED'")
      .first(),
  ).toEqual({ n: 0 });
});

it("records one receipt reprint on retry and rejects reuse by a different operator", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  actor.permissions.push(permissions.invoicesManage);
  const state = createEmptyTransactionState(actor.tenantId);
  const invoiceId = crypto.randomUUID(),
    receiptId = crypto.randomUUID(),
    stamp = new Date().toISOString();
  state.bills.push({
    id: invoiceId,
    tenantId: actor.tenantId,
    branchId,
    branch: "Disposable branch",
    orderIds: [],
    customer: "Test",
    status: "PAID",
    paymentStatus: "PAID",
    issuedAt: stamp,
    dueAt: stamp,
    lines: [
      {
        id: crypto.randomUUID(),
        name: "Meal",
        category: "Test",
        quantity: 2,
        unitPrice: 12.34,
        productionStation: "NONE",
      },
    ],
    subtotal: 24.68,
    tax: 0,
    total: 24.68,
    paid: 24.68,
  });
  state.receipts.push({
    id: receiptId,
    tenantId: actor.tenantId,
    branchId,
    invoiceId,
    orderId: crypto.randomUUID(),
    branch: "Disposable branch",
    cashier: "Disposable operator",
    customer: "Test",
    issuedAt: stamp,
    total: 24.68,
    paidAmount: 24.68,
    change: 0,
    paymentBreakdown: [{ method: "CASH", amount: 24.68, reference: "TEST ONLY" }],
    reprints: [],
  });
  await repository.saveState(state, actor, "Disposable receipt acceptance");
  await hydrateSeededTenantsForTests(db, env());
  const input = {
    printerId: printer.id,
    documentType: "RECEIPT",
    recordId: receiptId,
    reprintId: crypto.randomUUID(),
    reprintReason: "Customer requested another receipt",
  };
  const first = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  const second = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  const results = await Promise.allSettled(
    [first, second].map((issued) =>
      handlePrintingApi(
        request("consume", { authorization: issued.authorization }),
        env(),
        repository,
      ),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await repository.loadState(actor.tenantId)).receipts[0]!.reprints).toHaveLength(1);
  actor.id = crypto.randomUUID();
  actor.name = "Second disposable terminal";
  await expect(handlePrintingApi(request("authorize", input), env(), repository)).rejects.toThrow(
    "IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_REQUEST",
  );
  expect((await repository.loadState(actor.tenantId)).receipts[0]!.reprints).toHaveLength(1);
  actor.permissions = [];
  await expect(
    handlePrintingApi(request("authorize", input), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
});

it("prints an app order's receipt once it is accepted, and never twice by itself", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const state = createEmptyTransactionState(actor.tenantId);
  const acceptedAt = new Date().toISOString();
  const metadata: Record<string, unknown> = {
    [APP_RECEIPT_KEY]: {
      app: "Uber Eats",
      reference: "AB12C",
      delivery: "RESTAURANT",
      customer: "Test",
      address: "Sample Court",
      addressIsComplete: false,
      mapUrl:
        "https://www.google.com/maps/search/?api=1&query=Delivery+address&query_place_id=sample-place",
      phoneCode: "1234",
      items: [{ name: "Meal", quantity: 1, amount: 500, choices: [] }],
      subtotal: 500,
      discount: 0,
      fees: [{ label: "Delivery fee", amount: 45 }],
      taxes: 0,
      tip: 0,
      total: 545,
      customerPaid: 545,
      cashDue: 545,
      placedAt: acceptedAt,
    } satisfies AppReceipt,
  };
  const order = {
    id: crypto.randomUUID(),
    tenantId: actor.tenantId,
    branchId,
    branch: "Disposable branch",
    customer: "Test",
    channel: "Uber Eats",
    status: "OPEN",
    createdAt: acceptedAt,
    updatedAt: acceptedAt,
    lines: [],
    subtotal: 545,
    tax: 0,
    total: 545,
    externalSource: {
      connectionId: "connection",
      providerId: "provider",
      externalStoreId: "store",
      externalOrderId: "external",
      externallyPaid: false,
      metadata,
    },
  } as unknown as TransactionState["orders"][number];
  state.orders.push(order);
  const save = () => repository.saveState(state, actor, "Disposable app order");
  await save();
  await hydrateSeededTenantsForTests(db, env());
  const input = { printerId: printer.id, documentType: "APP_ORDER", recordId: order.id };
  const issue = async (data: unknown = input) =>
    (await handlePrintingApi(request("authorize", data), env(), repository))!.json();
  const due = (now?: number) =>
    appReceiptsToPrint(db, getConfigurationRepository(), state, actor.tenantId, branchId, now);
  await expect(issue()).rejects.toMatchObject({ status: 403 });
  actor.permissions.push(permissions.integrationsOrdersManage);
  await expect(issue()).rejects.toMatchObject({ status: 409 });
  expect(await due()).toEqual([]);

  metadata["acceptanceConfirmedAt"] = acceptedAt;
  await save();
  const expected = [{ orderId: order.id, printerId: printer.id, bridgeId: printer.bridgeId }];
  expect(await due()).toEqual(expected);
  expect(await due(Date.now() + 2 * 60 * 60_000)).toEqual([]);
  // Approved but not taken by a printer yet: still due, so a bridge that was off can print it.
  const first = await issue();
  const second = await issue();
  expect(await due()).toEqual(expected);
  const { content } = JSON.parse(
    Buffer.from(first.authorization.payload, "base64url").toString("utf8"),
  );
  // The installed print bridge, unchanged, takes it.
  const bridge = {
    bridgeId: printer.bridgeId,
    tenantId: actor.tenantId,
    branchId,
    signingKey: await deriveBridgeSigningKey(
      signingKey,
      actor.tenantId,
      branchId,
      printer.bridgeId,
    ),
  };
  expect(verifyPrintAuthorization(first.authorization, bridge).id).toBe(`APP_ORDER:${order.id}:0`);
  expect(content).toContain("Sample Court");
  expect(content.replace(/\s+/g, " ")).toContain("Written address not supplied by app");
  expect(content).toContain("Phone code: 1234");
  expect(content).toMatch(/Cash Due\s+KES 545.00/);

  const take = ({ authorization }: { authorization: unknown }) =>
    handlePrintingApi(request("consume", { authorization }), env(), repository);
  await take(first);
  await expect(take(second)).rejects.toMatchObject({ status: 409 });
  expect(await due()).toEqual([]);
  // A separately authorised reprint may resolve a Place ID. Only the signed document
  // receives the transient result; no order snapshot or accounting value is changed.
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      displayName: { text: "Sample Court" },
      formattedAddress: "Test Road, Nairobi",
    }),
  );
  vi.stubGlobal("fetch", fetcher);
  try {
    const reprint = {
      ...input,
      reprintId: crypto.randomUUID(),
      reprintReason: "Printed by hand from the app order",
    };
    const authorized = await (await handlePrintingApi(
      request("authorize", reprint),
      {
        ...env(),
        SERAMET_GOOGLE_PLACES_API_KEY: "test-key",
        SERAMET_GOOGLE_PLACES_RECEIPT_BRANCHES: `${actor.tenantId}/${actor.branchId}`,
      },
      repository,
    ))!.json();
    const payload = verifyPrintAuthorization(authorized.authorization, bridge);
    expect(payload.content).toContain("Google Maps address:");
    expect(payload.content).toContain("Test Road, Nairobi");
    expect(payload.content).not.toContain("Written address not supplied");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await take(authorized);
    expect(JSON.stringify((await repository.loadState(actor.tenantId)).orders)).not.toContain(
      "Test Road, Nairobi",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("binds bill reprint identity and reason across terminals before signing", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  actor.permissions.push(permissions.invoicesManage);
  const state = createEmptyTransactionState(actor.tenantId);
  const id = crypto.randomUUID();
  state.bills.push({
    id,
    tenantId: actor.tenantId,
    branchId,
    branch: "Disposable branch",
    orderIds: [],
    customer: "Test",
    status: "OPEN",
    paymentStatus: "UNPAID",
    issuedAt: new Date().toISOString(),
    dueAt: new Date().toISOString(),
    lines: [
      {
        id: crypto.randomUUID(),
        name: "Meal",
        category: "Test",
        quantity: 2,
        unitPrice: 12.34,
        productionStation: "NONE",
      },
    ],
    subtotal: 24.68,
    tax: 0,
    total: 24.68,
    paid: 0,
  });
  await repository.saveState(state, actor, "Disposable bill reprint acceptance");
  await hydrateSeededTenantsForTests(db, env());
  const input = {
    printerId: printer.id,
    documentType: "BILL",
    recordId: id,
    reprintId: crypto.randomUUID(),
    reprintReason: "Customer requested another copy",
  };
  const first = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  actor.id = crypto.randomUUID();
  const second = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  expect(JSON.parse(Buffer.from(first.authorization.payload, "base64url").toString()).id).toBe(
    JSON.parse(Buffer.from(second.authorization.payload, "base64url").toString()).id,
  );
  await expect(
    handlePrintingApi(
      request("authorize", { ...input, reprintReason: "An altered operator reason" }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    handlePrintingApi(
      request("authorize", { ...input, reprintReason: undefined }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 400 });
  expect(
    await db
      .prepare("SELECT COUNT(*) n FROM audit_events WHERE action='PRINT_REPRINT_AUTHORIZED'")
      .first(),
  ).toEqual({ n: 1 });
});

it("persists administrator config, edits/disables it and lists only active branch", async () => {
  const saved = await (await handlePrintingApi(
    request("printers", configuration()),
    env(),
    repository,
  ))!.json();
  expect(saved.printer.id).toBeTruthy();
  const listed = await (await handlePrintingApi(request("printers"), env(), repository))!.json();
  expect(listed.printers).toHaveLength(1);
  await handlePrintingApi(
    request("printers", { ...saved.printer, enabled: false }),
    env(),
    repository,
  );
  const stored = await db
    .prepare("SELECT payload_json FROM hardware_devices WHERE tenant_id=? AND id=?")
    .bind(actor.tenantId, saved.printer.id)
    .first<{ payload_json: string }>();
  expect(JSON.parse(stored!.payload_json).printing.enabled).toBe(false);
  actor.branchId = crypto.randomUUID();
  const other = await (await handlePrintingApi(request("printers"), env(), repository))!.json();
  expect(other.printers).toEqual([]);
});

it("deletes a printer from the branch but keeps its record, unless another printer backs onto it", async () => {
  const save = async (input: unknown) =>
    (await (await handlePrintingApi(request("printers", input), env(), repository))!.json())
      .printer as { id: string; name: string };
  const remove = (id: string) =>
    handlePrintingApi(
      new Request(`http://localhost/api/seramet/printing/printers/${id}`, { method: "DELETE" }),
      env(),
      repository,
    );
  const main = await save(configuration());
  const backup = await save({
    ...configuration(),
    name: "Disposable backup",
    fallbackPrinterId: main.id,
  });

  await expect(remove(main.id)).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining("Disposable backup"),
  });

  // Routes that print to the backup go, and it is cleared as a route fallback everywhere.
  const route = (routeId: string, primary: string, fallback: string | null) =>
    db
      .prepare(
        "INSERT INTO print_routes (tenant_id,id,branch_id,document_type,primary_device_id,fallback_device_id,payload_json) VALUES (?,?,?,'BILL',?,?,?)",
      )
      .bind(
        actor.tenantId,
        routeId,
        branchId,
        primary,
        fallback,
        JSON.stringify(fallback ? { fallbackDeviceId: fallback } : {}),
      )
      .run();
  await route("route-to-backup", backup.id, null);
  await route("route-with-backup", main.id, backup.id);

  expect((await remove(backup.id))!.status).toBe(200);
  const listed = await (await handlePrintingApi(request("printers"), env(), repository))!.json();
  expect(listed.printers.map((printer: { id: string }) => printer.id)).toEqual([main.id]);
  const stored = await db
    .prepare("SELECT trust_status,lifecycle_state FROM hardware_devices WHERE tenant_id=? AND id=?")
    .bind(actor.tenantId, backup.id)
    .first<{ trust_status: string; lifecycle_state: string }>();
  // Retired as well as revoked, so device activation cannot bring it back.
  expect(stored).toEqual({ trust_status: "REVOKED", lifecycle_state: "RETIRED" });
  const routes = await db
    .prepare("SELECT id,fallback_device_id,payload_json FROM print_routes WHERE tenant_id=?")
    .bind(actor.tenantId)
    .all<{ id: string; fallback_device_id: string | null; payload_json: string }>();
  expect(routes.results).toEqual([
    { id: "route-with-backup", fallback_device_id: null, payload_json: "{}" },
  ]);
  const audit = await db
    .prepare("SELECT COUNT(*) AS count FROM audit_events WHERE tenant_id=? AND action=?")
    .bind(actor.tenantId, "PRINTER_DELETED")
    .first<{ count: number }>();
  expect(audit?.count).toBe(1);

  // A stale edit form cannot bring a deleted printer back.
  await expect(
    handlePrintingApi(
      request("printers", { ...configuration(), id: backup.id, name: "Disposable backup" }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 404 });
  await expect(remove(backup.id)).rejects.toMatchObject({ status: 404 });

  actor.permissions = [permissions.settingsHardwareView];
  await expect(remove(main.id)).rejects.toMatchObject({ status: 403 });
});

it("denies cashier configuration and cross-branch targets", async () => {
  const input = configuration();
  actor.permissions = [permissions.ordersUpdate];
  await expect(
    handlePrintingApi(request("printers", input), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
  actor.permissions = [permissions.settingsHardwareManage];
  await expect(
    handlePrintingApi(
      request("printers", { ...input, branchId: crypto.randomUUID() }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 403 });
});

it("issues server-generated diagnostic evidence without accepting client content", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const input = {
    printerId: printer.id,
    documentType: "TEST",
    recordId: crypto.randomUUID(),
    testKind: "FOOD_KOT",
  };
  const result = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  const payload = JSON.parse(
    Buffer.from(result.authorization.payload, "base64url").toString("utf8"),
  );
  expect(payload).toMatchObject({
    tenantId: actor.tenantId,
    branchId: actor.branchId,
    bridgeId: printer.bridgeId,
    target: { id: printer.id, host: "127.0.0.1" },
  });
  expect(payload.content).toContain("NOT A SALE");
  // The test print uses the approved kitchen ticket at the printer's width.
  expect(payload.content).toMatch(/^\s+KITCHEN ORDER$/m);
  expect(payload.content).toMatch(/^NEW ORDER\s+KITCHEN$/m);
  expect(payload.content).toContain("1 x Printer diagnostic");
  const width = printer.paperWidth === "58mm" ? 32 : 42;
  for (const line of payload.content.split("\n")) expect(line.length).toBeLessThanOrEqual(width);
  for (const testKind of ["BILL", "RECEIPT"]) {
    const document = await (await handlePrintingApi(
      request("authorize", { ...input, testKind, recordId: crypto.randomUUID() }),
      env(),
      repository,
    ))!.json();
    const content = JSON.parse(
      Buffer.from(document.authorization.payload, "base64url").toString("utf8"),
    ).content;
    // The bill prints the approved INVOICE layout; the receipt the approved RECEIPT.
    expect(content).toMatch(testKind === "BILL" ? /^\s+INVOICE$/m : /^RECEIPT/m);
    expect(content).toMatch(/^\|QTY\|ITEM/m);
  }
  expect(JSON.stringify(result)).not.toContain(signingKey);
  await expect(
    handlePrintingApi(request("authorize", { ...input, content: "injected" }), env(), repository),
  ).rejects.toMatchObject({ status: 400 });
});

it("denies unclaimed KOT, unconfirmed receipts and cross-branch printer IDs", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  actor.permissions.push(permissions.ordersUpdate, permissions.invoicesManage);
  await expect(
    handlePrintingApi(
      request("authorize", { printerId: crypto.randomUUID(), documentType: "TEST", recordId: "x" }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    handlePrintingApi(
      request("authorize", {
        printerId: printer.id,
        documentType: "FOOD_KOT",
        recordId: "missing-claim",
      }),
      env(),
      repository,
    ),
  ).rejects.toBeDefined();
  await expect(
    handlePrintingApi(
      request("authorize", {
        printerId: printer.id,
        documentType: "RECEIPT",
        recordId: "not-confirmed",
      }),
      env(),
      repository,
    ),
  ).rejects.toBeDefined();
});

it("rejects unsafe endpoint syntax, incompatible profiles and excessive copies", () => {
  for (const patch of [
    { host: "http://169.254.169.254/" },
    { port: 80 },
    { copies: 100 },
    { encoding: "utf8" },
    { cutter: "unsupported" },
  ]) {
    expect(printerConfigurationSchema.safeParse({ ...configuration(), ...patch }).success).toBe(
      false,
    );
  }
});

it("derives isolated enrollment keys without exporting the server master", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const enrollment = await (await handlePrintingApi(
    request("enrollment", { bridgeId: printer.bridgeId }),
    env(),
    repository,
  ))!.json();
  expect(enrollment.signingKey).not.toBe(signingKey);
  expect(enrollment.signingKey).toBe(
    await deriveBridgeSigningKey(signingKey, actor.tenantId, actor.branchId, printer.bridgeId),
  );
  expect(enrollment.signingKey).not.toBe(
    await deriveBridgeSigningKey(signingKey, actor.tenantId, crypto.randomUUID(), printer.bridgeId),
  );
  actor.permissions = [];
  await expect(
    handlePrintingApi(request("enrollment", { bridgeId: printer.bridgeId }), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
});

it("enrolls a freshly generated machine identity but not an arbitrary unconfigured one", async () => {
  const enrollment = await (await handlePrintingApi(
    request("enrollment", { bridgeId: "front-desk-3f2a9c" }),
    env(),
    repository,
  ))!.json();
  expect(enrollment.bridgeId).toBe("front-desk-3f2a9c");
  expect(enrollment.signingKey).toBe(
    await deriveBridgeSigningKey(signingKey, actor.tenantId, actor.branchId, "front-desk-3f2a9c"),
  );
  await expect(
    handlePrintingApi(request("enrollment", { bridgeId: "Front Desk PC!" }), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
});

it("authorizes only the exact claimed immutable station obligation and renders it reproducibly", async () => {
  await db
    .prepare(
      "INSERT INTO stations(tenant_id,id,branch_id,code,name,station_type,payload_json) VALUES (?,?,?,?,?,'KITCHEN','{}')",
    )
    .bind(actor.tenantId, crypto.randomUUID(), branchId, "GRILL", "Grill")
    .run();
  const printer = (
    await (await handlePrintingApi(
      request("printers", { ...configuration(), roles: ["KITCHEN"], stations: ["GRILL"] }),
      env(),
      repository,
    ))!.json()
  ).printer;
  actor.permissions.push(permissions.ordersUpdate);
  const state = createEmptyTransactionState(actor.tenantId);
  const orderId = crypto.randomUUID();
  const obligationId = crypto.randomUUID();
  const claimToken = crypto.randomUUID();
  const stamp = new Date().toISOString();
  const lines = [
    {
      id: crypto.randomUUID(),
      name: "Persisted meal",
      category: "Test",
      quantity: 2,
      unitPrice: 123.45,
      productionStation: "GRILL",
      itemNote: "No salt",
    },
  ];
  state.orders = [
    {
      id: orderId,
      tenantId: actor.tenantId,
      branchId,
      branch: actor.branch,
      customer: "Disposable",
      channel: "Takeaway",
      cashier: actor.name,
      status: "SENT_TO_KITCHEN",
      paymentStatus: "UNPAID",
      createdAt: stamp,
      updatedAt: stamp,
      lines,
      subtotal: 246.9,
      tax: 0,
      total: 246.9,
    },
  ];
  state.kitchenPrintObligations = [
    {
      id: obligationId,
      tenantId: actor.tenantId,
      branchId,
      branch: actor.branch,
      orderId,
      station: "GRILL",
      sourceId: crypto.randomUUID(),
      kind: "ORIGINAL",
      lines,
      status: "CLAIMED",
      claimedBy: actor.id,
      claimToken,
      claimedAt: stamp,
      createdAt: stamp,
      updatedAt: stamp,
    },
  ];
  await repository.saveState(state, actor, "Disposable print acceptance");
  await hydrateSeededTenantsForTests(db, env());
  const input = {
    printerId: printer.id,
    documentType: "FOOD_KOT",
    recordId: obligationId,
    claimToken,
  };
  const first = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  const second = await (await handlePrintingApi(
    request("authorize", input),
    env(),
    repository,
  ))!.json();
  const decode = (result: { authorization: { payload: string } }) =>
    JSON.parse(Buffer.from(result.authorization.payload, "base64url").toString("utf8"));
  expect(decode(first).content).toBe(decode(second).content);
  expect(decode(first).expiresAt).toBe(decode(second).expiresAt);
  const extended = await signPrintJob(
    { ...decode(first), expiresAt: decode(first).expiresAt + 1_000 },
    await deriveBridgeSigningKey(signingKey, actor.tenantId, branchId, printer.bridgeId),
  );
  await expect(
    handlePrintingApi(request("consume", { authorization: extended }), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
  expect(decode(first).id).toBe(`${obligationId}:0`);
  expect(decode(first).content).toMatch(/^2 x Persisted meal$/im);
  expect(decode(first).content).toContain("TYPE: Takeaway\n\n");
  expect(decode(first).content.toUpperCase()).toContain("NO SALT");
  await handlePrintingApi(
    request("consume", { authorization: first.authorization }),
    env(),
    repository,
  );
  await expect(
    handlePrintingApi(
      request("authorize", { ...input, claimToken: crypto.randomUUID() }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 409 });
  actor.id = crypto.randomUUID();
  await expect(
    handlePrintingApi(request("authorize", input), env(), repository),
  ).rejects.toMatchObject({ status: 409 });
  const recoveryToken = crypto.randomUUID();
  Object.assign(state.kitchenPrintObligations![0]!, {
    claimedBy: actor.id,
    claimToken: recoveryToken,
    reviewReason: "Manager inspected paper and authorized recovery",
  });
  await repository.saveState(state, actor, "Disposable reviewed KOT recovery");
  const recovery = await (await handlePrintingApi(
    request("authorize", { ...input, claimToken: recoveryToken }),
    env(),
    repository,
  ))!.json();
  expect(decode(recovery).id).toBe(decode(first).id);
  expect(recovery.retry).toBe(true);
  await expect(
    handlePrintingApi(
      request("consume", { authorization: first.authorization }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 409 });
  await handlePrintingApi(
    request("consume", { authorization: recovery.authorization }),
    env(),
    repository,
  );
  const fencedId = crypto.randomUUID();
  const fencedClaim = crypto.randomUUID();
  state.kitchenPrintObligations!.push({
    ...state.kitchenPrintObligations![0]!,
    id: fencedId,
    sourceId: crypto.randomUUID(),
    claimToken: fencedClaim,
    reviewReason: undefined,
  });
  await repository.saveState(state, actor, "Disposable fenced release");
  const late = await (await handlePrintingApi(
    request("authorize", { ...input, recordId: fencedId, claimToken: fencedClaim }),
    env(),
    repository,
  ))!.json();
  expect(await kitchenClaimGate(db, actor, fencedId, fencedClaim, "RECOVERY")).toBe(true);
  await expect(
    handlePrintingApi(request("consume", { authorization: late.authorization }), env(), repository),
  ).rejects.toMatchObject({ status: 409 });
  // A stale automatic claim may not authorize or release a prepaid ticket
  // after its corresponding production lines become ready.
  const autoId = crypto.randomUUID();
  const autoClaim = crypto.randomUUID();
  state.kitchenPrintObligations!.push({
    ...state.kitchenPrintObligations![0]!,
    id: autoId,
    sourceId: crypto.randomUUID(),
    claimToken: autoClaim,
    reviewReason: undefined,
    automaticRecoveryClaim: true,
  });
  state.orders[0]!.status = "PAID";
  state.orders[0]!.paymentStatus = "PAID";
  await repository.saveState(state, actor, "Disposable prepaid automatic claim");
  const autoInput = { ...input, recordId: autoId, claimToken: autoClaim };
  const autoGrant = await (await handlePrintingApi(
    request("authorize", autoInput),
    env(),
    repository,
  ))!.json();
  const paused = { ...env(), SERAMET_PRINT_AUTO_RECOVERY_DISABLED: "true" };
  await expect(
    handlePrintingApi(request("authorize", autoInput), paused, repository),
  ).rejects.toMatchObject({ status: 409, code: "AUTHORIZATION_RECOVERY_PAUSED" });
  await expect(
    handlePrintingApi(
      request("consume", { authorization: autoGrant.authorization }),
      paused,
      repository,
    ),
  ).rejects.toMatchObject({ status: 409, code: "RELEASE_RECOVERY_PAUSED" });
  state.orders[0]!.lines[0]!.productionStatus = "READY";
  state.orders[0]!.lines[0]!.productionReadyAt = new Date().toISOString();
  await repository.saveState(state, actor, "Disposable paid order fulfilled by KDS");
  await expect(
    handlePrintingApi(request("authorize", autoInput), env(), repository),
  ).rejects.toMatchObject({ status: 409, code: "AUTHORIZATION_FULFILLMENT_CHANGED" });
  await expect(
    handlePrintingApi(
      request("consume", { authorization: autoGrant.authorization }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 409, code: "RELEASE_FULFILLMENT_CHANGED" });
  const reprintId = crypto.randomUUID();
  const reprintClaim = crypto.randomUUID();
  actor.name = "Reviewing manager";
  state.kitchenPrintObligations!.push({
    ...state.kitchenPrintObligations![0]!,
    id: reprintId,
    sourceId: crypto.randomUUID(),
    kind: "REPRINT",
    claimToken: reprintClaim,
  });
  await repository.saveState(state, actor, "Disposable authorized KOT reprint");
  const reprint = await (await handlePrintingApi(
    request("authorize", { ...input, recordId: reprintId, claimToken: reprintClaim }),
    env(),
    repository,
  ))!.json();
  const text = decode(reprint).content.replace(/\s+/g, " ");
  expect(decode(reprint).content.split("\n\n")[1]).toMatch(/^REPRINT\s+KITCHEN$/);
  expect(text).toContain("REQUESTED BY: Reviewing manager");
  expect(text).not.toContain(`BY: ${state.orders[0]!.cashier}`);
});

it("derives a separate print signing master when no explicit key is configured", async () => {
  const jwt = "j".repeat(48);
  const derived = await printSigningMaster({ SERAMET_JWT_SECRET: jwt });
  expect(derived).toMatch(/^[0-9a-f]{64}$/);
  expect(derived).not.toContain(jwt);
  expect(await printSigningMaster({ SERAMET_JWT_SECRET: jwt })).toBe(derived);
  expect(
    await printSigningMaster({ SERAMET_JWT_SECRET: jwt, SERAMET_PRINT_SIGNING_KEY: signingKey }),
  ).toBe(signingKey);
  expect(await printSigningMaster({ SERAMET_JWT_SECRET: "short" })).toBe("");
});

it("turns the kitchen printer bypass on for 36 hours, records who and why, and turns it off", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-06T06:00:00Z"));
  const send = (method: "POST" | "DELETE", input?: unknown) =>
    handlePrintingApi(
      new Request("http://localhost/api/seramet/printing/dispatch-bypass", {
        method,
        headers: { "Content-Type": "application/json" },
        ...(input ? { body: JSON.stringify(input) } : {}),
      }),
      env(),
      repository,
    );
  await expect(send("POST", { reason: "short" })).rejects.toMatchObject({ status: 400 });

  const started = await send("POST", { reason: "Kitchen printer is being replaced" });
  expect(started!.status).toBe(201);
  const { bypass } = await started!.json();
  expect(bypass).toMatchObject({
    startedBy: "Disposable manager",
    reason: "Kitchen printer is being replaced",
  });
  expect(Date.parse(bypass.until) - Date.parse(bypass.startedAt)).toBe(36 * 60 * 60 * 1000);
  // It cannot be restarted to stretch the window.
  await expect(send("POST", { reason: "Kitchen printer is being replaced" })).rejects.toMatchObject(
    { status: 409 },
  );
  const branch = await db
    .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
    .bind(actor.tenantId, branchId)
    .first<{ payload_json: string }>();
  expect(JSON.parse(branch!.payload_json).metadata.kitchenPrintBypassUntil).toBe(bypass.until);

  // Distinct event times make the audit ordering assertion independent of runner speed.
  vi.setSystemTime(new Date("2026-11-06T06:00:01Z"));
  const ended = await send("DELETE");
  expect((await ended!.json()).bypass).toBeNull();
  const audit = await db
    .prepare("SELECT action FROM audit_events WHERE tenant_id=? ORDER BY created_at")
    .bind(actor.tenantId)
    .all<{ action: string }>();
  expect((audit.results ?? []).map((row) => row.action)).toEqual([
    "KITCHEN_PRINT_BYPASS_STARTED",
    "KITCHEN_PRINT_BYPASS_ENDED",
  ]);
});

it("lets only hardware managers change the printer bypass", async () => {
  actor.permissions = [permissions.settingsHardwareView];
  await expect(
    handlePrintingApi(
      new Request("http://localhost/api/seramet/printing/dispatch-bypass", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Kitchen printer is being replaced" }),
      }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 403 });
});

const logoRequest = (method: string, body?: unknown, query = "") =>
  new Request(`http://localhost/api/seramet/printing/receipt-logo${query}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
// 16 x 2 dots, solid top row.
const sampleLogo = { width: 16, height: 2, data: Buffer.from([255, 255, 0, 0]).toString("base64") };
/** The server sends the stored logo trimmed and sized for the paper (printing-core/receipt-logo). */
const printed = (logo: typeof sampleLogo) => prepareReceiptLogo(logo, "80mm");

it("saves company and branch receipt logos, prints the branch one on bills and receipts only", async () => {
  actor.permissions.push(permissions.settingsOrganisationManage);
  const saved = await (await handlePrintingApi(
    logoRequest("PUT", { scope: "COMPANY", logo: sampleLogo }),
    env(),
    repository,
  ))!.json();
  expect(saved.company).toMatchObject({
    ...sampleLogo,
    printOptions: { size: "standard", ink: "balanced" },
    updatedBy: actor.id,
  });
  expect(saved.branch).toBeUndefined();
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const authorize = async (testKind: string) =>
    JSON.parse(
      Buffer.from(
        (
          await (await handlePrintingApi(
            request("authorize", {
              printerId: printer.id,
              documentType: "TEST",
              recordId: crypto.randomUUID(),
              testKind,
            }),
            env(),
            repository,
          ))!.json()
        ).authorization.payload,
        "base64url",
      ).toString("utf8"),
    );
  expect((await authorize("RECEIPT")).logo).toEqual(printed(sampleLogo));
  expect((await authorize("FOOD_KOT")).logo).toBeUndefined();
  const branchLogo = { width: 120, height: 80, data: Buffer.alloc(1200, 255).toString("base64") };
  const printOptions = { size: "compact", ink: "enhanced" } as const;
  const branchSaved = await (await handlePrintingApi(
    logoRequest("PUT", { scope: "BRANCH", logo: branchLogo, printOptions }),
    env(),
    repository,
  ))!.json();
  expect(branchSaved.branch).toMatchObject({ ...branchLogo, printOptions });
  const resized = (await authorize("BILL")).logo;
  expect(resized).toEqual(prepareReceiptLogo(branchLogo, "80mm", printOptions));
  expect(resized.height).toBeLessThan(printed(branchLogo)!.height);
  expect(resized.printOptions).toBeUndefined();
  const afterRemoval = await (await handlePrintingApi(
    logoRequest("DELETE", undefined, "?scope=BRANCH"),
    env(),
    repository,
  ))!.json();
  expect(afterRemoval.branch).toBeUndefined();
  expect((await authorize("BILL")).logo).toEqual(printed(sampleLogo));
  const audits = await db
    .prepare("SELECT action FROM audit_events WHERE tenant_id=? AND action LIKE 'RECEIPT_LOGO_%'")
    .bind(actor.tenantId)
    .all<{ action: string }>();
  expect(audits.results?.map((row) => row.action).sort()).toEqual([
    "RECEIPT_LOGO_REMOVED",
    "RECEIPT_LOGO_SAVED",
    "RECEIPT_LOGO_SAVED",
  ]);
});

it("prints the logo on typeset (image-mode) receipts for bridges that report RICH_LOGO", async () => {
  // Regression: v3 typeset receipts used to drop the saved logo on every image printer.
  await handlePrintingApi(
    logoRequest("PUT", { scope: "BRANCH", logo: sampleLogo }),
    env(),
    repository,
  );
  const raster = {
    command: "GS_V_0",
    printableWidthDots: 576,
    dpi: 203,
    maxBandHeight: 128,
    maxHeightDots: 8192,
    maxBytes: 524288,
  };
  const printer = (
    await (await handlePrintingApi(
      request("printers", { ...configuration(), renderingMode: "RASTER_ESC_POS", raster }),
      env(),
      repository,
    ))!.json()
  ).printer;
  const authorize = async (testKind: string, bridgeFeatures?: string[]) =>
    JSON.parse(
      Buffer.from(
        (
          await (await handlePrintingApi(
            request("authorize", {
              printerId: printer.id,
              documentType: "TEST",
              recordId: crypto.randomUUID(),
              testKind,
              ...(bridgeFeatures ? { bridgeFeatures } : {}),
            }),
            env(),
            repository,
          ))!.json()
        ).authorization.payload,
        "base64url",
      ).toString("utf8"),
    );
  const current = await authorize("RECEIPT", ["RICH_LOGO"]);
  expect(current.v).toBe(3);
  expect(current.logo).toEqual(printed(sampleLogo));
  // The signed envelope is one the bridge accepts and prints.
  expect(() => validateRenderJob(current)).not.toThrow();
  // Older bridges refuse a v3 logo, so they still get the receipt without it.
  const older = await authorize("RECEIPT");
  expect(older.v).toBe(3);
  expect(older.logo).toBeUndefined();
  // Kitchen tickets never carry the logo.
  expect((await authorize("FOOD_KOT", ["RICH_LOGO"])).logo).toBeUndefined();
});

it("keeps logos out of settings snapshots and refuses bad images and missing rights", async () => {
  await expect(
    handlePrintingApi(
      logoRequest("PUT", { scope: "COMPANY", logo: sampleLogo }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    handlePrintingApi(
      logoRequest("PUT", { scope: "BRANCH", logo: { ...sampleLogo, data: "AAAA" } }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    handlePrintingApi(
      logoRequest("PUT", {
        scope: "BRANCH",
        logo: sampleLogo,
        printOptions: { size: "oversized", ink: "enhanced" },
      }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 400 });
  await handlePrintingApi(
    logoRequest("PUT", { scope: "BRANCH", logo: sampleLogo }),
    env(),
    repository,
  );
  const state = await loadTenantConfigurationState(db, env() as never, actor.tenantId);
  expect(JSON.stringify(state)).not.toContain(sampleLogo.data);
  expect(state.documentTemplates.some((t) => t.documentType === "RECEIPT_LOGO")).toBe(false);
  actor.permissions = [permissions.settingsHardwareView];
  await expect(
    handlePrintingApi(logoRequest("DELETE", undefined, "?scope=BRANCH"), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
  // Anyone who can open the Printers page can see the current logo.
  const seen = await (await handlePrintingApi(logoRequest("GET"), env(), repository))!.json();
  expect(seen.branch).toMatchObject(sampleLogo);
});

it("saves how customers pay the branch by M-Pesa for its receipts, with an audit record", async () => {
  const put = (body: unknown) =>
    handlePrintingApi(
      new Request("http://localhost/api/seramet/printing/receipt-payment", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env(),
      repository,
    );
  const metadata = async () => {
    const row = await db
      .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
      .bind(actor.tenantId, branchId)
      .first<{ payload_json: string }>();
    return JSON.parse(row!.payload_json).metadata ?? {};
  };
  const contact = {
    typography: { family: "Classic", size: "large", spacing: 1.5 },
    location: "Kipro Centre",
    phone: "+254 700 000 000",
    socials: ["Instagram @example"],
  };
  await expect(
    put({ method: "NONE", contact: { ...contact, location: "a\nb" } }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    put({
      method: "NONE",
      contact: { ...contact, typography: { ...contact.typography, spacing: 10 } },
    }),
  ).rejects.toMatchObject({ status: 400 });
  const saved = await put({
    contact,
    method: "PAYBILL",
    number: "247247",
    accountNumber: "MONA-01",
  });
  expect(saved!.status).toBe(200);
  expect((await metadata()).receiptPayment).toEqual({
    method: "PAYBILL",
    number: "247247",
    accountNumber: "MONA-01",
  });
  expect((await put({ method: "POCHI", number: "254712345678" }))!.status).toBe(200);
  expect((await metadata()).receiptPayment).toEqual({ method: "POCHI", number: "0712 345 678" });
  const audit = await db
    .prepare("SELECT COUNT(*) n FROM audit_events WHERE action='RECEIPT_PAYMENT_SET'")
    .first<{ n: number }>();
  expect(audit!.n).toBe(2);

  await expect(put({ method: "TILL", number: "12" })).rejects.toMatchObject({
    status: 400,
    message: "Enter the till number: 5 to 7 digits.",
  });
  await expect(put({ method: "CARD" })).rejects.toMatchObject({ status: 400 });
  await expect(
    put({ branchId: crypto.randomUUID(), method: "TILL", number: "4235484" }),
  ).rejects.toMatchObject({ status: 403 });
  // Removing it leaves the branch's other settings alone.
  expect((await put({ method: "NONE" }))!.status).toBe(200);
  expect((await metadata()).receiptPayment).toBeUndefined();
  expect((await metadata()).receiptContact).toEqual(contact);
  const templates = { FOOD_KOT: { top: [{ kind: "line" }], bottom: [] } };
  await expect(
    put({ method: "NONE", contact: { ...contact, templates: { ...templates, UNKNOWN: {} } } }),
  ).rejects.toMatchObject({ status: 400 });
  await put({ method: "NONE", contact: { ...contact, templates } });
  await put({ method: "NONE", contact });
  expect((await metadata()).receiptContact.templates).toEqual(templates);
  await put({ method: "NONE", contact: { ...contact, templates: {} } });
  expect((await metadata()).receiptContact.templates).toEqual({});
  actor.permissions = [permissions.settingsHardwareView];
  await expect(put({ method: "TILL", number: "4235484" })).rejects.toMatchObject({
    status: 403,
  });
});

it("saves how kitchen orders reach the kitchen for the manager's branch, with an audit record", async () => {
  const put = (body: unknown) =>
    handlePrintingApi(
      new Request("http://localhost/api/seramet/printing/kitchen-mode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env(),
      repository,
    );
  const saved = await put({ kitchenMode: "KDS_ONLY" });
  expect(saved!.status).toBe(200);
  expect(await saved!.json()).toMatchObject({ branchId, kitchenMode: "KDS_ONLY" });
  const row = await db
    .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
    .bind(actor.tenantId, branchId)
    .first<{ payload_json: string }>();
  expect(JSON.parse(row!.payload_json).metadata.kitchenMode).toBe("KDS_ONLY");
  const audit = await db
    .prepare("SELECT COUNT(*) n FROM audit_events WHERE action='KITCHEN_MODE_SET'")
    .first<{ n: number }>();
  expect(audit!.n).toBe(1);

  const bar = { kitchenMode: "KDS_ONLY", barScreen: true };
  await expect(put(bar)).rejects.toMatchObject({ status: 400 });
  await db
    .prepare(
      "INSERT INTO stations(tenant_id,id,branch_id,code,name,station_type,active,payload_json) VALUES (?,?,?,?,?,'BAR',1,'{}')",
    )
    .bind(actor.tenantId, crypto.randomUUID(), branchId, "DRINKS", "Drinks")
    .run();
  const savedBar = async () => {
    const branch = await db
      .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
      .bind(actor.tenantId, branchId)
      .first<{ payload_json: string }>();
    return JSON.parse(branch!.payload_json).metadata.capabilities.BAR_MODULE;
  };
  await put(bar);
  expect(await savedBar()).toBe(true);
  await put({ kitchenMode: "KDS_AND_PRINTER" });
  expect(await savedBar()).toBe(true);
  await put({ ...bar, barScreen: false });
  expect(await savedBar()).toBe(false);
  await expect(put({ kitchenMode: "SOMETHING_ELSE" })).rejects.toMatchObject({ status: 400 });
  await expect(
    put({ branchId: crypto.randomUUID(), kitchenMode: "PRINTER_ONLY" }),
  ).rejects.toMatchObject({ status: 403 });
  actor.permissions = [permissions.settingsHardwareView];
  await expect(put({ kitchenMode: "PRINTER_ONLY" })).rejects.toMatchObject({ status: 403 });
  // Choosing it is an onboarding step, so whoever may run setup can save it too.
  actor.permissions = [permissions.setupManage];
  await expect(put(bar)).rejects.toMatchObject({ status: 403 });
  expect((await put({ kitchenMode: "PRINTER_ONLY" }))!.status).toBe(200);
});

it("negotiates wider financial text only with capable 80mm bridges and persists the width", async () => {
  const saved = async (patch: Partial<ReturnType<typeof configuration>> = {}) =>
    (
      await (await handlePrintingApi(
        request("printers", { ...configuration(), ...patch }),
        env(),
        repository,
      ))!.json()
    ).printer;
  const authorize = async (printerId: string, testKind: string, bridgeFeatures?: string[]) =>
    JSON.parse(
      Buffer.from(
        (
          await (await handlePrintingApi(
            request("authorize", {
              printerId,
              documentType: "TEST",
              testKind,
              recordId: crypto.randomUUID(),
              bridgeFeatures,
            }),
            env(),
            repository,
          ))!.json()
        ).authorization.payload,
        "base64url",
      ).toString("utf8"),
    );
  const width = (payload: { content: string }) =>
    Math.max(...payload.content.split("\n").map((line) => line.length));
  const standard = await saved();
  const legacy = await authorize(standard.id, "RECEIPT");
  expect(legacy.profile.textColumns).toBeUndefined();
  expect(width(legacy)).toBe(42);
  const wide = await authorize(standard.id, "RECEIPT", ["WIDE_TEXT"]);
  expect(wide.profile.textColumns).toBe(45);
  expect(width(wide)).toBe(45);
  const custom = await saved({ id: standard.id, textColumns: 46 });
  expect(custom.textColumns).toBe(46);
  const bill = await authorize(custom.id, "BILL", ["WIDE_TEXT"]);
  expect(bill.profile.textColumns).toBe(46);
  expect(width(bill)).toBe(46);
  const kot = await authorize(custom.id, "FOOD_KOT", ["WIDE_TEXT"]);
  expect(kot.profile.textColumns).toBeUndefined();
  expect(width(kot)).toBeLessThanOrEqual(42);
  const narrow = await saved({ id: standard.id, paperWidth: "58mm" });
  const receipt = await authorize(narrow.id, "RECEIPT", ["WIDE_TEXT"]);
  expect(receipt.profile.textColumns).toBeUndefined();
  expect(width(receipt)).toBe(32);
});

it("negotiates the smaller fallback width and does not widen raster or 58mm jobs", () => {
  const primary = { ...configuration(), textColumns: 46 };
  expect(financialTextColumns(primary, undefined, undefined, ["WIDE_TEXT"])).toBe(46);
  expect(
    financialTextColumns(primary, { ...configuration(), textColumns: 43 }, undefined, [
      "WIDE_TEXT",
    ]),
  ).toBe(43);
  expect(
    financialTextColumns(primary, { ...configuration(), paperWidth: "58mm" }, undefined, [
      "WIDE_TEXT",
    ]),
  ).toBeUndefined();
  expect(financialTextColumns(primary, undefined, "RASTER_ESC_POS", ["WIDE_TEXT"])).toBeUndefined();
  expect(financialTextColumns(primary, undefined, undefined, [])).toBeUndefined();
  for (const textColumns of [41, 47, 44.5]) {
    expect(printerConfigurationSchema.safeParse({ ...primary, textColumns }).success).toBe(false);
  }
});

it("previews a real invoice using the same configured bytes as printing, without a delivery grant or financial write", async () => {
  actor.permissions.push(permissions.invoicesManage, permissions.settingsOrganisationManage);
  const printer = (
    await (await handlePrintingApi(
      request("printers", {
        ...configuration(),
        roles: ["INVOICE", "RECEIPT"],
        textColumns: 46,
        headingSize: "TALL",
      }),
      env(),
      repository,
    ))!.json()
  ).printer;
  await handlePrintingApi(
    logoRequest("PUT", { scope: "BRANCH", logo: sampleLogo }),
    env(),
    repository,
  );
  const state = createEmptyTransactionState(actor.tenantId);
  const id = crypto.randomUUID(),
    receiptId = crypto.randomUUID(),
    stamp = new Date().toISOString();
  state.bills.push({
    id,
    tenantId: actor.tenantId,
    branchId,
    branch: "Disposable branch",
    orderIds: [],
    customer: "Test",
    status: "PAID",
    paymentStatus: "PAID",
    issuedAt: stamp,
    dueAt: stamp,
    lines: [
      {
        id: crypto.randomUUID(),
        name: "Extra long grilled chicken",
        category: "Test",
        quantity: 2,
        unitPrice: 12.34,
        productionStation: "NONE",
      },
    ],
    subtotal: 24.68,
    tax: 0,
    total: 24.68,
    paid: 24.68,
  });
  state.receipts.push({
    id: receiptId,
    tenantId: actor.tenantId,
    branchId,
    invoiceId: id,
    orderId: crypto.randomUUID(),
    branch: "Disposable branch",
    cashier: "Disposable operator",
    customer: "Test",
    issuedAt: stamp,
    total: 24.68,
    paidAmount: 24.68,
    change: 0,
    paymentBreakdown: [{ method: "CASH", amount: 24.68, reference: "TEST ONLY" }],
    reprints: [],
  });
  await repository.saveState(state, actor, "Disposable preview acceptance");
  await hydrateSeededTenantsForTests(db, env());
  const auditCount = () =>
    db
      .prepare("SELECT COUNT(*) n FROM audit_events WHERE tenant_id=?")
      .bind(actor.tenantId)
      .first();
  const read = async (path: string, input: unknown) =>
    (await handlePrintingApi(request(path, input), env(), repository))!.json();
  for (const [documentType, recordId] of [
    ["INVOICE", id],
    ["RECEIPT", receiptId],
  ]) {
    const input = {
      printerId: printer.id,
      documentType,
      recordId,
      bridgeFeatures: ["WIDE_TEXT", "HEADING_SIZE"],
    };
    const before = await auditCount();
    const beforeState = await repository.loadState(actor.tenantId);
    const preview = await read("preview", input);
    expect(preview).toMatchObject({ mode: "Text", paper: "80mm", widthDots: 576, columns: 46 });
    expect(preview.authorization).toBeUndefined();
    expect(await auditCount()).toEqual(before);
    expect(await repository.loadState(actor.tenantId)).toEqual(beforeState);
    const signed = await read("authorize", input);
    const payload = JSON.parse(Buffer.from(signed.authorization.payload, "base64url").toString());
    expect(payload.profile.headingSize).toBe("TALL");
    expect(payload.logo).toEqual(printed(sampleLogo));
    expect(preview.bytes).toBe(encodePrintDocument(payload).toString("base64"));
  }
  const legacy = await read("preview", {
    printerId: printer.id,
    documentType: "INVOICE",
    recordId: id,
  });
  expect(legacy.columns).toBe(42);
  expect(legacy.notes.join(" ")).toContain("3.10.0");
  await expect(
    read("preview", {
      printerId: printer.id,
      documentType: "RECEIPT",
      recordId: receiptId,
      reprintId: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 400 });
  actor.permissions = [];
  await expect(
    read("preview", { printerId: printer.id, documentType: "INVOICE", recordId: id }),
  ).rejects.toMatchObject({ status: 403 });
});

it("proves a ticket never reached a printer only with no release and every approval expired", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const recordId = crypto.randomUUID();
  const slip = `TEST:${actor.id}:${recordId}`;
  const proof = (nowMs = Date.now()) =>
    kitchenTicketNeverReleased(db, actor.tenantId, branchId, slip, 120_000, nowMs);
  expect(await proof()).toEqual({ proven: true });
  const issued = await (await handlePrintingApi(
    request("authorize", {
      printerId: printer.id,
      documentType: "TEST",
      recordId,
      bridgeVersion: "3.12.0",
    }),
    env(),
    repository,
  ))!.json();
  // The approval can still be released for 90 seconds, so nothing is proven yet.
  expect(await proof()).toMatchObject({ proven: false });
  expect(await proof(Date.now() + 121_000)).toEqual({ proven: true });
  // Another slip whose id only starts the same way is not this one.
  expect(
    await kitchenTicketNeverReleased(db, actor.tenantId, branchId, `${slip}:0`, 120_000),
  ).toEqual({ proven: true });
  const granted = await db
    .prepare("SELECT metadata_json FROM audit_events WHERE action='PRINT_DELIVERY_AUTHORIZED'")
    .first<{ metadata_json: string }>();
  expect(JSON.parse(granted!.metadata_json)).toMatchObject({ bridgeVersion: "3.12.0" });
  await handlePrintingApi(
    request("consume", { authorization: issued.authorization }),
    env(),
    repository,
  );
  expect(await proof(Date.now() + 121_000)).toEqual({
    proven: false,
    reason: "A copy of this ticket was released to a printer",
  });
});

it("atomically excludes a late release and automatic recovery across all copies of a claim", async () => {
  const ticket = "KOT:race";
  const claim = crypto.randomUUID();
  const [release, recovery] = await Promise.all([
    kitchenClaimGate(db, actor, ticket, claim, "RELEASE"),
    kitchenClaimGate(db, actor, ticket, claim, "RECOVERY"),
  ]);
  expect(Number(release) + Number(recovery)).toBe(1);
  expect(await kitchenClaimGate(db, actor, ticket, claim, "RELEASE")).toBe(release);
  expect(await kitchenClaimGate(db, actor, ticket, claim, "RECOVERY")).toBe(recovery);
  const second = crypto.randomUUID();
  const safeTicket = "KOT:safe";
  expect(await fenceUnsentKitchenTicket(db, actor, safeTicket, second, 120_000)).toEqual({
    proven: true,
  });
  expect(await kitchenClaimGate(db, actor, safeTicket, second, "RELEASE")).toBe(false);
  expect(await kitchenClaimGate(db, actor, safeTicket, second, "RECOVERY")).toBe(true);
  // A different claim does not bypass the copy reservation; that is independently unique.
  expect(await kitchenClaimGate(db, actor, ticket, "local:hub", "RECOVERY")).toBe(false);
  expect(await kitchenClaimGate(db, actor, "KOT:other", second, "RELEASE")).toBe(true);
  expect(
    await fenceUnsentKitchenTicket(db, actor, "KOT:other", crypto.randomUUID(), 120_000),
  ).toMatchObject({ proven: false });
});

it("accepts signed branch bridge versions and idempotent diagnostics, rejects replay regression and forgery", async () => {
  const printer = (
    await (await handlePrintingApi(request("printers", configuration()), env(), repository))!.json()
  ).printer;
  const bridgeKey = await deriveBridgeSigningKey(
    signingKey,
    actor.tenantId,
    branchId,
    printer.bridgeId,
  );
  const signReport = async (body: Record<string, unknown>, key = bridgeKey) => {
    const payload = JSON.stringify(body);
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(key),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = Array.from(
      new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          cryptoKey,
          new TextEncoder().encode("seramet-bridge-report-v1:" + payload),
        ),
      ),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    return { payload, signature };
  };
  const stamp = Date.now();
  const event = {
    id: crypto.randomUUID(),
    jobId: "KOT:ORDER:0",
    recoveryIdHash: null,
    stage: "UNCERTAIN",
    code: "RELEASE_HTTP_409",
    at: new Date(stamp).toISOString(),
  };
  const body = {
    tenantId: actor.tenantId,
    branchId,
    bridgeId: printer.bridgeId,
    version: "3.13.0",
    sentAt: stamp,
    events: [event],
  };
  const report = async (data: Record<string, unknown>, key?: string) =>
    handlePrintingApi(request("bridge-report", await signReport(data, key)), env(), repository);
  expect(await (await report(body))!.json()).toEqual({ accepted: [event.id] });
  expect(await (await report(body))!.json()).toEqual({ accepted: [event.id] });
  expect(
    await db
      .prepare("SELECT COUNT(*) n FROM audit_events WHERE action='PRINT_BRIDGE_STAGE'")
      .first(),
  ).toEqual({ n: 1 });
  await report({ ...body, version: "3.12.0", sentAt: stamp - 1000, events: [] });
  const reports = await (await handlePrintingApi(
    request("bridge-reports"),
    env(),
    repository,
  ))!.json();
  expect(reports.bridges).toEqual([
    expect.objectContaining({ bridgeId: printer.bridgeId, version: "3.13.0", status: "RECENT" }),
  ]);
  expect(reports.events).toEqual([
    expect.objectContaining({
      jobId: event.jobId,
      code: event.code,
      stage: event.stage,
      bridgeVersion: "3.13.0",
    }),
  ]);
  await expect(report({ ...body, branchId: crypto.randomUUID() })).rejects.toMatchObject({
    status: 403,
  });
  await expect(report({ ...body, sentAt: stamp - 180000 })).rejects.toMatchObject({ status: 403 });
  await expect(
    report({ ...body, events: [{ ...event, code: "customer phone 123" }] }),
  ).rejects.toMatchObject({ status: 400 });
  await db
    .prepare(
      "UPDATE hardware_devices SET trust_status='REVOKED' WHERE tenant_id=? AND device_type='PRINTER_BRIDGE'",
    )
    .bind(actor.tenantId)
    .run();
  await expect(report({ ...body, sentAt: stamp + 1000 })).rejects.toMatchObject({ status: 403 });
});

it("records bounded client failure evidence separately from signed bridge results", async () => {
  const body = {
    recordId: crypto.randomUUID(),
    copyIndex: 0,
    documentType: "TEST",
    code: "AUTHORIZATION_HTTP_409",
  };
  await handlePrintingApi(request("client-failure", body), env(), repository);
  await handlePrintingApi(request("client-failure", body), env(), repository);
  const current = await (await handlePrintingApi(
    request("bridge-reports"),
    env(),
    repository,
  ))!.json();
  expect(current.events).toHaveLength(1);
  expect(current.events[0]).toMatchObject({
    source: "CLIENT_REPORTED",
    stage: "CLIENT_UNCONFIRMED",
    code: body.code,
  });
  await expect(
    handlePrintingApi(
      request("client-failure", { ...body, documentType: "FOOD_KOT" }),
      env(),
      repository,
    ),
  ).rejects.toMatchObject({ status: 403 });
  actor.permissions = [];
  await expect(
    handlePrintingApi(request("bridge-reports"), env(), repository),
  ).rejects.toMatchObject({ status: 403 });
});

it("pulls one branch ticket without a browser and waits for both signed copy outcomes", async () => {
  const notifications: Record<string, unknown>[] = [];
  const repository = new D1AuthoritativeTransactionRepository(db, {
    realtimeHub: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (_url, init) => {
          notifications.push(
            ...JSON.parse(String(init?.body)).events.map(
              (e: { payload: Record<string, unknown> }) => e.payload,
            ),
          );
          return Response.json({});
        },
      }),
    },
  });
  await db
    .prepare(
      "INSERT INTO stations(tenant_id,id,branch_id,code,name,station_type,payload_json) VALUES (?,?,?,?,?,'KITCHEN','{}')",
    )
    .bind(actor.tenantId, crypto.randomUUID(), branchId, "GRILL", "Grill")
    .run();
  const printer = (
    await (await handlePrintingApi(
      request("printers", {
        ...configuration(),
        roles: ["KITCHEN"],
        stations: ["GRILL"],
        copies: 2,
      }),
      env(),
      repository,
    ))!.json()
  ).printer;
  actor.permissions.push(permissions.ordersUpdate);
  const state = createEmptyTransactionState(actor.tenantId);
  const orderId = crypto.randomUUID();
  const obligationId = crypto.randomUUID();

  const stamp = new Date().toISOString();
  const lines = [
    {
      id: crypto.randomUUID(),
      name: "Persisted meal",
      category: "Test",
      quantity: 2,
      unitPrice: 123.45,
      productionStation: "GRILL",
      itemNote: "No salt",
    },
  ];
  state.orders = [
    {
      id: orderId,
      tenantId: actor.tenantId,
      branchId,
      branch: actor.branch,
      customer: "Disposable",
      channel: "Takeaway",
      cashier: actor.name,
      status: "SENT_TO_KITCHEN",
      paymentStatus: "UNPAID",
      createdAt: stamp,
      updatedAt: stamp,
      lines,
      subtotal: 246.9,
      tax: 0,
      total: 246.9,
    },
  ];
  state.kitchenPrintObligations = [
    {
      id: obligationId,
      tenantId: actor.tenantId,
      branchId,
      branch: actor.branch,
      orderId,
      station: "GRILL",
      sourceId: crypto.randomUUID(),
      kind: "ORIGINAL",
      lines,
      status: "PENDING",
      createdAt: stamp,
      updatedAt: stamp,
    },
  ];

  await hydrateSeededTenantsForTests(db, env());

  const started = performance.now();
  await repository.saveState(state, actor, "Disposable print acceptance");
  expect(notifications[0]).toMatchObject({ printPending: true });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const key = await deriveBridgeSigningKey(signingKey, actor.tenantId, branchId, printer.bridgeId);
  const poll = async (events: unknown[] = []) => {
    const payload = JSON.stringify({
      tenantId: actor.tenantId,
      branchId,
      bridgeId: printer.bridgeId,
      version: "3.14.0",
      sentAt: Date.now(),
      pull: true,
      events,
    });
    const signature = createHmac("sha256", key)
      .update("seramet-bridge-report-v1:" + payload)
      .digest("hex");
    return (await handlePrintingApi(
      request("bridge-report", { payload, signature }),
      env(),
      repository,
    ))!.json();
  };
  vi.mocked(authenticateSerametRequest).mockClear();
  const first = await poll();
  expect(first.work).toHaveLength(2);
  expect((await poll()).work).toEqual([]);
  const outcomes = [];
  const times: number[] = [];
  for (const item of first.work) {
    const job = JSON.parse(Buffer.from(item.authorization.payload, "base64url").toString());
    expect(job.content).toContain("Persisted meal");
    await handlePrintingApi(
      request("consume", { authorization: item.authorization }),
      env(),
      repository,
    );
    if (process.env["SERAMET_PRINT_SPEED"] === "1") {
      const bytes = encodePrintDocument(job, job.profile);
      const printer = createServer();
      printer.listen(0, "127.0.0.1");
      await once(printer, "listening");
      try {
        const address = printer.address();
        if (!address || typeof address === "string") throw new Error("TCP printer unavailable");
        const received = once(printer, "connection").then(async ([socket]) => {
          const chunks: Buffer[] = [];
          for await (const chunk of socket) chunks.push(chunk);
          expect(Buffer.concat(chunks)).toEqual(bytes);
          times.push(performance.now() - started);
        });
        // @ts-expect-error Production bridge transport is plain JavaScript.
        const { sendTcp } = await import("../../local-print-bridge/transports.mjs");
        await sendTcp(
          bytes,
          { transport: "TCP", host: "127.0.0.1", port: address.port },
          { localTest: true },
        );
        await received;
      } finally {
        printer.close();
      }
    }
    await expect(
      handlePrintingApi(
        request("consume", { authorization: item.authorization }),
        env(),
        repository,
      ),
    ).rejects.toMatchObject({ status: 409 });
    outcomes.push({
      id: crypto.randomUUID(),
      jobId: job.id,
      stage: "SPOOL_ACCEPTED",
      code: "OK",
      recoveryIdHash: createHash("sha256").update(job.recoveryId).digest("hex"),
      at: new Date().toISOString(),
    });
  }
  if (times.length) {
    console.log("Server save to complete TCP bytes (ms)", times);
    expect(Math.max(...times)).toBeLessThan(1000);
  }
  const status = async () =>
    (await repository.loadState(actor.tenantId)).kitchenPrintObligations![0]!.status;
  await poll([outcomes[0]]);
  expect(await status()).toBe("CLAIMED");
  await poll([outcomes[1]]);
  expect(await status()).toBe("BRIDGE_ACCEPTED");
  expect((await poll()).work).toEqual([]);
  expect(authenticateSerametRequest).not.toHaveBeenCalled();
});
