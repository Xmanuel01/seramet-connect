/** Gets the disposable e2e branch ready to connect a PC: activated, following the cloud, PIN set. */
import { readFileSync, writeFileSync } from "node:fs";
import { createLocalDevelopmentDatabase } from "../src/server/database/local-development-database";
import { derivePin } from "../src/server/pos-auth-service";

if (process.env.SERAMET_E2E !== "true" || process.env.CI !== "true")
  throw new Error("Disposable local acceptance only");
const file = ".seramet/e2e-fixture.json";
const fixture = JSON.parse(readFileSync(file, "utf8"));
if (!/^e2e-[a-f0-9-]+$/.test(fixture.tenantId)) throw new Error("Disposable tenant required");
const pin = "7391";
const stamp = new Date().toISOString();
const db = createLocalDevelopmentDatabase();
try {
  const run = (sql: string, ...values: unknown[]) =>
    db
      .prepare(sql)
      .bind(...values)
      .run();
  await run(
    "UPDATE branches SET lifecycle_state='ACTIVE' WHERE tenant_id=? AND id=?",
    fixture.tenantId,
    fixture.firstBranchId,
  );
  // One USB printer for everything, saved the way the Printers page leaves it.
  const branch = await db
    .prepare("SELECT payload_json FROM branches WHERE tenant_id=? AND id=?")
    .bind(fixture.tenantId, fixture.firstBranchId)
    .first<{ payload_json: string }>();
  const branchPayload = JSON.parse(branch!.payload_json);
  await run(
    "UPDATE branches SET payload_json=? WHERE tenant_id=? AND id=?",
    JSON.stringify({
      ...branchPayload,
      metadata: { ...branchPayload.metadata, kitchenMode: "PRINTER_ONLY" },
    }),
    fixture.tenantId,
    fixture.firstBranchId,
  );
  const stations = await db
    .prepare("SELECT code FROM stations WHERE tenant_id=? AND branch_id=?")
    .bind(fixture.tenantId, fixture.firstBranchId)
    .all<{ code: string }>();
  await run(
    "INSERT INTO hardware_devices (tenant_id,id,branch_id,device_type,name,trust_status,lifecycle_state,registered_at,payload_json) VALUES (?,?,?,'PRINTER','Till printer','ACTIVE','ACTIVATION_PENDING',?,?)",
    fixture.tenantId,
    `${fixture.tenantId}-printer`,
    fixture.firstBranchId,
    stamp,
    JSON.stringify({
      printing: {
        name: "Till printer",
        bridgeId: "e2e-bridge-000000",
        branchId: fixture.firstBranchId,
        transport: "WINDOWS",
        osPrinterName: "USB Receipt Printer",
        paperWidth: "80mm",
        encoding: "ascii",
        cutter: "partial",
        emphasis: true,
        roles: ["BILL", "RECEIPT", "INVOICE", "KITCHEN", "BAR", "DISPATCH", "REPORT", "FRONT"],
        stations: stations.results!.map((row) => row.code),
        copies: 1,
        enabled: true,
      },
    }),
  );
  await run(
    "INSERT INTO feature_flags (tenant_id,key,enabled,configuration_json,updated_by,updated_at) VALUES (?,'hybrid.rollout.v1',1,?,?,?)",
    fixture.tenantId,
    JSON.stringify({
      protocolVersion: 1,
      revision: 1,
      rules: [{ capability: "cloud-sync", branchId: fixture.firstBranchId, enabled: true }],
    }),
    fixture.userId,
    stamp,
  );
  // The approved accounts every live restaurant sells with.
  const receivable = await db
    .prepare("SELECT id FROM accounts WHERE tenant_id=? AND code='E2E_RECEIVABLE'")
    .bind(fixture.tenantId)
    .first<{ id: string }>();
  for (const [key, type] of [
    ["CUSTOMER_RECEIVABLE", ""],
    ["SALES_REVENUE", "INCOME"],
    ["SERVICE_CHARGE", "INCOME"],
    ["TAX_PAYABLE", "LIABILITY"],
  ] as const) {
    const accountId = type ? `${fixture.tenantId}-${key}` : receivable!.id;
    if (type)
      await run(
        "INSERT INTO accounts (tenant_id,id,code,name,account_type,currency,active,payload_json) VALUES (?,?,?,?,?,'KES',1,'{}')",
        fixture.tenantId,
        accountId,
        key,
        key,
        type,
      );
    await run(
      `INSERT INTO setup_account_mappings (tenant_id,id,scope_key,mapping_key,requirement,account_id,status,finance_signoff_status,updated_by,updated_at)
       VALUES (?,?,'TENANT',?,'REQUIRED',?,'CONFIGURED','APPROVED',?,?)`,
      fixture.tenantId,
      `${fixture.tenantId}-map-${key}`,
      key,
      accountId,
      fixture.userId,
      stamp,
    );
  }
  const derived = await derivePin(pin);
  await run(
    `INSERT INTO employee_pin_credentials (tenant_id,user_id,algorithm,algorithm_version,iterations,salt_base64,hash_base64,pin_length,failed_attempts,temporary,must_change,changed_at,changed_by,version)
     VALUES (?,?,'PBKDF2-SHA256',?,?,?,?,?,0,0,0,?,?,1)`,
    fixture.tenantId,
    fixture.userId,
    derived.algorithmVersion,
    derived.iterations,
    derived.salt,
    derived.hash,
    pin.length,
    stamp,
    fixture.userId,
  );
  writeFileSync(file, JSON.stringify({ ...fixture, pin }, null, 2));
} finally {
  db.close();
}
