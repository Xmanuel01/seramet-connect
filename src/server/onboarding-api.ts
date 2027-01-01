import { permissions } from "@/platform/permissions";
import { authenticateSerametRequest, SerametHttpError, type SerametEnv } from "@/lib/seramet-auth";
import { OnboardingService } from "@/onboarding/onboarding-service";
import { sendActivationCode } from "@/server/branch-activation-api";
import { LocationCurrencyService } from "@/onboarding/location-currency-service";
import {
  fxQuoteSchema,
  manualFxRateSchema,
  onboardingStepSchema,
  accountMappingSchema,
  branchSetupSchema,
  brandSetupSchema,
  businessProfileSchema,
  demoResetSchema,
  deviceSetupSchema,
  diagnosticsExportSchema,
  documentTemplateSetupSchema,
  entitlementSchema,
  externalMappingSchema,
  glovoStoreLinkSchema,
  exportRequestSchema,
  featureFlagSchema,
  importCommitRequestSchema,
  importPreviewRequestSchema,
  manualMenuItemRequestSchema,
  menuItemUpdateRequestSchema,
  historicalSalesPreviewRequestSchema,
  historicalSalesSkipRequestSchema,
  openingStockSchema,
  organisationProvisionSchema,
  providerSetupSchema,
  reasonRequestSchema,
  setupTestRequestSchema,
  setupWeightSchema,
  stationSetupSchema,
  subscriptionLifecycleSchema,
  taxServiceRuleSchema,
} from "@/onboarding/schemas";
import type { ManualMenuItemCreateInput, MenuItemUpdateInput } from "@/onboarding/manual-menu-item";
import type { ManualFxRateInput, OnboardingStepInput } from "@/onboarding/location-currency-types";
import type {
  AccountingMappingInput,
  BranchSetupInput,
  BrandSetupInput,
  BusinessProfileInput,
  DeviceSetupInput,
  DocumentTemplateSetupInput,
  ExternalMappingInput,
  GlovoStoreLinkInput,
  OpeningStockInput,
  OrganisationProvisionInput,
  ProviderSetupInput,
  StationSetupInput,
  TaxServiceRuleInput,
} from "@/onboarding/types";
import { invalidateAuthoritativeConfiguration } from "@/server/database/authoritative-configuration";
import { ServerOperationError } from "@/server/errors";
import { IntegrationError } from "@/integrations/runtime/integration-errors";
import { DatabaseRateLimiter, sensitiveRateLimits } from "@/server/rate-limit";
import { HistoricalSalesMigrationService } from "@/onboarding/historical-sales-migration-service";
import { scannerPipelineConfigured } from "@/server/malware-scanner";

// 10 MiB raw files expand by roughly one third when transported as base64 JSON.
const maxEncodedImportRequestBytes = 14 * 1024 * 1024;
import type { ZodTypeAny } from "zod";
import { requireFullAuthentication } from "@/server/pos-auth-service";

function fileImportCapability(env: SerametEnv) {
  const available = scannerPipelineConfigured({
    scanQueue: env.SERAMET_SCAN_QUEUE,
    workQueue: env.SERAMET_WORK_QUEUE,
    objectStorage: env.SERAMET_OBJECTS,
    evidenceSecret: env.SERAMET_SCANNER_EVIDENCE_SECRET,
  });
  return {
    available,
    reason: available
      ? null
      : "File imports are unavailable until security scanning, quarantine storage and durable workers are configured",
  };
}

async function readMenuCatalog(service: OnboardingService, branchId: string | undefined) {
  try {
    return await service.listMenuCatalog(branchId);
  } catch (cause) {
    if (cause instanceof ServerOperationError) throw cause;
    const correlationId = crypto.randomUUID();
    console.error("Authoritative menu catalogue query failed", { correlationId, cause });
    throw new ServerOperationError(
      "DATABASE_UNAVAILABLE",
      503,
      "Menu catalogue unavailable; support reference " + correlationId,
      correlationId,
    );
  }
}

type SetupSection<T> =
  | { ok: true; status: 200; value: T }
  | { ok: false; status: number; code?: string; message: string; correlationId?: string };

/** One bootstrap section: its value, or the status and public message its endpoint would give. */
async function section<T>(read: () => Promise<T>): Promise<SetupSection<T>> {
  try {
    return { ok: true, status: 200, value: await read() };
  } catch (error) {
    if (error instanceof SerametHttpError)
      return { ok: false, status: error.status, message: error.message };
    if (error instanceof IntegrationError)
      return { ok: false, status: error.statusCode, code: error.code, message: error.message };
    if (error instanceof ServerOperationError)
      return {
        ok: false,
        status: error.status,
        code: error.code,
        message: error.message,
        ...(error.correlationId ? { correlationId: error.correlationId } : {}),
      };
    console.error("Setup bootstrap section failed", error);
    return { ok: false, status: 500, message: "Seramet API failure" };
  }
}

export async function handleOnboardingApi(
  request: Request,
  env: SerametEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/seramet/setup")) return null;
  const actor = await authenticateSerametRequest(request, env);
  if (request.method !== "GET") requireFullAuthentication(actor);
  if (!env.SERAMET_DB) {
    throw new ServerOperationError(
      "DATABASE_UNAVAILABLE",
      503,
      "Authoritative setup database unavailable",
    );
  }
  const service = new OnboardingService(env.SERAMET_DB, actor, env);
  const historicalSales = new HistoricalSalesMigrationService(env.SERAMET_DB, actor, env);
  const locationCurrency = new LocationCurrencyService(env.SERAMET_DB, actor);

  if (
    url.pathname === "/api/seramet/setup/reference/location-currency" &&
    request.method === "GET"
  ) {
    return json({ ok: true, ...(await locationCurrency.listReferences()) });
  }
  if (url.pathname === "/api/seramet/setup/onboarding" && request.method === "GET") {
    return json({ ok: true, onboarding: await locationCurrency.getOnboardingState() });
  }
  if (url.pathname === "/api/seramet/setup/payment-currencies" && request.method === "GET") {
    return json({ ok: true, currencies: await locationCurrency.listPaymentCurrencies() });
  }
  if (url.pathname === "/api/seramet/setup/onboarding/step" && request.method === "POST") {
    const input = await parse<OnboardingStepInput>(request, onboardingStepSchema);
    const onboarding = await locationCurrency.saveOnboardingStep(input);
    if (onboarding.status === "COMPLETED" && actor.permissions.includes(permissions.deviceActivate))
      // Finishing set-up emails the activation code. A failed email never undoes the set-up: the
      // person can ask for another code.
      await sendActivationCode(env, actor).catch((error: Error) =>
        console.warn(JSON.stringify({ event: "ACTIVATION_CODE_NOT_SENT", message: error.message })),
      );
    return json({ ok: true, onboarding });
  }
  if (url.pathname === "/api/seramet/setup/onboarding/resume" && request.method === "POST") {
    // Readiness is measured for the branch the guided setup configures, without persisting it.
    const readiness = await service.recalculateReadiness(actor.branchId || undefined, false);
    return json({
      ok: true,
      onboarding: await locationCurrency.resumeOnboarding(readiness.overallScoreBps),
    });
  }
  if (url.pathname === "/api/seramet/setup/fx-rates/manual" && request.method === "POST") {
    return json(
      {
        ok: true,
        rate: await locationCurrency.saveManualRate(
          await parse<ManualFxRateInput>(request, manualFxRateSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/fx-quotes" && request.method === "POST") {
    return json(
      {
        ok: true,
        quote: await locationCurrency.createFxQuote(
          await parse<{
            branchId: string;
            invoiceId: string;
            paymentMethodId: string;
            baseAmountMinor: number;
            tenderCurrency: string;
            idempotencyKey: string;
          }>(request, fxQuoteSchema),
        ),
      },
      201,
    );
  }

  if (url.pathname === "/api/seramet/setup/bootstrap" && request.method === "GET") {
    // Everything Setup Centre shows when it opens, for one authentication instead of fifteen.
    // Each section succeeds or fails on its own, with the status its own endpoint would give,
    // and the per-section endpoints stay for targeted refreshes.
    const branchId = optional(url, "branchId");
    // Diagnostics include integration and device health: read them once for both sections.
    const integrations = service.integrationHealth();
    const devices = service.deviceHealth();
    integrations.catch(() => undefined);
    devices.catch(() => undefined);
    const [
      centre,
      integrationHealth,
      deviceHealth,
      providers,
      organisationStructure,
      businessProfile,
      options,
      providerMappings,
      openingStock,
      menuCatalog,
      diagnostics,
      onboarding,
      references,
      historicalSalesState,
      importCapability,
    ] = await Promise.all([
      section(async () => ({ setup: await service.getSetupCentre(branchId) })),
      section(async () => ({ integrations: await integrations })),
      section(async () => ({ devices: await devices })),
      section(async () => ({ providers: service.providerDefinitions() })),
      section(async () => await service.listBrandsAndBranches()),
      section(async () => ({ profile: await service.getBusinessProfile() })),
      section(async () => ({ options: await service.setupOptions(branchId) })),
      section(async () => ({ mappings: await service.listExternalMappings() })),
      section(async () => ({ batches: await service.listOpeningStock(branchId) })),
      section(async () => ({ items: await readMenuCatalog(service, branchId) })),
      section(async () => ({ diagnostics: await service.diagnostics({ integrations, devices }) })),
      section(async () => ({ onboarding: await locationCurrency.getOnboardingState() })),
      section(async () => await locationCurrency.listReferences()),
      section(async () => ({ state: await historicalSales.getState() })),
      section(async () => ({ capability: fileImportCapability(env) })),
    ]);
    return json({
      ok: true,
      sections: {
        centre,
        integrationHealth,
        deviceHealth,
        providers,
        organisationStructure,
        businessProfile,
        options,
        providerMappings,
        openingStock,
        menuCatalog,
        diagnostics,
        onboarding,
        references,
        historicalSales: historicalSalesState,
        importCapability,
      },
    });
  }
  if (url.pathname === "/api/seramet/setup/centre" && request.method === "GET") {
    return json({ ok: true, setup: await service.getSetupCentre(optional(url, "branchId")) });
  }
  if (url.pathname === "/api/seramet/setup/organisations" && request.method === "POST") {
    return json(
      {
        ok: true,
        organisation: await service.provisionOrganisation(
          await parse<OrganisationProvisionInput>(request, organisationProvisionSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/organisation-structure" && request.method === "GET") {
    return json({ ok: true, ...(await service.listBrandsAndBranches()) });
  }
  if (url.pathname === "/api/seramet/setup/business-profile" && request.method === "GET") {
    return json({ ok: true, profile: await service.getBusinessProfile() });
  }
  if (url.pathname === "/api/seramet/setup/options" && request.method === "GET") {
    return json({ ok: true, options: await service.setupOptions(optional(url, "branchId")) });
  }
  if (url.pathname === "/api/seramet/setup/brands" && request.method === "POST") {
    return json(
      {
        ok: true,
        brand: await service.createBrand(await parse<BrandSetupInput>(request, brandSetupSchema)),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/business-profile" && request.method === "POST") {
    return json(
      {
        ok: true,
        setup: await service.updateBusinessProfile(
          await parse<BusinessProfileInput>(request, businessProfileSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/branches" && request.method === "POST") {
    return json(
      {
        ok: true,
        branch: await service.createBranch(
          await parse<BranchSetupInput>(request, branchSetupSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/branches/duplicate-review" && request.method === "GET") {
    return json({ ok: true, review: await service.previewDuplicateBranches() });
  }
  const duplicateDeactivate =
    /^\/api\/seramet\/setup\/branches\/([^/]+)\/deactivate-empty-duplicate$/.exec(url.pathname);
  if (duplicateDeactivate && request.method === "POST") {
    const body = await parse<{ reason: string }>(request, reasonRequestSchema);
    return json({
      ok: true,
      result: await service.deactivateEmptyDuplicateBranch(
        decodeURIComponent(duplicateDeactivate[1]!),
        body.reason,
      ),
    });
  }
  if (url.pathname === "/api/seramet/setup/manual-menu-items" && request.method === "POST") {
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `manual-menu-item:${actor.tenantId}:${actor.id}`,
      sensitiveRateLimits.configuration,
    );
    return json(
      {
        ok: true,
        item: await service.createManualMenuItem(
          await parse<ManualMenuItemCreateInput>(request, manualMenuItemRequestSchema),
        ),
      },
      201,
    );
  }
  const menuItemUpdate = /^\/api\/seramet\/setup\/menu-items\/([^/]+)$/.exec(url.pathname);
  if (menuItemUpdate && request.method === "PATCH") {
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `menu-item-update:${actor.tenantId}:${actor.id}`,
      sensitiveRateLimits.configuration,
    );
    return json({
      ok: true,
      item: await service.updateMenuItem(
        decodeURIComponent(menuItemUpdate[1]!),
        await parse<MenuItemUpdateInput>(request, menuItemUpdateRequestSchema),
      ),
    });
  }
  if (url.pathname === "/api/seramet/setup/imports/uploads" && request.method === "POST") {
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `setup-import-upload:${actor.tenantId}:${actor.id}`,
      sensitiveRateLimits.fileImport,
    );
    const body = await parse<{
      branchId?: string;
      targetMode?: "TENANT_MASTER" | "SELECTED_BRANCHES" | "ROW_BRANCHES";
      targetBranchIds?: string[];
      kind: "MENU" | "INVENTORY" | "SUPPLIER" | "STAFF" | "OPENING_STOCK" | "CONFIGURATION";
      originalName: string;
      mimeType: string;
      base64: string;
      duplicateStrategy: "CREATE" | "UPDATE" | "SKIP" | "ERROR";
      idempotencyKey: string;
      columnMap?: Record<string, string>;
      referenceMap?: { stations?: Record<string, string> };
    }>(request, importPreviewRequestSchema, maxEncodedImportRequestBytes);
    return json(
      {
        ok: true,
        job: await service.queueImportPreparation({
          ...(body.branchId ? { branchId: body.branchId } : {}),
          ...(body.targetMode ? { targetMode: body.targetMode } : {}),
          ...(body.targetBranchIds ? { targetBranchIds: body.targetBranchIds } : {}),
          kind: body.kind,
          originalName: body.originalName,
          mimeType: body.mimeType,
          bytes: decodeBase64(body.base64),
          duplicateStrategy: body.duplicateStrategy,
          idempotencyKey: body.idempotencyKey,
          ...(body.columnMap ? { columnMap: body.columnMap } : {}),
          ...(body.referenceMap ? { referenceMap: body.referenceMap } : {}),
        }),
      },
      202,
    );
  }
  if (url.pathname === "/api/seramet/setup/imports/preview" && request.method === "POST") {
    throw new SerametHttpError(
      410,
      "Synchronous import preview is unavailable; submit a quarantined import upload",
    );
  }
  const preparationStatus = /^\/api\/seramet\/setup\/imports\/jobs\/([^/]+)$/.exec(url.pathname);
  if (preparationStatus && request.method === "GET") {
    return json({
      ok: true,
      job: await service.importPreparationStatus(decodeURIComponent(preparationStatus[1]!)),
    });
  }
  if (url.pathname === "/api/seramet/setup/imports/capability" && request.method === "GET") {
    return json({ ok: true, capability: fileImportCapability(env) });
  }
  if (url.pathname === "/api/seramet/setup/imports/recent" && request.method === "GET") {
    return json({ ok: true, imports: await service.recentMenuImports() });
  }
  const inspectImport = /^\/api\/seramet\/setup\/imports\/([^/]+)$/.exec(url.pathname);
  if (inspectImport && request.method === "GET") {
    return json({
      ok: true,
      preview: await service.inspectImport(decodeURIComponent(inspectImport[1]!)),
    });
  }
  const importStatus = /^\/api\/seramet\/setup\/imports\/([^/]+)\/status$/.exec(url.pathname);
  if (importStatus && request.method === "GET") {
    return json({
      ok: true,
      result: await service.importStatus(decodeURIComponent(importStatus[1]!)),
    });
  }
  if (url.pathname === "/api/seramet/setup/historical-sales" && request.method === "GET") {
    return json({ ok: true, state: await historicalSales.getState() });
  }
  if (url.pathname === "/api/seramet/setup/historical-sales/preview" && request.method === "POST") {
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `historical-sales-preview:${actor.tenantId}:${actor.id}`,
      sensitiveRateLimits.fileImport,
    );
    const body = await parse<{
      sourceSystem: string;
      originalName: string;
      mimeType: string;
      base64: string;
    }>(request, historicalSalesPreviewRequestSchema, maxEncodedImportRequestBytes);
    return json(
      {
        ok: true,
        preview: await historicalSales.preview({
          sourceSystem: body.sourceSystem,
          originalName: body.originalName,
          mimeType: body.mimeType,
          bytes: decodeBase64(body.base64),
        }),
      },
      201,
    );
  }
  const historicalSalesCommit = /^\/api\/seramet\/setup\/historical-sales\/([^/]+)\/commit$/.exec(
    url.pathname,
  );
  if (historicalSalesCommit && request.method === "POST") {
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `historical-sales-commit:${actor.tenantId}:${actor.id}`,
      sensitiveRateLimits.configuration,
    );
    const body = await parse<{ idempotencyKey: string }>(request, importCommitRequestSchema);
    return json({
      ok: true,
      result: await historicalSales.commit(
        decodeURIComponent(historicalSalesCommit[1]!),
        body.idempotencyKey,
      ),
    });
  }
  if (url.pathname === "/api/seramet/setup/historical-sales/skip" && request.method === "POST") {
    const body = await parse<{ reason: string }>(request, historicalSalesSkipRequestSchema);
    return json({ ok: true, result: await historicalSales.skip(body.reason) }, 201);
  }
  const commitImport = /^\/api\/seramet\/setup\/imports\/([^/]+)\/commit$/.exec(url.pathname);
  if (commitImport && request.method === "POST") {
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `setup-import-commit:${actor.tenantId}:${actor.id}`,
      sensitiveRateLimits.configuration,
    );
    const body = await parse<{ idempotencyKey: string; publishWhenVerified?: boolean }>(
      request,
      importCommitRequestSchema,
    );
    return json({
      ok: true,
      result: await service.commitImport(
        decodeURIComponent(commitImport[1]!),
        body.idempotencyKey,
        {
          autoPublish: body.publishWhenVerified === true,
        },
      ),
    });
  }
  const publishImport = /^\/api\/seramet\/setup\/imports\/([^/]+)\/publish$/.exec(url.pathname);
  if (publishImport && request.method === "POST") {
    await new DatabaseRateLimiter(env.SERAMET_DB).consume(
      `setup-import-publish:${actor.tenantId}:${actor.id}`,
      sensitiveRateLimits.configuration,
    );
    const body = await parse<{ idempotencyKey: string }>(request, importCommitRequestSchema);
    return json({
      ok: true,
      result: await service.publishImport(
        decodeURIComponent(publishImport[1]!),
        body.idempotencyKey,
      ),
    });
  }
  if (url.pathname === "/api/seramet/setup/opening-stock" && request.method === "POST") {
    return json(
      {
        ok: true,
        batch: await service.createOpeningStock(
          await parse<OpeningStockInput>(request, openingStockSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/opening-stock" && request.method === "GET") {
    return json({ ok: true, batches: await service.listOpeningStock(optional(url, "branchId")) });
  }
  const openingApprove = /^\/api\/seramet\/setup\/opening-stock\/([^/]+)\/approve$/.exec(
    url.pathname,
  );
  if (openingApprove && request.method === "POST") {
    const body = await parse<{ reason: string }>(request, reasonRequestSchema);
    return json({
      ok: true,
      batch: await service.approveOpeningStock(decodeURIComponent(openingApprove[1]!), body.reason),
    });
  }
  const openingPost = /^\/api\/seramet\/setup\/opening-stock\/([^/]+)\/post$/.exec(url.pathname);
  if (openingPost && request.method === "POST") {
    return json({
      ok: true,
      batch: await service.postOpeningStock(decodeURIComponent(openingPost[1]!)),
    });
  }
  if (url.pathname === "/api/seramet/setup/recipes/validate" && request.method === "GET") {
    return json({ ok: true, validation: await service.validateRecipes() });
  }
  if (url.pathname === "/api/seramet/setup/account-mappings" && request.method === "POST") {
    return json(
      {
        ok: true,
        mapping: await service.configureAccountMapping(
          await parse<AccountingMappingInput>(request, accountMappingSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/tax-service-rules" && request.method === "POST") {
    return json(
      {
        ok: true,
        rule: await service.configureTaxServiceRule(
          await parse<TaxServiceRuleInput>(request, taxServiceRuleSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/stations" && request.method === "POST") {
    const station = await service.configureStation(
      await parse<StationSetupInput>(request, stationSetupSchema),
    );
    // Order routing and kitchen screens read stations from the cached configuration.
    await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    return json({ ok: true, station }, station.created ? 201 : 200);
  }
  if (url.pathname === "/api/seramet/setup/provider-connections" && request.method === "POST") {
    return json(
      {
        ok: true,
        connection: await service.configureProviderConnection(
          await parse<ProviderSetupInput>(request, providerSetupSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/glovo/link" && request.method === "POST") {
    try {
      const linked = await service.linkGlovoStore(
        await parse<GlovoStoreLinkInput>(request, glovoStoreLinkSchema),
      );
      return json({ ok: true, ...linked }, 201);
    } finally {
      await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    }
  }
  if (url.pathname === "/api/seramet/setup/uber-eats/authorize" && request.method === "POST") {
    const input = await readObject(request);
    const branchId = text(input["branchId"]);
    if (!branchId) throw new ServerOperationError("VALIDATION_FAILED", 400, "Choose a branch");
    const orderChannelId = text(input["orderChannelId"]);
    return json({
      ok: true,
      ...(await service.startUberEatsLink({
        branchId,
        environment: input["environment"] === "PRODUCTION" ? "PRODUCTION" : "SANDBOX",
        ...(orderChannelId ? { orderChannelId } : {}),
      })),
    });
  }
  if (url.pathname === "/api/seramet/setup/uber-eats/stores" && request.method === "POST") {
    const input = await readObject(request);
    return json({ ok: true, ...(await service.uberEatsLinkStores(text(input["ticket"]))) });
  }
  if (url.pathname === "/api/seramet/setup/uber-eats/link" && request.method === "POST") {
    const input = await readObject(request);
    const storeId = text(input["storeId"]);
    if (!storeId) throw new ServerOperationError("VALIDATION_FAILED", 400, "Choose an Uber store");
    const orderChannelId = text(input["orderChannelId"]);
    try {
      const linked = await service.linkUberEatsStore({
        ticket: text(input["ticket"]),
        storeId,
        ...(orderChannelId ? { orderChannelId } : {}),
      });
      return json({ ok: true, ...linked }, 201);
    } finally {
      // The order runtime reads connections and channels from the cached configuration; a link
      // that failed part-way may still have changed them.
      await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    }
  }
  if (url.pathname === "/api/seramet/setup/uber-eats/disconnect" && request.method === "POST") {
    const input = await readObject(request);
    const connectionId = text(input["connectionId"]);
    const storeId = text(input["storeId"]);
    if (!connectionId || !storeId)
      throw new ServerOperationError("VALIDATION_FAILED", 400, "Choose a linked Uber store");
    try {
      return json({
        ok: true,
        ...(await service.disconnectUberEatsStore({ connectionId, storeId })),
      });
    } finally {
      await invalidateAuthoritativeConfiguration(env.SERAMET_DB, actor.tenantId);
    }
  }
  if (url.pathname === "/api/seramet/setup/providers" && request.method === "GET") {
    return json({ ok: true, providers: service.providerDefinitions() });
  }
  if (url.pathname === "/api/seramet/setup/provider-mappings" && request.method === "GET") {
    return json({
      ok: true,
      mappings: await service.listExternalMappings(optional(url, "connectionId")),
    });
  }
  if (url.pathname === "/api/seramet/setup/provider-mappings" && request.method === "POST") {
    return json(
      {
        ok: true,
        mapping: await service.configureExternalMapping(
          await parse<ExternalMappingInput>(request, externalMappingSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/devices" && request.method === "POST") {
    return json(
      {
        ok: true,
        device: await service.configureDevice(
          await parse<DeviceSetupInput>(request, deviceSetupSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/document-templates" && request.method === "POST") {
    return json(
      {
        ok: true,
        template: await service.configureDocumentTemplate(
          await parse<DocumentTemplateSetupInput>(request, documentTemplateSetupSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/tests" && request.method === "POST") {
    const body = await parse<{
      branchId?: string;
      testType: "PRINT" | "ORDER" | "INTEGRATION" | "DEVICE";
      targetType: string;
      targetId?: string;
      idempotencyKey: string;
    }>(request, setupTestRequestSchema);
    return json({ ok: true, test: await service.runTest(body) }, 201);
  }
  if (url.pathname === "/api/seramet/setup/integration-health" && request.method === "GET") {
    return json({ ok: true, integrations: await service.integrationHealth() });
  }
  if (url.pathname === "/api/seramet/setup/device-health" && request.method === "GET") {
    return json({ ok: true, devices: await service.deviceHealth() });
  }
  if (url.pathname === "/api/seramet/setup/diagnostics" && request.method === "GET") {
    return json({ ok: true, diagnostics: await service.diagnostics() });
  }
  if (url.pathname === "/api/seramet/setup/diagnostics/exports" && request.method === "POST") {
    return json(
      {
        ok: true,
        export: await service.requestDiagnosticsExport(
          await parse(request, diagnosticsExportSchema),
        ),
      },
      202,
    );
  }
  const diagnosticExport = /^\/api\/seramet\/setup\/diagnostics\/exports\/([^/]+)$/.exec(
    url.pathname,
  );
  if (diagnosticExport && request.method === "GET") {
    return json({
      ok: true,
      export: await service.getDiagnosticsExport(decodeURIComponent(diagnosticExport[1]!)),
    });
  }
  if (url.pathname === "/api/seramet/setup/feature-flags" && request.method === "POST") {
    return json({
      ok: true,
      featureFlag: await service.setFeatureFlag(await parse(request, featureFlagSchema)),
    });
  }
  if (url.pathname === "/api/seramet/setup/entitlements" && request.method === "POST") {
    return json({
      ok: true,
      entitlement: await service.setEntitlement(await parse(request, entitlementSchema)),
    });
  }
  if (url.pathname === "/api/seramet/setup/subscriptions/lifecycle" && request.method === "POST") {
    return json(
      {
        ok: true,
        lifecycle: await service.setSubscriptionLifecycle(
          await parse(request, subscriptionLifecycleSchema),
        ),
      },
      201,
    );
  }
  if (url.pathname === "/api/seramet/setup/section-weights" && request.method === "POST") {
    const body = await parse<{
      section: import("@/onboarding/types").SetupSection;
      weightBps: number;
    }>(request, setupWeightSchema);
    return json({ ok: true, weight: await service.setSectionWeight(body.section, body.weightBps) });
  }
  if (url.pathname === "/api/seramet/setup/demo/reset" && request.method === "POST") {
    return json(
      { ok: true, reset: await service.resetDemoTenant(await parse(request, demoResetSchema)) },
      202,
    );
  }
  if (url.pathname === "/api/seramet/setup/menu-catalog" && request.method === "GET") {
    return json({ ok: true, items: await readMenuCatalog(service, optional(url, "branchId")) });
  }
  if (url.pathname === "/api/seramet/setup/exports" && request.method === "POST") {
    return json(
      {
        ok: true,
        export: await service.requestDataExport(await parse(request, exportRequestSchema)),
      },
      202,
    );
  }
  const dataExport = /^\/api\/seramet\/setup\/exports\/([^/]+)(\/download)?$/.exec(url.pathname);
  if (dataExport && request.method === "GET") {
    const includePayload = Boolean(dataExport[2]);
    return json({
      ok: true,
      export: await service.getDataExport(decodeURIComponent(dataExport[1]!), includePayload),
    });
  }
  return null;
}

async function parse<T>(request: Request, schema: ZodTypeAny, maxBytes = 1_048_576): Promise<T> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (declaredLength > maxBytes) throw new SerametHttpError(413, "Request body is too large");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new SerametHttpError(413, "Request body is too large");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SerametHttpError(400, "Request body must be valid JSON");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new SerametHttpError(
      400,
      result.error.issues
        .map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`)
        .join("; "),
    );
  }
  return result.data as T;
}

function decodeBase64(value: string) {
  try {
    const normalized = value.replace(/^data:[^;]+;base64,/, "");
    const binary = atob(normalized);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    throw new SerametHttpError(400, "Import payload is not valid base64");
  }
}

function optional(url: URL, key: string) {
  return url.searchParams.get(key)?.trim() || undefined;
}

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** A small JSON object body; anything else reads as empty so field checks report what is missing. */
async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body = (await request.json().catch(() => undefined)) as unknown;
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
