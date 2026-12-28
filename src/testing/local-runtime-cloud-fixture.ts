import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { authenticateSerametRequest, type SerametEnv, type ServerActor } from "@/lib/seramet-auth";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { HYBRID_POLICY_KEY } from "@/hybrid/rollout-contract";
import { DEPLOYMENT_KEY, type DeploymentStage } from "@/hybrid/progressive-deployment";
import type { D1Database } from "@/server/database/d1";
import {
  createMigratedTestDatabase,
  type SqliteD1TestDatabase,
} from "@/server/database/sqlite-test-adapter";
import { hydrateSeededTenantsForTests } from "@/testing/configuration-fixture";
import { derivePin } from "@/server/pos-auth-service";
import { handleHybridSyncApi } from "@/server/hybrid-sync-api";
import { D1AuthoritativeTransactionRepository } from "@/server/database/authoritative-transaction-repository";

/**
 * Test-only: an in-process "cloud" (the real Phase 2/3 sync API on a migrated SQLite database)
 * with one restaurant, two branches, staff with PINs, cash and M-Pesa tenders, a small chart of
 * accounts and menu, and an enrolled local installation. `fetch` routes the local runtime's
 * cloud requests to the handler, and `offline` makes them fail as a network outage would.
 * Callers must `vi.mock("@/lib/seramet-auth")` with authenticateSerametRequest as a mock.
 */
export type CloudFixture = Awaited<ReturnType<typeof createCloudFixture>>;

export const CLOUD_URL = "https://cloud.seramet.test";

export async function createCloudFixture(
  options: {
    tenantId?: string;
    ingest?: boolean;
    deploymentStage?: DeploymentStage;
    /** A migrated database to use instead of SQLite; its `sqlite` handle is then absent. */
    database?: D1Database;
  } = {},
) {
  const db = (options.database ?? createMigratedTestDatabase()) as SqliteD1TestDatabase;
  const env: SerametEnv = {
    SERAMET_DB: db,
    SERAMET_ENVIRONMENT: "production",
    // Phase 4 platform switch: off unless a test asks for ingestion.
    ...(options.ingest ? { HYBRID_INGEST_ENABLED: "true" } : {}),
  };
  const tenantId = options.tenantId ?? `tenant-${randomUUID().slice(0, 8)}`;
  const branchId = "branch-west";
  const otherBranchId = "branch-east";
  const deviceId = "till-west-1";
  const stamp = new Date().toISOString();
  const exec = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await exec(
    `INSERT INTO tenants (id,slug,legal_name,trading_name,default_currency,timezone,locale,active,payload_json,created_at,updated_at)
     VALUES (?,?,?,?,'KES','Africa/Nairobi','en-KE',1,?,?,?)`,
    tenantId,
    tenantId,
    "Test Grill Ltd",
    "Test Grill",
    JSON.stringify({
      id: tenantId,
      slug: tenantId,
      legalName: "Test Grill Ltd",
      tradingName: "Test Grill",
      active: true,
      defaultCurrency: "KES",
      timezone: "Africa/Nairobi",
      locale: "en-KE",
      countryCode: "KE",
      createdAt: stamp,
      updatedAt: stamp,
    }),
    stamp,
    stamp,
  );
  for (const [id, code, name] of [
    [branchId, "WEST", "Westlands"],
    [otherBranchId, "EAST", "Eastleigh"],
  ] as const) {
    await exec(
      `INSERT INTO branches (tenant_id,id,code,name,timezone,business_day_cutoff_minutes,active,lifecycle_state,payload_json)
       VALUES (?,?,?,?,'Africa/Nairobi',240,1,'ACTIVE',?)`,
      tenantId,
      id,
      code,
      name,
      JSON.stringify({
        id,
        tenantId,
        code,
        name,
        address: "",
        phone: "",
        email: "",
        active: true,
        metadata: { kitchenMode: "PRINTER_ONLY" },
      }),
    );
    await exec(
      `INSERT INTO stations (tenant_id,id,branch_id,code,name,station_type,active,payload_json)
       VALUES (?,?,?,?,?,'KITCHEN',1,'{}')`,
      tenantId,
      `${id}-kitchen`,
      id,
      "KITCHEN",
      "Kitchen",
    );
  }
  await exec(
    `INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json)
     VALUES (?,?,?,'POS_TERMINAL','Till','ACTIVE','ACTIVE',?,'{}')`,
    tenantId,
    deviceId,
    branchId,
    stamp,
  );
  for (const [key, id, type] of [
    ["CUSTOMER_RECEIVABLE", "receivable", "ASSET"],
    ["SALES_REVENUE", "revenue", "INCOME"],
    ["TAX_PAYABLE", "vat", "LIABILITY"],
    ["SERVICE_CHARGE", "service", "INCOME"],
    ["CASH", "drawer-cash", "CASH"],
    ["PAYMENT_CLEARING", "clearing", "ASSET"],
  ] as const) {
    await exec(
      "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,'KES',1,'{}')",
      tenantId,
      id,
      id,
      id,
      type,
    );
    await exec(
      `INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at)
       VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED','setup',?)`,
      tenantId,
      key,
      key,
      id,
      stamp,
    );
  }
  const methods = [
    { id: "cash", code: "CASH", displayName: "Cash", category: "CASH", requiresReference: false },
    {
      id: "mpesa",
      code: "MPESA",
      displayName: "M-Pesa",
      category: "DIGITAL_WALLET",
      requiresReference: true,
    },
    { id: "card", code: "CARD", displayName: "Card", category: "CARD", requiresReference: true },
  ];
  for (const [index, method] of methods.entries())
    await exec(
      "INSERT INTO payment_methods (tenant_id,id,code,category,active,payload_json) VALUES (?,?,?,?,1,?)",
      tenantId,
      method.id,
      method.code,
      method.category,
      JSON.stringify({
        ...method,
        tenantId,
        enabled: true,
        sortOrder: index + 1,
        requiresCustomer: false,
        supportsRefund: true,
        supportsSplit: true,
        metadata: {},
      }),
    );
  for (const [index, [code, type, name]] of [
    ["DINE_IN", "DINE_IN", "Dine in"],
    ["TAKEAWAY", "TAKEAWAY", "Takeaway"],
    ["DELIVERY", "DELIVERY", "Own delivery"],
  ].entries())
    await exec(
      "INSERT INTO order_channels (tenant_id,id,code,channel_type,active,payload_json) VALUES (?,?,?,?,1,?)",
      tenantId,
      code,
      code,
      type,
      JSON.stringify({
        id: code,
        tenantId,
        code,
        displayName: name,
        channelType: type,
        enabled: true,
        requiresCustomer: false,
        requiresTable: false,
        requiresAddress: false,
        isExternallyPaid: false,
        sortOrder: index + 1,
        metadata: {},
      }),
    );
  for (const [id, code, price] of [
    ["menu-nyama", "NYAMA", 120_000],
    ["menu-pilau", "PILAU", 80_000],
    ["menu-juice", "JUICE", 25_000],
  ] as const) {
    await exec(
      `INSERT INTO menu_catalog_items (tenant_id,id,code,name,category_code,selling_price_minor,currency,service_charge_applicable,sellable,active,payload_json,created_at,updated_at)
       VALUES (?,?,?,?,'FOOD',?,'KES',0,1,1,'{}',?,?)`,
      tenantId,
      id,
      code,
      code,
      price,
      stamp,
      stamp,
    );
    await exec(
      `INSERT INTO menu_item_branch_settings (tenant_id,branch_id,menu_item_id,available,channel_availability_json,updated_at)
       VALUES (?,?,?,1,'{}',?)`,
      tenantId,
      branchId,
      id,
      stamp,
    );
  }
  // Roles: cashier, supervisor. Staff: two at the west branch with PINs, one east-only.
  const cashierPermissions = [
    permissions.posAccess,
    permissions.ordersView,
    permissions.ordersCreate,
    permissions.ordersUpdate,
    permissions.ordersServe,
    permissions.kitchenOperate,
    permissions.paymentsCollect,
    permissions.invoicesManage,
    permissions.cashOpen,
    permissions.cashAdjust,
    permissions.cashClose,
    permissions.paymentsRefundRequest,
    permissions.deliveryDispatch,
    permissions.wasteRecord,
  ].filter(Boolean);
  const roles: Array<[string, string, readonly string[]]> = [
    ["role-cashier", "Cashier", cashierPermissions],
    ["role-supervisor", "Supervisor", allPermissionCodes],
  ];
  for (const [id, name, granted] of roles) {
    await exec(
      "INSERT INTO roles (tenant_id,id,code,name,active,payload_json) VALUES (?,?,?,?,1,'{}')",
      tenantId,
      id,
      id.toUpperCase(),
      name,
    );
    for (const code of new Set(granted))
      await exec(
        "INSERT INTO role_permissions (tenant_id,role_id,permission_code) VALUES (?,?,?)",
        tenantId,
        id,
        code,
      );
  }
  const staff: Array<{ id: string; name: string; role: string; branches: string[]; pin: string }> =
    [
      {
        id: "user-amina",
        name: "Amina Cashier",
        role: "role-cashier",
        branches: [branchId],
        pin: "4826",
      },
      {
        id: "user-peter",
        name: "Peter Supervisor",
        role: "role-supervisor",
        branches: [branchId, otherBranchId],
        pin: "7391",
      },
      {
        id: "user-eli",
        name: "Eli East",
        role: "role-cashier",
        branches: [otherBranchId],
        pin: "5173",
      },
    ];
  for (const person of staff) {
    await exec(
      "INSERT INTO users (tenant_id,id,email,name,password_version,active,payload_json,created_at,updated_at) VALUES (?,?,?,?,1,1,'{}',?,?)",
      tenantId,
      person.id,
      `${person.id}@example.test`,
      person.name,
      stamp,
      stamp,
    );
    await exec(
      "INSERT INTO user_roles (tenant_id,user_id,role_id) VALUES (?,?,?)",
      tenantId,
      person.id,
      person.role,
    );
    for (const branch of person.branches)
      await exec(
        "INSERT INTO user_branches (tenant_id,user_id,branch_id) VALUES (?,?,?)",
        tenantId,
        person.id,
        branch,
      );
    const derived = await derivePin(person.pin);
    await exec(
      `INSERT INTO employee_pin_credentials (tenant_id,user_id,algorithm,algorithm_version,iterations,salt_base64,hash_base64,pin_length,failed_attempts,temporary,must_change,changed_at,changed_by,version)
       VALUES (?,?,'PBKDF2-SHA256',?,?,?,?,?,0,0,0,?,'setup',1)`,
      tenantId,
      person.id,
      derived.algorithmVersion,
      derived.iterations,
      derived.salt,
      derived.hash,
      person.pin.length,
      stamp,
    );
  }
  await exec(
    "INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,?,1,?,?,?)",
    tenantId,
    HYBRID_POLICY_KEY,
    JSON.stringify({
      protocolVersion: 1,
      revision: 1,
      rules: [
        { capability: "cloud-sync", enabled: true },
        ...(options.ingest ? [{ capability: "cloud-ingest", enabled: true }] : []),
      ],
    }),
    "platform-admin",
    stamp,
  );
  // Phase 6: a hub may hold a branch's sales only from the PILOT deployment stage, which the
  // ingestion drills need (the owner's approval is part of the stored record).
  if (options.ingest)
    await exec(
      "INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,?,1,?,?,?)",
      tenantId,
      DEPLOYMENT_KEY,
      JSON.stringify({
        protocolVersion: 1,
        revision: 1,
        branches: [
          {
            branchId,
            stage: options.deploymentStage ?? "PILOT",
            changedAt: stamp,
            changedBy: "platform-admin",
            reason: "Test pilot branch",
            ownerApproval: { approvedBy: "Test owner", statement: "Pilot approved for tests" },
          },
        ],
      }),
      "platform-admin",
      stamp,
    );
  // Stock: one warehouse for the till's branch, rice as an inventory item, and a recipe that
  // consumes 0.25 kg of rice per PILAU, so sales post stock movements like a real restaurant.
  await exec(
    "INSERT INTO warehouses (tenant_id,id,branch_id,code,name,active,payload_json) VALUES (?,?,?,?,?,1,'{}')",
    tenantId,
    "wh-west",
    branchId,
    "MAIN",
    "Westlands store",
  );
  await exec(
    "INSERT INTO inventory_items (tenant_id,id,sku,name,unit,active,payload_json) VALUES (?,?,?,?,?,1,'{}')",
    tenantId,
    "item-rice",
    "RICE",
    "Rice",
    "kg",
  );
  const stateRecord = (entityType: string, id: string, payload: Record<string, unknown>) =>
    exec(
      `INSERT INTO authoritative_records (tenant_id,entity_type,entity_id,branch_id,payload_json,version,created_at,updated_at)
       VALUES (?,?,?,?,?,1,?,?)`,
      tenantId,
      entityType,
      id,
      (payload["branchId"] as string | undefined) ?? null,
      JSON.stringify({ id, ...payload }),
      stamp,
      stamp,
    );
  await stateRecord("state:inventory", "INV-RICE-WEST", {
    tenantId,
    branchId,
    sku: "RICE",
    name: "Rice",
    category: "Dry store",
    branch: branchId,
    stock: 1_000,
    par: 50,
    unit: "kg",
    averageCost: 180,
    supplier: "Test Supplier",
    updatedAt: stamp,
  });
  await stateRecord("state:recipes", "RCP-PILAU", {
    tenantId,
    productId: "menu-pilau",
    dish: "PILAU",
    yieldLabel: "1 plate",
    ingredients: [{ sku: "RICE", quantity: 0.25 }],
    updatedAt: stamp,
  });
  await hydrateSeededTenantsForTests(db, env);

  const manager: ServerActor = {
    id: "user-peter",
    name: "Peter Supervisor",
    tenantId,
    branchId,
    sessionId: "session-peter",
    roleIds: ["role-supervisor"],
    permissions: [...allPermissionCodes],
    assignedBranchIds: [branchId, otherBranchId],
    assignedBranches: [
      { id: branchId, name: "Westlands" },
      { id: otherBranchId, name: "Eastleigh" },
    ],
    branchScope: { type: "BRANCH", branchId },
    branch: "Westlands",
    role: "Supervisor",
    authLevel: "FULL",
  };
  vi.mocked(authenticateSerametRequest).mockResolvedValue(manager);
  const registration = await handleHybridSyncApi(
    new Request(`${CLOUD_URL}/api/seramet/hybrid/sync/v1/devices`, {
      method: "POST",
      body: JSON.stringify({
        hardwareDeviceId: deviceId,
        registrationKey: `registration-${deviceId}-0001`,
        protocolVersion: 1,
        appVersion: "0.3.0-test",
      }),
    }),
    env,
  );
  const registered = (await registration!.json()) as { credential: string; deviceId: string };
  if (registration!.status !== 201)
    throw new Error(`Registration failed: ${JSON.stringify(registered)}`);

  const state = { offline: false, requests: 0 };
  const fetchShim: typeof fetch = async (input, init) => {
    state.requests += 1;
    if (state.offline) throw new TypeError("fetch failed");
    const request = new Request(input as string | URL, init);
    const response = await handleHybridSyncApi(request, env);
    return (
      response ?? new Response(JSON.stringify({ ok: false, code: "NOT_FOUND" }), { status: 404 })
    );
  };
  const cloudRepository = new D1AuthoritativeTransactionRepository(db, {
    requireInvoiceLedger: true,
  });
  return {
    db,
    env,
    tenantId,
    branchId,
    otherBranchId,
    hardwareDeviceId: deviceId,
    installationId: registered.deviceId,
    credential: registered.credential,
    staff,
    manager,
    fetch: fetchShim,
    network: state,
    cloudRepository,
    close: () => db.close(),
  };
}
