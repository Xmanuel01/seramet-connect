import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createLocalDevelopmentDatabase } from "../../src/server/database/local-development-database";
import type { ImportPreview } from "../../src/onboarding/types";

type Fixture = {
  tenantId: string;
  userId: string;
  restrictedUserId: string;
  managerAccessToken: string;
  restrictedAccessToken: string;
  firstBranchId: string;
  secondBranchId: string;
};

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), ".seramet", "e2e-fixture.json"), "utf8"),
) as Fixture;

test.describe.configure({ mode: "serial" });

const pendingImportKey = `seramet.menu-import.pending:${JSON.stringify([fixture.tenantId, fixture.userId, fixture.firstBranchId])}`;
const freshPreviewNotice =
  "This import can no longer be confirmed. Choose the file again and review a fresh preview.";

test.describe("confirmed menu import recovery", () => {
  test.afterEach(async () => {
    // The serial suite shares one disposable manager. The original pipeline and
    // scanner cases need their own full five-upload window after these fixtures.
    const db = createLocalDevelopmentDatabase();
    try {
      await db
        .prepare("DELETE FROM rate_limit_buckets WHERE scope_key=? AND bucket='file-import'")
        .bind(`setup-import-upload:${fixture.tenantId}:${fixture.userId}`)
        .run();
    } finally {
      db.close();
    }
  });

  test("a rejected network request with VALIDATED status preserves the confirmed key through reload", async ({
    browser,
  }) => {
    const manager = await browser.newContext();
    try {
      const page = await recoveryPage(manager);
      const preview = await prepareRecoveryImport(page, "INTERRUPTED");
      await saveRecovery(page, preview, false);
      await page.reload();
      const keys: string[] = [];
      await page.route("**/api/seramet/setup/imports/*/commit", async (route) => {
        keys.push(route.request().postDataJSON().idempotencyKey);
        if (keys.length === 1) await route.abort("connectionreset");
        else await route.fallback();
      });
      const statusResponse = page.waitForResponse((response) =>
        response.url().endsWith(`/imports/${preview.id}/status`),
      );
      const dialog = page.getByRole("dialog", { name: "Import menu" });
      await dialog.getByRole("button", { name: "Import 1 items", exact: true }).click();
      expect((await (await statusResponse).json()).result.status).toBe("VALIDATED");
      await expect(
        dialog.getByText("The import could not be confirmed. Try again or reload to resume it."),
      ).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "Import 1 items", exact: true }),
      ).toBeEnabled();
      expect(await recoveryState(page)).toEqual({
        pending: preview.id,
        confirmed: JSON.stringify([preview.id, preview.commitKey]),
      });
      await page.reload();
      await expectPublished(page);
      expect(keys).toEqual([preview.commitKey, preview.commitKey]);
      expect(await publishedRows(preview.id)).toHaveLength(1);
      expect(await recoveryState(page)).toEqual({ pending: null, confirmed: null });
    } finally {
      await manager.close();
    }
  });

  for (const stale of ["expired", "catalogue-changed"] as const) {
    test(`restoring a stale confirmation (${stale}) requires a fresh preview without replay on reload`, async ({
      browser,
    }) => {
      const manager = await browser.newContext();
      try {
        const page = await recoveryPage(manager);
        const preview = await prepareRecoveryImport(page, stale.toUpperCase());
        await saveRecovery(page, preview);
        const db = createLocalDevelopmentDatabase();
        try {
          await db
            .prepare(
              stale === "expired"
                ? "UPDATE setup_imports SET expires_at='2020-01-01T00:00:00.000Z' WHERE tenant_id=? AND id=?"
                : "UPDATE setup_imports SET catalogue_revision='obsolete-preview-revision' WHERE tenant_id=? AND id=?",
            )
            .bind(fixture.tenantId, preview.id)
            .run();
        } finally {
          db.close();
        }
        let attempts = 0;
        page.on("request", (request) => {
          if (request.url().endsWith(`/imports/${preview.id}/commit`)) attempts += 1;
        });
        const rejection = page.waitForResponse((response) =>
          response.url().endsWith(`/imports/${preview.id}/commit`),
        );
        await page.reload();
        const response = await rejection;
        expect(response.status()).toBe(409);
        expect((await response.json()).code).toBe("INVALID_STATE_TRANSITION");
        const dialog = page.getByRole("dialog", { name: "Import menu" });
        await expect(dialog.getByText(freshPreviewNotice)).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
        expect(await recoveryState(page)).toEqual({ pending: null, confirmed: null });
        expect(await publishedRows(preview.id)).toHaveLength(0);
        await page.reload();
        await expect(page.getByRole("button", { name: "Import menu", exact: true })).toBeEnabled();
        await expect(dialog).toBeHidden();
        expect(attempts).toBe(1);
      } finally {
        await manager.close();
      }
    });
  }

  test("a transient restore commit failure retries only the original confirmed key", async ({
    browser,
  }) => {
    const manager = await browser.newContext();
    try {
      const page = await recoveryPage(manager);
      const preview = await prepareRecoveryImport(page, "TRANSIENT");
      await saveRecovery(page, preview);
      const keys: string[] = [];
      await page.route("**/api/seramet/setup/imports/*/commit", async (route) => {
        keys.push(route.request().postDataJSON().idempotencyKey);
        if (keys.length === 1) {
          await route.fulfill({
            status: 503,
            json: {
              code: "DATABASE_UNAVAILABLE",
              // Classification must use the typed response, not message matching.
              message: "Import preview expired; create a new preview before committing",
            },
          });
        } else await route.fallback();
      });
      await page.reload();
      await expectPublished(page);
      expect(keys).toEqual([preview.commitKey, preview.commitKey]);
      expect(await publishedRows(preview.id)).toHaveLength(1);
    } finally {
      await manager.close();
    }
  });

  test("a late publication response preserves a newer confirmed import in the same tab", async ({
    browser,
  }) => {
    const manager = await browser.newContext();
    let releasePublication: () => void = () => {};
    const publicationGate = new Promise<void>((resolve) => {
      releasePublication = resolve;
    });
    try {
      const page = await recoveryPage(manager);
      const older = await prepareRecoveryImport(page, "OLDER");
      // Control only the old publication lifecycle to reproduce same-tab response ordering.
      // The newer preview, interrupted commit, reload and final publication use the real API.
      await page.route(`**/api/seramet/setup/imports/${older.id}`, (route) =>
        route.fulfill({
          json: {
            preview: {
              ...older,
              status: "COMMITTED",
              canCommit: false,
              verification: { status: "VERIFIED" },
              publishStatus: "READY",
              publishKey: "publish:older-fixture",
            },
          },
        }),
      );
      await page.route(`**/api/seramet/setup/imports/${older.id}/status`, (route) =>
        route.fulfill({
          json: {
            result: {
              status: "COMMITTED",
              publishStatus: "PUBLISHING",
              worker: null,
              progress: {
                total: 1,
                processed: 1,
                created: 1,
                updated: 0,
                skipped: 0,
                failed: 0,
                needsReview: 0,
                verified: true,
              },
            },
          },
        }),
      );
      let publishing = false;
      await page.route(`**/api/seramet/setup/imports/${older.id}/publish`, async (route) => {
        publishing = true;
        await publicationGate;
        await route.fulfill({
          json: { result: { status: "PUBLISHED", queued: false, duplicate: true } },
        });
      });
      await saveRecovery(page, older);
      await page.reload();
      await expect.poll(() => publishing).toBe(true);
      const dialog = page.getByRole("dialog", { name: "Import menu" });
      await dialog.locator('input[type="file"]').setInputFiles({
        name: "newer-menu.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(recoveryCsv("NEWER")),
      });
      const keys: string[] = [];
      await page.route("**/api/seramet/setup/imports/*/commit", async (route) => {
        keys.push(route.request().postDataJSON().idempotencyKey);
        if (keys.length === 1) await route.abort("connectionreset");
        else await route.fallback();
      });
      await dialog.getByRole("button", { name: "Import 1 items", exact: true }).click();
      await expect(
        dialog.getByText("The import could not be confirmed. Try again or reload to resume it."),
      ).toBeVisible();
      const newerState = await recoveryState(page);
      expect(newerState.pending).toBeTruthy();
      expect(newerState.pending).not.toBe(older.id);
      expect(newerState.confirmed).toBe(JSON.stringify([newerState.pending, keys[0]]));
      // The publish hook refreshes the catalogue after reading the old response.
      const refreshed = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/seramet/setup/menu-catalog",
      );
      releasePublication();
      await refreshed;
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: "Import 1 items", exact: true }),
      ).toBeEnabled();
      expect(await recoveryState(page)).toEqual(newerState);
      await page.reload();
      await expectPublished(page);
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      expect(await publishedRows(newerState.pending!)).toHaveLength(1);
    } finally {
      releasePublication();
      await manager.close();
    }
  });
});

test("authenticated manager imports a menu in one step, through a reload, onto the POS", async ({
  browser,
}) => {
  const manager = await browser.newContext();
  await authorize(manager, fixture.userId, fixture.managerAccessToken, fixture.firstBranchId);
  const page = await manager.newPage();
  await establishSession(page, fixture.userId, fixture.firstBranchId);
  await page.goto("/menu-import");
  await expect(page.getByRole("button", { name: "Import menu" })).toBeEnabled();
  await page.getByRole("button", { name: "Import menu" }).click();

  const dialog = page.getByRole("dialog", { name: "Import menu" });
  await dialog.getByRole("button", { name: "More options" }).click();
  await dialog.getByLabel("If an item is already on your menu").selectOption("CREATE");
  await dialog.getByLabel("Where the items go").selectOption("SELECTED_BRANCHES");
  const branchA = dialog.getByLabel(/Pilot Branch A/);
  if (!(await branchA.isChecked())) await branchA.check();
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "browser-certified-menu.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(menuCsv(41)),
  });

  await expect(dialog.getByText("Browser imported 01", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Import 41 items" })).toBeEnabled();
  // Hold the first confirmed request before it reaches the server.
  let commitAttempts = 0;
  const commitKeys: unknown[] = [];
  let releaseFirstRequest: () => void = () => {};
  const firstRequestGate = new Promise<void>((resolve) => {
    releaseFirstRequest = resolve;
  });
  await page.route("**/api/seramet/setup/imports/*/commit", async (route) => {
    commitAttempts += 1;
    commitKeys.push(route.request().postDataJSON().idempotencyKey);
    if (commitAttempts === 1) {
      await firstRequestGate;
      await route.abort().catch(() => undefined);
      return;
    }
    await route.fallback();
  });
  try {
    await dialog.getByRole("button", { name: "Import 41 items" }).click();
    await expect.poll(() => commitAttempts).toBe(1);
    await page.reload();
  } finally {
    releaseFirstRequest();
  }
  await expect.poll(() => commitAttempts).toBeGreaterThanOrEqual(2);
  expect(commitKeys[0]).toBeTruthy();
  expect(commitKeys[1]).toBe(commitKeys[0]);
  // The closing dialog can remain mounted during its exit animation. Require
  // the durable page-level confirmation, then verify the dialog has closed.
  await expect(
    page.getByRole("main").getByText("Menu imported. Your items are ready.", { exact: true }),
  ).toBeVisible({ timeout: 45_000 });
  await expect(dialog).toBeHidden();

  const published = await latestImport(page);
  expect(published.publishStatus).toBe("PUBLISHED");
  const beforeReplay = await publishedRows(published.id);
  expect(beforeReplay).toHaveLength(41);
  expect(
    beforeReplay.every(
      (row) =>
        row.branch_id === fixture.firstBranchId &&
        row.active === 1 &&
        row.sellable === 1 &&
        row.available === 1,
    ),
  ).toBe(true);
  for (let attempt = 0; attempt < 2; attempt++) {
    const replay = await page.evaluate(async ({ id, publishKey }) => {
      const response = await fetch(`/api/seramet/setup/imports/${encodeURIComponent(id)}/publish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idempotencyKey: publishKey }),
      });
      if (!response.ok) throw new Error(`Publication replay failed: ${response.status}`);
      return (await response.json()).result;
    }, published);
    expect(replay).toMatchObject({ duplicate: true, status: "PUBLISHED" });
  }
  expect(await publishedRows(published.id)).toEqual(beforeReplay);
  await page.reload();
  expect(await latestImport(page)).toMatchObject({ id: published.id, publishStatus: "PUBLISHED" });
  await page.goto("/pos");
  await expect(
    page.getByRole("button", { name: "Add Browser imported 01 to order" }),
  ).toBeVisible();

  const restricted = await browser.newContext();
  await authorize(
    restricted,
    fixture.restrictedUserId,
    fixture.restrictedAccessToken,
    fixture.secondBranchId,
  );
  const restrictedPage = await restricted.newPage();
  await establishSession(restrictedPage, fixture.restrictedUserId, fixture.secondBranchId);
  await restrictedPage.goto("/");
  for (const action of ["inspect", "commit", "publish"] as const) {
    const status = await restrictedPage.evaluate(
      async ({ importId, action }) => {
        const path =
          action === "inspect"
            ? `/api/seramet/setup/imports/${encodeURIComponent(importId)}`
            : `/api/seramet/setup/imports/${encodeURIComponent(importId)}/${action}`;
        const response = await fetch(path, {
          method: action === "inspect" ? "GET" : "POST",
          headers: { "content-type": "application/json" },
          ...(action === "inspect"
            ? {}
            : { body: JSON.stringify({ idempotencyKey: `unauthorized-${action}` }) }),
        });
        return response.status;
      },
      { importId: published.id, action },
    );
    expect(status).toBe(403);
  }
  await restricted.close();
  await manager.close();
});

test("clicking a menu item opens its editor; prices and the photo save and reach the POS", async ({
  browser,
}) => {
  const manager = await browser.newContext();
  await authorize(manager, fixture.userId, fixture.managerAccessToken, fixture.firstBranchId);
  const page = await manager.newPage();
  await establishSession(page, fixture.userId, fixture.firstBranchId);
  await page.goto("/menu-import");
  await page.getByRole("row", { name: "Edit Browser imported 01" }).click();

  const editor = page.getByRole("dialog", { name: "Browser imported 01" });
  await expect(editor.getByLabel("Price *")).toHaveValue("125");
  await editor.getByLabel("Online price").fill("150");
  await editor.getByLabel(/^Price at /).fill("130");
  await editor.getByLabel("Description").fill("Edited in the item popup");
  await editor.locator('input[type="file"]').setInputFiles({
    name: "dish.png",
    mimeType: "image/png",
    buffer: Buffer.from(onePixelPng, "base64"),
  });
  await expect(editor.getByText("Change photo")).toBeVisible();
  if (process.env.SERAMET_E2E_SCREENSHOT_DIR) {
    await editor.screenshot({
      path: `${process.env.SERAMET_E2E_SCREENSHOT_DIR}/menu-item-editor.png`,
    });
  }
  await editor.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Browser imported 01 saved.")).toBeVisible();
  await expect(editor).toBeHidden();

  await page.getByRole("row", { name: "Edit Browser imported 01" }).click();
  await expect(editor.getByLabel("Online price")).toHaveValue("150");
  await expect(editor.getByLabel(/^Price at /)).toHaveValue("130");
  await expect(editor.getByLabel("Description")).toHaveValue("Edited in the item popup");
  const photo = editor.getByRole("img", { name: "Browser imported 01" });
  await expect(photo).toBeVisible();
  // The saved photo is served from the restaurant's public assets and actually loads.
  expect(await photo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await editor.getByRole("button", { name: "Cancel" }).click();

  await page.goto("/pos");
  const tile = page.getByRole("button", { name: "Add Browser imported 01 to order" });
  await expect(tile.getByRole("img", { name: "Browser imported 01" })).toBeVisible();
  await manager.close();
});

test("scanner failures remain quarantined and never create a parsed preview", async ({
  browser,
}) => {
  const cases = [
    ["scanner-unavailable.csv", "SCAN_FAILED"],
    ["scanner-timeout.csv", "SCAN_FAILED"],
    ["scanner-infected.csv", "REJECTED_INFECTED"],
    ["scanner-malformed.csv", "SCAN_FAILED"],
    ["scanner-wrong-sha.csv", "SCAN_FAILED"],
    ["scanner-expired.csv", "SCAN_FAILED"],
    ["scanner-replay.csv", "SCAN_FAILED"],
    ["scanner-auth-failure.csv", "SCAN_FAILED"],
  ] as const;
  const contexts: BrowserContext[] = [];
  const jobs: Array<{ jobId: string; expectedState: string }> = [];
  try {
    for (const [index, [fileName, expectedState]] of cases.entries()) {
      const context = await browser.newContext();
      contexts.push(context);
      const useRestricted = index >= 4;
      await authorize(
        context,
        useRestricted ? fixture.restrictedUserId : fixture.userId,
        useRestricted ? fixture.restrictedAccessToken : fixture.managerAccessToken,
        useRestricted ? fixture.secondBranchId : fixture.firstBranchId,
      );
      const page = await context.newPage();
      await establishSession(
        page,
        useRestricted ? fixture.restrictedUserId : fixture.userId,
        useRestricted ? fixture.secondBranchId : fixture.firstBranchId,
      );
      await page.goto("/");
      const job = await uploadThroughApi(
        page,
        fileName,
        useRestricted ? fixture.secondBranchId : fixture.firstBranchId,
      );
      await expect
        .poll(async () => (await preparationStatus(page, job.jobId)).status, { timeout: 15_000 })
        .toBe("DEAD_LETTER");
      jobs.push({ jobId: job.jobId, expectedState });
    }

    const db = createLocalDevelopmentDatabase();
    try {
      for (const job of jobs) {
        const worker = await db
          .prepare("SELECT payload_json FROM worker_jobs WHERE tenant_id=? AND id=?")
          .bind(fixture.tenantId, job.jobId)
          .first<{ payload_json: string }>();
        expect(worker).toBeTruthy();
        const objectId = String(JSON.parse(worker!.payload_json).objectId);
        const stored = await db
          .prepare("SELECT status FROM stored_objects WHERE tenant_id=? AND id=?")
          .bind(fixture.tenantId, objectId)
          .first<{ status: string }>();
        expect(stored?.status).toBe("QUARANTINED");
        const parsed = await db
          .prepare(
            "SELECT COUNT(*) count FROM setup_imports WHERE tenant_id=? AND source_object_id=?",
          )
          .bind(fixture.tenantId, objectId)
          .first<number>("count");
        expect(Number(parsed)).toBe(0);
        const state = await db
          .prepare(
            "SELECT state FROM file_import_state_events WHERE tenant_id=? AND job_id=? ORDER BY created_at DESC,id DESC LIMIT 1",
          )
          .bind(fixture.tenantId, job.jobId)
          .first<string>("state");
        expect(state).toBe(job.expectedState);
      }
    } finally {
      db.close();
    }
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

async function authorize(
  context: BrowserContext,
  userId: string,
  accessToken: string,
  branchId: string,
) {
  await context.route("**/api/seramet/**", async (route) => {
    await route.continue({
      headers: {
        ...route.request().headers(),
        authorization: `Bearer ${accessToken}`,
        "x-seramet-tenant-id": fixture.tenantId,
        "x-seramet-user-id": userId,
        "x-seramet-branch-id": route.request().headers()["x-seramet-branch-id"] ?? branchId,
      },
    });
  });
}

async function establishSession(page: Page, userId: string, branchId: string) {
  await page.goto("/login");
  await page.evaluate(
    ({ tenantId, userId, branchId }) => {
      sessionStorage.setItem("seramet.session.interactive-sign-in", "1");
      localStorage.setItem("seramet.session.tenant-id", tenantId);
      localStorage.setItem("seramet.session.user-id", userId);
      localStorage.setItem(
        "seramet.session.branch-scope.v2",
        JSON.stringify({ type: "BRANCH", branchId }),
      );
    },
    { tenantId: fixture.tenantId, userId, branchId },
  );
}

async function latestImport(page: Page) {
  return page.evaluate(async () => {
    const response = await fetch("/api/seramet/setup/imports/recent");
    const body = (await response.json()) as {
      imports: Array<{ id: string }>;
    };
    const id = body.imports[0]!.id;
    const inspected = await fetch(`/api/seramet/setup/imports/${encodeURIComponent(id)}`);
    const detail = (await inspected.json()) as {
      preview: { id: string; publishStatus?: string; publishKey?: string };
    };
    return detail.preview;
  });
}

async function publishedRows(importId: string) {
  const db = createLocalDevelopmentDatabase();
  try {
    const rows = await db
      .prepare(
        `SELECT r.row_number,r.committed_entity_id,c.active,c.sellable,b.branch_id,b.available
      FROM setup_import_rows r JOIN menu_catalog_items c ON c.tenant_id=r.tenant_id AND c.id=r.committed_entity_id
      JOIN menu_item_branch_settings b ON b.tenant_id=c.tenant_id AND b.menu_item_id=c.id
      WHERE r.tenant_id=? AND r.import_id=? ORDER BY r.row_number,b.branch_id`,
      )
      .bind(fixture.tenantId, importId)
      .all<{ branch_id: string; active: number; sellable: number; available: number }>();
    return rows.results ?? [];
  } finally {
    db.close();
  }
}

async function uploadThroughApi(page: Page, fileName: string, branchId: string, csv = menuCsv(1)) {
  return page.evaluate(
    async ({ fileName, branchId, csv }) => {
      const base64 = btoa(csv);
      const response = await fetch("/api/seramet/setup/imports/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "MENU",
          originalName: fileName,
          mimeType: "text/csv",
          base64,
          duplicateStrategy: "CREATE",
          idempotencyKey: `e2e-negative:${fileName}:${crypto.randomUUID()}`,
          targetMode: "SELECTED_BRANCHES",
          targetBranchIds: [branchId],
        }),
      });
      if (!response.ok) throw new Error(`Upload failed with ${response.status}`);
      const body = (await response.json()) as { job: { jobId: string } };
      return body.job;
    },
    { fileName, branchId, csv },
  );
}

async function preparationStatus(page: Page, jobId: string) {
  return page.evaluate(async (id) => {
    const response = await fetch(`/api/seramet/setup/imports/jobs/${encodeURIComponent(id)}`);
    const body = (await response.json()) as {
      job: { status: string; result?: { importId?: string } };
    };
    return body.job;
  }, jobId);
}

async function recoveryPage(context: BrowserContext) {
  await authorize(context, fixture.userId, fixture.managerAccessToken, fixture.firstBranchId);
  const page = await context.newPage();
  await establishSession(page, fixture.userId, fixture.firstBranchId);
  await page.goto("/menu-import");
  await expect(page.getByRole("button", { name: "Import menu", exact: true })).toBeEnabled();
  return page;
}

function recoveryCsv(code: string) {
  return (
    "templateVersion,itemCode,name,categoryCode,basePrice,currency,stationCode,available\n" +
    `2,RECOVERY-${code},Recovery ${code},MAIN,125,KES,MAIN,true`
  );
}

async function prepareRecoveryImport(page: Page, code: string) {
  const job = await uploadThroughApi(page, `${code}.csv`, fixture.firstBranchId, recoveryCsv(code));
  let importId: string | undefined;
  await expect
    .poll(async () => {
      importId = (await preparationStatus(page, job.jobId)).result?.importId;
      return importId;
    })
    .toBeTruthy();
  const preview = await page.evaluate(async (id) => {
    const response = await fetch(`/api/seramet/setup/imports/${id}`);
    if (!response.ok) throw new Error(`Inspection failed: ${response.status}`);
    return (await response.json()).preview as ImportPreview;
  }, importId!);
  expect(preview.canCommit).toBe(true);
  return preview;
}

async function saveRecovery(page: Page, preview: ImportPreview, confirmed = true) {
  await page.evaluate(
    ({ key, id, commitKey, confirmed }) => {
      sessionStorage.setItem(key, id);
      if (confirmed) sessionStorage.setItem(`${key}:confirmed`, JSON.stringify([id, commitKey]));
    },
    { key: pendingImportKey, id: preview.id, commitKey: preview.commitKey, confirmed },
  );
}

async function recoveryState(page: Page) {
  return page.evaluate(
    (key) => ({
      pending: sessionStorage.getItem(key),
      confirmed: sessionStorage.getItem(`${key}:confirmed`),
    }),
    pendingImportKey,
  );
}

async function expectPublished(page: Page) {
  await expect(
    page.getByRole("main").getByText("Menu imported. Your items are ready.", { exact: true }),
  ).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole("dialog", { name: "Import menu" })).toBeHidden();
}

function menuCsv(rows: number) {
  return [
    "templateVersion,itemCode,name,categoryCode,basePrice,currency,stationCode,available",
    ...Array.from(
      { length: rows },
      (_, index) =>
        `2,BROWSER-${String(index + 1).padStart(2, "0")},Browser imported ${String(index + 1).padStart(2, "0")},MAIN,125,KES,MAIN,true`,
    ),
  ].join("\n");
}

// A valid 1x1 PNG, so the browser can decode, resize and upload it like a real photo.
const onePixelPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
