import {
  readStoreMenu,
  saveStoreMenu,
  StoreMenuError,
} from "@/integrations/marketplace/store-menu";
import {
  readMarketplacePolicy,
  saveMarketplacePolicy,
} from "@/integrations/marketplace/policy-service";
import {
  exchangeUberAuthorizationCode,
  listUberStores,
  sealUberLinkTicket,
  resolveUberWebhookEnvironment,
  uberCallbackPath,
  uberLinkReturnPath,
  uberPlatformCredentials,
  uberWebhookPath,
  verifyUberLinkState,
} from "@/integrations/delivery/uber-eats/store-link";
import { uberEatsDefinition } from "@/integrations/delivery/uber-eats/adapter";
import { unmatchedDirectPayments } from "@/payments/mpesa-matching";
import { parseMajorAmount } from "@/payments/money";
import { withCachedSchemaCheck } from "@/server/database/schema-check-cache";
import { emptyPaymentOperationsState } from "@/payments/payment-state";
import type { PaymentOperationsState } from "@/payments/types";
import {
  SerametHttpError,
  authenticateSerametRequest,
  authenticatedTenantOf,
  authorizeBranchRead,
  authorizeSerametMutation,
  firstActiveTenantId,
  isDevelopmentAuthRequest,
  type SerametEnv,
  type ServerActor,
} from "@/lib/seramet-auth";
import {
  loadLiveState,
  TransactionConflictError,
  type TransactionMutationResult,
  type TransactionRepository,
} from "@/lib/seramet-repository";
import { createTransactionRepository } from "@/server/database/create-transaction-repository";
import {
  TransactionEngine,
  createEmptyTransactionState,
  type TransactionState,
} from "@/lib/transaction-engine";
import { allPermissionCodes, permissions } from "@/platform/permissions";
import { LOCAL_PILOT_TENANT_ID } from "@/platform/pilot-defaults";
import {
  getConfigurationRepository,
  PlatformConfigurationError,
} from "@/platform/repositories/configuration-repository";
import {
  explicitPosBranch,
  posDraftActions,
  branchReference,
} from "@/lib/transaction-branch-scope";
import { structuredServerLog } from "@/server/logging";
import { ProviderService } from "@/integrations/provider-service";
import {
  createDefaultProviderRegistry,
  getProviderRegistry,
} from "@/integrations/provider-registry";
import type { ProviderCapability } from "@/platform/types";
import {
  resolveLegacyWebhookAlias,
  resolveLegacyWebhookSecret,
} from "@/integrations/payments/legacy-routes";
import { createIntegrationRuntime } from "@/integrations/runtime/create-runtime";
import { IntegrationError } from "@/integrations/runtime/integration-errors";
import { assertDatabaseAvailable } from "@/server/database/d1";
import {
  hydrateTenantConfiguration,
  invalidateAuthoritativeConfiguration,
} from "@/server/database/authoritative-configuration";
import {
  assertProductionOperationalReady,
  isPublicDevelopmentRequest,
  resolveRuntimeConfiguration,
  validateRuntimeConfiguration,
} from "@/server/environment";
import { ServerOperationError, publicError } from "@/server/errors";
import { OrderChannelValidationError } from "@/orders/order-channel-service";
import { handleOperationsApi } from "@/server/operations-api";
import { handleOfflineSyncApi } from "@/server/offline-sync-api";
import { DatabaseRateLimiter, sensitiveRateLimits } from "@/server/rate-limit";
import { requireFullAuthentication } from "@/server/pos-auth-service";
import { validActionKey } from "@/integrations/marketplace/manual-actions";
import { handleInventoryApi } from "@/server/inventory-api";
import { handleCookbookApi } from "@/server/cookbook-api";
import { handleKitchenAnalyticsApi } from "@/server/kitchen-analytics-api";
import { readWorkerVersion } from "@/server/deployment-identity";
import { handlePrepApi } from "@/server/prep-api";
import { handleManagementApi } from "@/server/management-api";
import { handleFinanceApi } from "@/server/finance-api";
import { handleBooksApi } from "@/server/books-api";
import { handleDocumentsApi } from "@/server/documents-api";
import { handleDailyClosingApi } from "@/server/daily-closing-api";
import { handleDocumentEmailApi } from "@/server/document-email-api";
import { handleEmailApi } from "@/server/email/email-api";
import {
  closingMutationActions,
  closingStateForReader,
  DailyClosingError,
} from "@/payments/daily-closing";
import { handleOnboardingApi } from "@/server/onboarding-api";
import { handleTableManagementApi } from "@/server/table-management-api";
import { handleIntelligenceApi } from "@/server/intelligence-api";
import { handleCrmApi } from "@/server/crm-api";
import { handleEnterpriseApi } from "@/server/enterprise-api";
import { handleGuestApi } from "@/server/guest-api";
import { CURRENT_SCHEMA_VERSION } from "@/server/database/schema-version";
import { handleRegistrationApi } from "@/server/registration-api";
import { handleSupabaseAuthApi } from "@/server/supabase-auth-api";
import { handleIdentityDeviceApi } from "@/server/identity-device-api";
import { handleObjectStorageApi } from "@/server/object-storage-api";
import { handleMenuImagesApi } from "@/server/menu-images-api";
import { effectiveMenuImage } from "@/menu-images/image-state";
import { handleRealtimeApi } from "@/server/realtime-api";
import { findOverdueDurableWork } from "@/server/worker-health";
import { handlePrintingApi } from "@/server/printing-api";
import { handleEtimsApi } from "@/server/etims/etims-api";
import { handleScannerInternalApi } from "@/server/scanner-internal-api";

type MutationRequest = {
  action?: string;
  payload?: unknown;
  idempotencyKey?: string;
  expectedRevision?: number;
};

function marketplaceActionKey(request: Request, bodyKey: unknown) {
  const key = bodyKey ?? request.headers.get("idempotency-key");
  if (!validActionKey(key))
    throw new SerametHttpError(400, "A valid marketplace idempotencyKey is required");
  return key;
}

function authorizeMarketplaceConnection(actor: ServerActor, connectionId: string) {
  const connection = getConfigurationRepository()
    .listConnections(actor.tenantId)
    .find((item) => item.id === connectionId);
  if (!connection?.branchId) throw new SerametHttpError(404, "Branch connection not found");
  authorizeBranchRead(actor, actor.tenantId, connection.branchId);
}

type SnapshotReplaceRequest = {
  state?: TransactionState;
  idempotencyKey?: string;
};

// Requests that can change restaurant configuration (branches, stations, tables, payment
// methods, channels, devices, print routes, templates, roles, users and their access). Sales,
// kitchen, stock, printing jobs and attendance don't, so they never make servers reload it.
// Printing, devices, tables and onboarding also record their own changes explicitly.
const configurationChangingPrefixes = [
  "/api/seramet/configuration",
  "/api/seramet/setup",
  "/api/seramet/access",
  "/api/seramet/employees",
  "/api/seramet/owners",
  "/api/seramet/enterprise",
  "/api/seramet/auth",
  "/api/seramet/devices",
  "/api/seramet/tables",
  "/api/seramet/inventory/warehouses",
];
const configurationNeutralPrefixes = [
  "/api/seramet/integrations/webhooks",
  // Uber sign-in only reads the Uber account; linking the store happens in Setup Centre.
  uberCallbackPath,
];

function changesConfiguration(path: string) {
  if (configurationNeutralPrefixes.some((prefix) => path.startsWith(prefix))) return false;
  return (
    path.startsWith("/api/seramet/integrations") ||
    configurationChangingPrefixes.some((prefix) => path.startsWith(prefix))
  );
}

export async function handleSerametApiRequest(request: Request, env: SerametEnv) {
  const response = await routeSerametApiRequest(request, env);
  // Every server caches configuration until a shared revision moves; a successful change
  // bumps it so all of them read it fresh on their next request. A change made by a signed-in
  // user bumps only their restaurant; one with no known restaurant bumps every restaurant.
  const path = new URL(request.url).pathname;
  if (
    env?.SERAMET_DB &&
    request.method !== "GET" &&
    response.status < 400 &&
    changesConfiguration(path)
  )
    await invalidateAuthoritativeConfiguration(env.SERAMET_DB, authenticatedTenantOf(request));
  return response;
}

async function routeSerametApiRequest(request: Request, env: SerametEnv) {
  env = env ?? {};
  const url = new URL(request.url);

  try {
    if (url.pathname === "/api/seramet/health/live" && request.method === "GET") {
      return json({ ok: true, service: "seramet", timestamp: new Date().toISOString() });
    }

    const runtime = resolveRuntimeConfiguration(env);
    const publicDevelopment = isPublicDevelopmentRequest(request, env);
    if (url.pathname === "/api/seramet/health/operational" && request.method === "GET") {
      const issues = validateRuntimeConfiguration(env);
      if (publicDevelopment) {
        issues.push({
          code: "PUBLIC_DEVELOPMENT_RUNTIME",
          message: "Public deployment requires an explicit staging or production environment",
        });
      }
      if (env.SERAMET_DB && !publicDevelopment) {
        try {
          await assertDatabaseAvailable(env.SERAMET_DB);
          if (runtime.productionLike) await assertCurrentSchema(env.SERAMET_DB);
          else await createTransactionRepository(env.SERAMET_DB).migrate();
        } catch (error) {
          issues.push({
            code: "DATABASE_UNAVAILABLE",
            message: error instanceof Error ? error.message : "Authoritative database failed",
          });
        }
      }
      return json(
        {
          ok: issues.length === 0,
          environment: runtime.environment,
          buildId: runtime.buildId,
          workerVersion: readWorkerVersion(env.SERAMET_VERSION_METADATA),
          database: env.SERAMET_DB ? "authoritative" : "unavailable",
          queue: runtime.durableQueue ? "available" : "unavailable",
          // Binding availability is not consumer execution. Prove a sentinel separately.
          queueConsumerVerification: "NOT_PERFORMED",
          schemaVersion: env.SERAMET_DB ? CURRENT_SCHEMA_VERSION : null,
          issues,
        },
        issues.length === 0 ? 200 : 503,
      );
    }

    if (url.pathname === "/api/seramet/health/ready" && request.method === "GET") {
      const issues = validateRuntimeConfiguration(env);
      if (publicDevelopment) {
        issues.push({
          code: "PUBLIC_DEVELOPMENT_RUNTIME",
          message: "Public deployment requires an explicit staging or production environment",
        });
      }
      if (env.SERAMET_DB && !publicDevelopment) {
        try {
          await assertDatabaseAvailable(env.SERAMET_DB);
          if (runtime.productionLike) await assertCurrentSchema(env.SERAMET_DB);
          else await createTransactionRepository(env.SERAMET_DB).migrate();
          if (runtime.durableQueue) {
            issues.push(...(await findOverdueDurableWork(env.SERAMET_DB)));
          }
        } catch (error) {
          issues.push({
            code: "DATABASE_UNAVAILABLE",
            message: error instanceof Error ? error.message : "Authoritative database failed",
          });
        }
      }
      return json(
        {
          ok: issues.length === 0,
          environment: runtime.environment,
          buildId: runtime.buildId,
          workerVersion: readWorkerVersion(env.SERAMET_VERSION_METADATA),
          database: env.SERAMET_DB ? "authoritative" : "unavailable",
          queue: runtime.durableQueue ? "available" : "unavailable",
          // Binding availability is not consumer execution. Prove a sentinel separately.
          queueConsumerVerification: "NOT_PERFORMED",
          schemaVersion: env.SERAMET_DB ? CURRENT_SCHEMA_VERSION : null,
          issues,
        },
        issues.length === 0 ? 200 : 503,
      );
    }

    // Reject before auth handlers, request-body parsing or repository initialization.
    if (publicDevelopment) {
      return json(
        {
          ok: false,
          code: "PUBLIC_DEVELOPMENT_RUNTIME",
          message: "Public API operations require a configured staging or production environment",
        },
        503,
      );
    }

    const scannerResponse = await handleScannerInternalApi(request, env);
    if (scannerResponse) return scannerResponse;

    const identityResponse = await handleSupabaseAuthApi(request, env);
    if (identityResponse) return identityResponse;

    if (
      url.pathname === "/api/seramet/public/device/startup" &&
      request.method === "GET" &&
      !request.headers.get("cookie")?.includes("seramet_device=")
    ) {
      const unregisteredDeviceResponse = await handleIdentityDeviceApi(request, env);
      if (unregisteredDeviceResponse) return unregisteredDeviceResponse;
    }

    if (runtime.productionLike) assertProductionOperationalReady(env);
    const repo = createTransactionRepository(env.SERAMET_DB, env);
    // Checked once per server instance (re-checked every minute), not on every request; the
    // health probes above still read the version each time.
    if (env.SERAMET_DB)
      await withCachedSchemaCheck(
        env.SERAMET_DB,
        runtime.productionLike ? "exact" : "at-least",
        () => (runtime.productionLike ? assertCurrentSchema(env.SERAMET_DB!) : repo.migrate()),
      );
    else await repo.migrate();
    // Configuration is loaded per restaurant once a request knows which one it acts for
    // (authentication, a public restaurant link, a webhook connection), each time checking the
    // shared revision, so a change made on another server is honoured on the very next request.
    const closingReportResponse = await handleDailyClosingApi(request, env, repo);
    if (closingReportResponse) return closingReportResponse;
    const documentEmailResponse = await handleDocumentEmailApi(request, env, repo);
    if (documentEmailResponse) return documentEmailResponse;
    const emailResponse = await handleEmailApi(request, env);
    if (emailResponse) return emailResponse;
    const printingResponse = await handlePrintingApi(request, env, repo);
    if (printingResponse) return printingResponse;
    const etimsResponse = await handleEtimsApi(request, env);
    if (etimsResponse) return etimsResponse;

    const registrationResponse = await handleRegistrationApi(request, env);
    if (registrationResponse) return registrationResponse;

    const identityDeviceResponse = await handleIdentityDeviceApi(request, env);
    if (identityDeviceResponse) return identityDeviceResponse;

    const objectStorageResponse = await handleObjectStorageApi(request, env);
    if (objectStorageResponse) return objectStorageResponse;
    const menuImagesResponse = await handleMenuImagesApi(request, env);
    if (menuImagesResponse) return menuImagesResponse;

    const realtimeResponse = await handleRealtimeApi(request, env);
    if (realtimeResponse) return realtimeResponse;

    const inventoryResponse = await handleInventoryApi(request, env);
    if (inventoryResponse) return inventoryResponse;
    const cookbookResponse = await handleCookbookApi(request, env);
    if (cookbookResponse) return cookbookResponse;
    const kitchenAnalyticsResponse = await handleKitchenAnalyticsApi(request, env);
    if (kitchenAnalyticsResponse) return kitchenAnalyticsResponse;
    const prepResponse = await handlePrepApi(request, env);
    if (prepResponse) return prepResponse;
    const managementResponse = await handleManagementApi(request, env);
    if (managementResponse) return managementResponse;
    const booksResponse = await handleBooksApi(request, env);
    if (booksResponse) return booksResponse;
    const financeResponse = await handleFinanceApi(request, env);
    if (financeResponse) return financeResponse;
    const documentsResponse = await handleDocumentsApi(request, env);
    if (documentsResponse) return documentsResponse;
    const tableManagementResponse = await handleTableManagementApi(request, env);
    if (tableManagementResponse) return tableManagementResponse;
    const onboardingResponse = await handleOnboardingApi(request, env);
    if (onboardingResponse) return onboardingResponse;
    const intelligenceResponse = await handleIntelligenceApi(request, env);
    if (intelligenceResponse) return intelligenceResponse;
    const crmResponse = await handleCrmApi(request, env);
    if (crmResponse) return crmResponse;
    const guestResponse = await handleGuestApi(request, env, repo);
    if (guestResponse) return guestResponse;
    const enterpriseResponse = await handleEnterpriseApi(request, env);
    if (enterpriseResponse) return enterpriseResponse;
    const operationsResponse = await handleOperationsApi(request, env);
    if (operationsResponse) return operationsResponse;
    const offlineResponse = await handleOfflineSyncApi(request, env, repo);
    if (offlineResponse) return offlineResponse;

    if (url.pathname === "/api/seramet/health" && request.method === "GET") {
      return json({
        ok: true,
        environment: runtime.environment,
        database: repo.authoritative ? "authoritative" : "development-memory",
        persistence: repo.authoritative ? "server-records" : "development-only",
        schemaVersion: repo.authoritative ? CURRENT_SCHEMA_VERSION : null,
        providerMode: providerMode(),
      });
    }

    if (url.pathname === "/api/seramet/menu/catalog" && request.method === "GET") {
      return await getOperationalMenuCatalog(request, env);
    }

    if (url.pathname === "/api/seramet/transactions" && request.method === "GET") {
      return await getTransactions(request, env, repo);
    }

    if (url.pathname === "/api/seramet/transactions" && request.method === "PUT") {
      if (repo.authoritative) {
        throw new SerametHttpError(
          405,
          "Authoritative deployments accept typed server commands, not browser snapshots",
        );
      }
      return await replaceTransactions(request, env, repo);
    }

    if (url.pathname === "/api/seramet/transactions/mutate" && request.method === "POST") {
      return await mutateTransactions(request, env, repo);
    }

    if (url.pathname === "/api/seramet/payments/mpesa/stk" && request.method === "POST") {
      return await createMpesaStk(request, env, repo);
    }

    if (url.pathname === "/api/seramet/payments/mpesa/qr" && request.method === "POST") {
      return await createMpesaQr(request, env, repo);
    }

    if (url.pathname === "/api/seramet/payments/mpesa/unmatched" && request.method === "GET") {
      const actor = await requirePermission(request, env, permissions.paymentsMatch);
      // Unapplied payments and open bills are all in the working set, whatever their age.
      const state = await loadLiveState(repo, actor.tenantId);
      return json({
        ok: true,
        payments: unmatchedDirectPayments(state, actor.tenantId, actor.branchId),
      });
    }

    if (url.pathname === "/api/seramet/payments/prompts/check" && request.method === "POST") {
      const actor = await requirePermission(request, env, permissions.paymentsCollect);
      const input = await readJson<{ intentId?: string }>(request);
      return json({
        ok: true,
        ...(await createIntegrationRuntime(env).checkPendingPrompts(actor.tenantId, {
          branchId: actor.branchId,
          ...(input.intentId ? { intentId: input.intentId, olderThanMs: 0 } : {}),
        })),
      });
    }

    const providerPaymentRoute = /^\/api\/seramet\/payments\/([^/]+)\/(prompt|qr)$/.exec(
      url.pathname,
    );
    if (providerPaymentRoute && request.method === "POST") {
      return await createConfiguredProviderPayment(
        request,
        env,
        repo,
        decodeURIComponent(providerPaymentRoute[1]!),
        providerPaymentRoute[2] === "prompt" ? "PAYMENT_PROMPT" : "QR_PAYMENT",
      );
    }

    const genericWebhookRoute = /^\/api\/seramet\/webhooks\/connections\/([^/]+)$/.exec(
      url.pathname,
    );
    if (genericWebhookRoute && request.method === "POST") {
      await consumeRateLimit(env, `webhook:${genericWebhookRoute[1]}`, sensitiveRateLimits.webhook);
      return await receiveConfiguredWebhook(
        request,
        env,
        repo,
        decodeURIComponent(genericWebhookRoute[1]!),
      );
    }

    // Uber sends every store's events to the one webhook URL of Seramet's Uber app.
    if (url.pathname === uberWebhookPath && request.method === "POST") {
      // Rate-limited per Uber store after the signature check, inside the handler, so unsigned
      // traffic cannot use up the quota of real deliveries.
      return await receiveUberPlatformWebhook(request, env);
    }
    if (url.pathname === uberCallbackPath && request.method === "GET") {
      await consumeRateLimit(env, "uber-eats:callback", sensitiveRateLimits.webhook);
      return await completeUberSignIn(url, env);
    }

    // An optional last segment carries the connection's webhook key for providers, such as
    // M-Pesa, that cannot send a signature header. `/validate` answers M-Pesa's pre-payment check.
    const integrationWebhookRoute =
      /^\/api\/seramet\/integrations\/webhooks\/([^/]+)\/([^/]+)(?:\/([^/]+))?(\/validate)?$/.exec(
        url.pathname,
      );
    if (integrationWebhookRoute && request.method === "POST") {
      await consumeRateLimit(
        env,
        `webhook:${integrationWebhookRoute[1]}:${integrationWebhookRoute[2]}`,
        sensitiveRateLimits.webhook,
      );
      if (integrationWebhookRoute[4]) {
        // Validation only asks whether to accept; the payment is recorded on confirmation.
        return json({ ResultCode: 0, ResultDesc: "Accepted" });
      }
      return await receiveIntegrationWebhook(
        request,
        env,
        decodeURIComponent(integrationWebhookRoute[1]!),
        decodeURIComponent(integrationWebhookRoute[2]!),
        integrationWebhookRoute[3] ? decodeURIComponent(integrationWebhookRoute[3]) : undefined,
      );
    }

    if (url.pathname === "/api/seramet/integrations/alerts" && request.method === "GET") {
      const actor = await requireAnyPermission(request, env, [
        permissions.integrationsOrdersView,
        permissions.settingsIntegrationManage,
        permissions.auditView,
      ]);
      return json({
        ok: true,
        ...(await createIntegrationRuntime(env).alertSummary(actor.tenantId)),
      });
    }

    if (url.pathname === "/api/seramet/integrations/diagnostics" && request.method === "GET") {
      const actor = await requireAnyPermission(request, env, [
        permissions.integrationsOrdersView,
        permissions.settingsIntegrationManage,
        permissions.auditView,
      ]);
      const diagnostics = await createIntegrationRuntime(env).diagnostics(actor.tenantId);
      const allowedConnections = new Set(
        getConfigurationRepository()
          .listConnections(actor.tenantId)
          .filter((connection) => {
            if (!connection.branchId) return actor.branchScope.type === "ALL";
            try {
              authorizeBranchRead(actor, actor.tenantId, connection.branchId);
              return true;
            } catch {
              return false;
            }
          })
          .map((connection) => connection.id),
      );
      return json({
        ok: true,
        ...Object.fromEntries(
          Object.entries(diagnostics).map(([key, records]) => [
            key,
            records.filter((record) => allowedConnections.has(record.connectionId)),
          ]),
        ),
      });
    }

    if (
      url.pathname === "/api/seramet/integrations/marketplace/attention" &&
      request.method === "GET"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsOrdersManage);
      const branchId = url.searchParams.get("branchId") ?? "";
      if (!branchId) throw new SerametHttpError(400, "Branch is required");
      authorizeBranchRead(actor, actor.tenantId, branchId);
      // Polled by every open screen: held orders are open records, so the working set has them
      // all without reading the restaurant's whole history.
      const state = await loadLiveState(
        createTransactionRepository(env.SERAMET_DB, env),
        actor.tenantId,
      );
      const orders = state.orders
        .filter(
          (order) =>
            order.branchId === branchId &&
            order.status === "HELD" &&
            order.externalSource &&
            !order.externalSource.metadata["acceptanceConfirmedAt"],
        )
        .map((order) => ({
          id: order.id,
          reference:
            order.externalSource!.providerDisplayReference ?? order.externalSource!.externalOrderId,
          receivedAt: order.externalSource!.receivedAt,
        }));
      return json({ ok: true, orders });
    }
    if (
      url.pathname === "/api/seramet/integrations/marketplace/ready-time" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsOrdersManage);
      const input = await readJson<{ branchId?: string; orderId?: string; readyAt?: string }>(
        request,
      );
      if (!input.branchId || !input.orderId || typeof input.readyAt !== "string")
        throw new SerametHttpError(400, "Branch, order and ready time are required");
      authorizeBranchRead(actor, actor.tenantId, input.branchId);
      const queued = await createIntegrationRuntime(env).queueReadyTime({
        tenantId: actor.tenantId,
        branchId: input.branchId,
        orderId: input.orderId,
        readyAt: input.readyAt,
        actorId: actor.id,
      });
      return json({ ok: true, queued }, 202);
    }
    if (
      url.pathname === "/api/seramet/integrations/marketplace/decision/recover" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsOrdersManage);
      const input = await readJson<{ branchId?: string; recordId?: string }>(request);
      if (!input.branchId || !input.recordId)
        throw new SerametHttpError(400, "Branch and decision record are required");
      authorizeBranchRead(actor, actor.tenantId, input.branchId);
      const record = await createIntegrationRuntime(env).recoverMarketplaceDecision(
        actor.tenantId,
        input.branchId,
        input.recordId,
        actor.id,
      );
      return json({ ok: true, record });
    }
    if (
      url.pathname === "/api/seramet/integrations/marketplace/decision" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsOrdersManage);
      const input = await readJson<{
        branchId?: string;
        orderId?: string;
        decision?: string;
        prepMinutes?: number;
        reason?: string;
        rejectedInProviderApp?: boolean;
      }>(request);
      if (
        !input.branchId ||
        !input.orderId ||
        !["ACCEPT", "REJECT"].includes(input.decision ?? "") ||
        (input.reason !== undefined && typeof input.reason !== "string")
      )
        throw new SerametHttpError(400, "Order, branch and a supported decision are required");
      authorizeBranchRead(actor, actor.tenantId, input.branchId);
      if (input.decision === "REJECT" && input.rejectedInProviderApp === true) {
        const rejected = await createIntegrationRuntime(env).rejectInProviderApp({
          tenantId: actor.tenantId,
          branchId: input.branchId,
          orderId: input.orderId,
          actorId: actor.id,
          rejectedInProviderApp: true,
          ...(input.reason ? { reason: input.reason } : {}),
        });
        return json({ ok: true, rejected }, 200);
      }
      const queued = await createIntegrationRuntime(env).decideMarketplaceOrder({
        tenantId: actor.tenantId,
        branchId: input.branchId,
        orderId: input.orderId,
        actorId: actor.id,
        decision: input.decision as "ACCEPT" | "REJECT",
        ...(input.prepMinutes !== undefined ? { prepMinutes: input.prepMinutes } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
      });
      return json({ ok: true, queued }, 202);
    }

    if (
      url.pathname === "/api/seramet/integrations/marketplace/menu-preview" &&
      request.method === "GET"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsMenuSync);
      const connectionId = url.searchParams.get("connectionId");
      if (!connectionId) throw new SerametHttpError(400, "connectionId is required");
      authorizeMarketplaceConnection(actor, connectionId);
      return json({
        ok: true,
        ...(await createIntegrationRuntime(env).previewMenuSync(actor.tenantId, connectionId)),
      });
    }

    if (url.pathname === "/api/seramet/integrations/marketplace/policy") {
      const actor = await requirePermission(request, env, permissions.settingsIntegrationManage);
      requireFullAuthentication(actor);
      if (!env.SERAMET_DB) throw new SerametHttpError(503, "Database unavailable");
      if (request.method === "GET") {
        const connectionId = url.searchParams.get("connectionId");
        if (!connectionId) throw new SerametHttpError(400, "connectionId is required");
        return json({
          ok: true,
          ...(await readMarketplacePolicy(env.SERAMET_DB, actor, connectionId)),
        });
      }
      if (request.method === "POST") {
        await new DatabaseRateLimiter(env.SERAMET_DB).consume(
          `${actor.tenantId}:${actor.id}:settings:marketplace-policy`,
          sensitiveRateLimits.configuration,
        );
        return json({
          ok: true,
          ...(await saveMarketplacePolicy(env.SERAMET_DB, actor, await readJson(request))),
        });
      }
      throw new SerametHttpError(405, "Method not allowed");
    }

    if (url.pathname === "/api/seramet/integrations/marketplace/store-menu") {
      if (request.method === "GET") {
        const actor = await requirePermission(request, env, permissions.integrationsMenuSync);
        const connectionId = url.searchParams.get("connectionId");
        if (!connectionId) throw new SerametHttpError(400, "connectionId is required");
        authorizeMarketplaceConnection(actor, connectionId);
        if (!env.SERAMET_DB) throw new SerametHttpError(503, "Database unavailable");
        return json({
          ok: true,
          menu: await storeMenuCall(() =>
            readStoreMenu(env.SERAMET_DB!, actor.tenantId, connectionId),
          ),
        });
      }
      if (request.method === "POST") {
        const actor = await requirePermission(request, env, permissions.integrationsMenuSync);
        const input = await readJson<{ connectionId?: string; itemIds?: unknown }>(request);
        if (!input.connectionId) throw new SerametHttpError(400, "connectionId is required");
        authorizeMarketplaceConnection(actor, input.connectionId);
        if (!env.SERAMET_DB) throw new SerametHttpError(503, "Database unavailable");
        const itemIds =
          input.itemIds === null
            ? null
            : Array.isArray(input.itemIds) &&
                input.itemIds.length <= 5000 &&
                input.itemIds.every((id) => typeof id === "string")
              ? (input.itemIds as string[])
              : undefined;
        if (itemIds === undefined)
          throw new SerametHttpError(400, "itemIds must be a list of menu item ids, or null");
        const saved = await storeMenuCall(() =>
          saveStoreMenu(env.SERAMET_DB!, actor.tenantId, input.connectionId!, itemIds),
        );
        return json({ ok: true, ...saved });
      }
    }

    if (
      url.pathname === "/api/seramet/integrations/marketplace/menu-sync" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsMenuSync);
      const input = await readJson<{
        connectionId?: string;
        confirmedMenuHash?: string;
        allowDestructive?: boolean;
      }>(request);
      if (!input.connectionId || !input.confirmedMenuHash)
        throw new SerametHttpError(400, "connectionId and confirmedMenuHash are required");
      authorizeMarketplaceConnection(actor, input.connectionId);
      const result = await createIntegrationRuntime(env).queueMenuSync(
        actor.tenantId,
        input.connectionId,
        {
          confirmedMenuHash: input.confirmedMenuHash,
          allowDestructive: input.allowDestructive ?? false,
        },
      );
      return json({ ok: true, ...result }, 202);
    }

    if (
      url.pathname === "/api/seramet/integrations/marketplace/availability" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsMenuSync);
      const input = await readJson<{
        branchId?: string;
        internalItemId?: string;
        available?: boolean;
        quantityAvailable?: number;
        connectionIds?: string[];
        idempotencyKey?: string;
        restoreAt?: string;
        reason?: string;
        resourceType?: "ITEM" | "MODIFIER";
      }>(request);
      if (!input.branchId || !input.internalItemId || typeof input.available !== "boolean")
        throw new SerametHttpError(400, "branchId, internalItemId and available are required");
      if (input.resourceType !== undefined && !["ITEM", "MODIFIER"].includes(input.resourceType))
        throw new SerametHttpError(400, "Unsupported menu resource");
      authorizeBranchRead(actor, actor.tenantId, input.branchId);
      if (
        (input.restoreAt !== undefined && typeof input.restoreAt !== "string") ||
        (input.reason !== undefined &&
          (typeof input.reason !== "string" || input.reason.length > 500))
      )
        throw new SerametHttpError(400, "Invalid restoration time or reason");
      if (
        !Array.isArray(input.connectionIds) ||
        !input.connectionIds.length ||
        input.connectionIds.some((id) => typeof id !== "string" || !id)
      )
        throw new SerametHttpError(400, "Select at least one valid marketplace connection");
      const result = await createIntegrationRuntime(env).queueManualAvailability({
        tenantId: actor.tenantId,
        branchId: input.branchId,
        internalItemId: input.internalItemId,
        available: input.available,
        idempotencyKey: marketplaceActionKey(request, input.idempotencyKey),
        resourceType: input.resourceType,
        actorId: actor.id,
        ...(input.restoreAt ? { restoreAt: input.restoreAt } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        connectionIds: input.connectionIds,
        ...(input.quantityAvailable === undefined
          ? {}
          : { quantityAvailable: input.quantityAvailable }),
      });
      const complete = result.outcomes.every(
        ({ status }) => !["REJECTED", "UNKNOWN", "DEAD_LETTER"].includes(status),
      );
      return json(
        { ok: complete, ...result },
        complete
          ? 202
          : result.queued.length
            ? 207
            : result.outcomes.some(({ status }) => status === "UNKNOWN")
              ? 503
              : 400,
      );
    }

    if (
      url.pathname === "/api/seramet/integrations/marketplace/price" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsMenuSync);
      const input = await readJson<{
        connectionId?: string;
        internalItemId?: string;
        price?: number;
        currency?: string;
      }>(request);
      if (
        !input.connectionId ||
        !input.internalItemId ||
        !Number.isFinite(input.price) ||
        !input.currency
      )
        throw new SerametHttpError(
          400,
          "connectionId, internalItemId, price and currency are required",
        );
      authorizeMarketplaceConnection(actor, input.connectionId);
      const queued = await createIntegrationRuntime(env).queuePriceSync({
        actorId: actor.id,
        tenantId: actor.tenantId,
        connectionId: input.connectionId,
        internalItemId: input.internalItemId,
        price: input.price!,
        currency: input.currency,
      });
      return json({ ok: true, queued }, 202);
    }

    if (
      url.pathname === "/api/seramet/integrations/marketplace/store-status" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsStoreManage);
      const input = await readJson<{
        connectionId?: string;
        status?: string;
        startsAt?: string;
        resumeAt?: string;
        idempotencyKey?: string;
      }>(request);
      if (
        !input.connectionId ||
        !input.status ||
        !["OPEN", "PAUSED", "CLOSED_TEMPORARILY"].includes(input.status)
      )
        throw new SerametHttpError(400, "A supported connectionId and status are required");
      authorizeMarketplaceConnection(actor, input.connectionId);
      if (input.resumeAt !== undefined && typeof input.resumeAt !== "string")
        throw new SerametHttpError(400, "Invalid reopening time");
      if (input.startsAt !== undefined && typeof input.startsAt !== "string")
        throw new SerametHttpError(400, "Invalid pause start time");
      const queued = await createIntegrationRuntime(env).queueStoreStatus(
        actor.tenantId,
        input.connectionId,
        input.status as import("@/integrations/marketplace/types").MarketplaceStoreStatus,
        {
          startsAt: input.startsAt,
          resumeAt: input.resumeAt,
          actorId: actor.id,
          idempotencyKey: marketplaceActionKey(request, input.idempotencyKey),
        },
      );
      return json({ ok: true, queued }, 202);
    }

    if (url.pathname === "/api/seramet/integrations/workers/outbox" && request.method === "POST") {
      const actor = await requirePermission(request, env, permissions.integrationsConnectionManage);
      const input = await readJson<{ limit?: number }>(request);
      return json({
        ok: true,
        ...(await createIntegrationRuntime(env).processDueOutbox(actor.tenantId, input.limit)),
      });
    }

    if (
      url.pathname === "/api/seramet/integrations/workers/scheduled-orders" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsOrdersManage);
      return json({
        ok: true,
        ...(await createIntegrationRuntime(env).releaseDueScheduledOrders(actor.tenantId)),
      });
    }

    if (
      url.pathname === "/api/seramet/integrations/workers/recover-marketplace-orders" &&
      request.method === "POST"
    ) {
      const actor = await requirePermission(request, env, permissions.integrationsOrdersManage);
      const input = await readJson<{ connectionId?: string }>(request);
      if (!input.connectionId) throw new SerametHttpError(400, "connectionId is required");
      authorizeMarketplaceConnection(actor, input.connectionId);
      return json({
        ok: true,
        ...(await createIntegrationRuntime(env).recoverActiveOrders(
          actor.tenantId,
          input.connectionId,
        )),
      });
    }

    const connectionTestRoute = /^\/api\/seramet\/integrations\/connections\/([^/]+)\/test$/.exec(
      url.pathname,
    );
    if (connectionTestRoute && request.method === "POST") {
      const actor = await requireIntegrationManager(request, env);
      authorizeMarketplaceConnection(actor, decodeURIComponent(connectionTestRoute[1]!));
      const health = await createIntegrationRuntime(env).testConnection(
        actor.tenantId,
        decodeURIComponent(connectionTestRoute[1]!),
      );
      return json({ ok: true, health });
    }

    const notificationRoute =
      /^\/api\/seramet\/integrations\/connections\/([^/]+)\/payment-notifications$/.exec(
        url.pathname,
      );
    if (notificationRoute && request.method === "POST") {
      const actor = await requirePermission(request, env, permissions.settingsIntegrationManage);
      const registration = await createIntegrationRuntime(env).registerPaymentNotifications(
        actor.tenantId,
        decodeURIComponent(notificationRoute[1]!),
      );
      return json({ ok: true, registration });
    }

    const replayRoute = /^\/api\/seramet\/integrations\/events\/([^/]+)\/replay$/.exec(
      url.pathname,
    );
    if (replayRoute && request.method === "POST") {
      const actor = await requireIntegrationManager(request, env);
      const replay = await createIntegrationRuntime(env).replayEvent(
        actor.tenantId,
        decodeURIComponent(replayRoute[1]!),
        actor.id,
      );
      return json({ ok: true, replay }, 202);
    }

    if (url.pathname === "/api/seramet/integrations/mappings" && request.method === "POST") {
      const actor = await requireIntegrationManager(request, env);
      const input = await readJson<{
        id?: string;
        branchId?: string;
        connectionId?: string;
        resourceType?: import("@/integrations/runtime/models").ExternalResourceType;
        internalId?: string;
        externalId?: string;
        externalParentId?: string;
        status?: import("@/integrations/runtime/models").ExternalMappingStatus;
        metadata?: Record<string, unknown>;
      }>(request);
      if (!input.connectionId || !input.resourceType || !input.internalId || !input.externalId)
        throw new SerametHttpError(
          400,
          "connectionId, resourceType, internalId and externalId are required",
        );
      const mapping = await createIntegrationRuntime(env).upsertMapping(actor.tenantId, {
        ...input,
        connectionId: input.connectionId,
        resourceType: input.resourceType,
        internalId: input.internalId,
        externalId: input.externalId,
        status: input.status ?? "MAPPED",
        metadata: input.metadata ?? {},
      });
      return json({ ok: true, mapping });
    }

    const mappingRoute = /^\/api\/seramet\/integrations\/mappings\/([^/]+)$/.exec(url.pathname);
    if (mappingRoute && request.method === "DELETE") {
      const actor = await requireIntegrationManager(request, env);
      await createIntegrationRuntime(env).unmap(
        actor.tenantId,
        decodeURIComponent(mappingRoute[1]!),
      );
      return json({ ok: true });
    }

    const legacyWebhook = resolveLegacyWebhookAlias(url.pathname);
    if (legacyWebhook && request.method === "POST") {
      return legacyWebhook.mode === "ADAPTER"
        ? await receiveConfiguredWebhook(request, env, repo, legacyWebhook.providerCode)
        : await receiveExternalPaymentWebhook(
            request,
            resolveLegacyWebhookSecret(legacyWebhook, env),
            legacyWebhook.providerCode,
            repo,
            env,
          );
    }

    return json({ ok: false, message: "Seramet API route not found" }, 404);
  } catch (error) {
    if (error instanceof SerametHttpError)
      return json({ ok: false, message: error.message }, error.status);
    if (error instanceof OrderChannelValidationError)
      return json({ ok: false, code: "VALIDATION_FAILED", message: error.message }, 400);
    if (error instanceof PlatformConfigurationError)
      return json(
        {
          ok: false,
          code: "VALIDATION_FAILED",
          message:
            "The selected restaurant configuration is unavailable. Check the branch and try again.",
        },
        400,
      );
    if (error instanceof IntegrationError)
      return json(
        { ok: false, code: error.code, message: error.message, retryable: error.retryable },
        error.statusCode,
      );
    if (error instanceof ServerOperationError) {
      const result = publicError(
        error,
        request.headers.get("x-correlation-id") ?? error.correlationId ?? crypto.randomUUID(),
      );
      return json(result.body, result.status);
    }
    // The database refuses entries dated in a closed day or month; say so plainly.
    const raw = error instanceof Error ? error.message : String(error);
    if (raw.includes("PERIOD_CLOSED"))
      return json(
        {
          ok: false,
          code: "PERIOD_CLOSED",
          message:
            "That month's books are closed. Date this in an open month, or ask finance to reopen the month with a reason.",
        },
        409,
      );
    if (raw.includes("BUSINESS_DATE_CLOSED"))
      return json(
        {
          ok: false,
          code: "BUSINESS_DATE_CLOSED",
          message:
            "That business day is closed. Record this on an open day, or reopen the day with a reason.",
        },
        409,
      );
    const suppliedCorrelation = request.headers.get("x-correlation-id");
    const correlationId =
      suppliedCorrelation && /^[a-zA-Z0-9:_-]{1,128}$/.test(suppliedCorrelation)
        ? suppliedCorrelation
        : crypto.randomUUID();
    structuredServerLog({
      environment: env.SERAMET_ENVIRONMENT ?? "production",
      operation: "api:unhandled",
      result: "failed",
      correlationId,
      metadata: {
        method: request.method,
        // Never log request bodies, query strings, provider tokens or raw SQL errors.
        route:
          url.pathname === "/api/seramet/transactions/mutate" ? "transactions/mutate" : "other",
        errorType: error instanceof Error ? error.name : "Unknown",
        errorCode:
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof error.code === "string" &&
          /^[A-Z0-9_]{1,64}$/.test(error.code)
            ? error.code
            : undefined,
      },
    });
    return json(
      {
        ok: false,
        code: "OPERATION_UNCONFIRMED",
        message: "Seramet could not confirm this operation. Check its status before retrying.",
        correlationId,
      },
      500,
    );
  }
}

async function receiveIntegrationWebhook(
  request: Request,
  env: SerametEnv,
  providerCode: string,
  connectionId: string,
  pathKey?: string,
) {
  // Connection ids are unique per restaurant only: the webhook is accepted only when exactly
  // one active restaurant owns the connection, and only that restaurant's configuration loads.
  const owners = env.SERAMET_DB
    ? (
        (
          await env.SERAMET_DB.prepare(
            `SELECT c.tenant_id FROM provider_connections c
           JOIN tenants t ON t.id=c.tenant_id AND t.active=1
           WHERE c.id=? LIMIT 2`,
          )
            .bind(connectionId)
            .all<{ tenant_id: string }>()
        ).results ?? []
      ).map((row) => row.tenant_id)
    : // Without a database (local development) the in-memory configuration is all there is.
      getConfigurationRepository()
        .listTenants()
        .filter((tenant) =>
          getConfigurationRepository()
            .listConnections(tenant.id)
            .some((connection) => connection.id === connectionId),
        )
        .map((tenant) => tenant.id);
  if (owners.length !== 1) throw new SerametHttpError(404, "Integration connection was not found");
  const tenantId = owners[0]!;
  const configuration = env.SERAMET_DB
    ? await hydrateTenantConfiguration(env.SERAMET_DB, env, tenantId)
    : getConfigurationRepository();
  if (!configuration.listConnections(tenantId).some((connection) => connection.id === connectionId))
    throw new SerametHttpError(404, "Integration connection was not found");
  const assertedTenant = request.headers.get("x-seramet-tenant-id")?.trim();
  if (assertedTenant && assertedTenant !== tenantId)
    throw new SerametHttpError(403, "Webhook tenant does not match its connection");
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > 1_048_576) throw new SerametHttpError(413, "Webhook body is too large");
  const rawBody = new Uint8Array(await request.arrayBuffer());
  const result = await createIntegrationRuntime(env).handleWebhook({
    tenantId,
    providerCode,
    connectionId,
    rawBody,
    headers: {
      ...Object.fromEntries(request.headers.entries()),
      // The adapter compares this with the connection's stored key in constant time.
      ...(pathKey ? { "x-seramet-webhook-secret": pathKey } : {}),
    },
  });
  return integrationWebhookAcknowledgement(providerCode, result);
}

/**
 * Uber's app-wide webhook: checks the signature with the platform client secret, then hands the
 * event to the one restaurant connection that maps the Uber store (`meta.user_id`). Events for a
 * store no restaurant has linked are acknowledged and dropped so Uber does not keep retrying.
 */
export async function receiveUberPlatformWebhook(request: Request, env: SerametEnv) {
  const rawBody = await readBoundedBody(request, 1_048_576);
  const signature = request.headers.get("x-uber-signature") ?? "";
  const verified = await resolveUberWebhookEnvironment(
    env,
    rawBody,
    signature,
    request.headers.get("x-environment"),
  );
  if ("error" in verified) {
    console.warn(
      JSON.stringify({
        event: "uber_webhook_rejected",
        reason: verified.error,
        environmentHeader: request.headers.get("x-environment") ?? null,
      }),
    );
    if (verified.error === "unconfigured")
      throw new SerametHttpError(503, "Uber Eats is not configured on this server");
    throw new SerametHttpError(401, "Webhook signature is invalid");
  }
  const { environment } = verified;
  let storeId: string | undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBody)) as {
      meta?: { user_id?: unknown };
    };
    storeId = typeof parsed.meta?.user_id === "string" ? parsed.meta.user_id : undefined;
  } catch {
    throw new SerametHttpError(400, "Webhook body is not JSON");
  }
  if (!storeId || !env.SERAMET_DB) return new Response(null, { status: 200 });
  await consumeRateLimit(env, `webhook:UBER_EATS:${storeId}`, sensitiveRateLimits.webhook);
  const owners =
    (
      await env.SERAMET_DB.prepare(
        `SELECT m.connection_id FROM provider_mappings m
         JOIN provider_connections c ON c.tenant_id=m.tenant_id AND c.id=m.connection_id
         JOIN tenants t ON t.id=m.tenant_id AND t.active=1
         WHERE m.provider_id=? AND m.resource_type='STORE' AND m.status='MAPPED'
           AND LOWER(m.external_id)=LOWER(?) AND c.environment=? AND c.status<>'DISABLED'
         LIMIT 2`,
      )
        .bind(uberEatsDefinition.id, storeId, environment)
        .all<{ connection_id: string }>()
    ).results ?? [];
  if (owners.length !== 1) {
    console.error(
      JSON.stringify({
        event: "uber_webhook_unrouted",
        environment,
        storeId,
        reason: owners.length ? "store linked to more than one connection" : "store not linked",
      }),
    );
    // Two live links for one store is a Seramet fault: answer with an error so Uber retries the
    // order once the links are repaired, instead of acknowledging and losing it.
    if (owners.length) throw new SerametHttpError(503, "Uber store link is ambiguous");
    return new Response(null, { status: 200 });
  }
  // The signature has proven which Uber app sent this, so the connection sees that environment
  // even when Uber left the header out.
  const headers = new Headers(request.headers);
  headers.set("x-environment", environment.toLowerCase());
  return receiveIntegrationWebhook(
    new Request(request.url, { method: "POST", headers, body: rawBody }),
    env,
    uberEatsDefinition.code,
    owners[0]!.connection_id,
  );
}

/** Reads at most `limit` bytes, whatever Content-Length claims, and refuses anything larger. */
async function readBoundedBody(request: Request, limit: number) {
  if (Number(request.headers.get("content-length") ?? 0) > limit)
    throw new SerametHttpError(413, "Webhook body is too large");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new SerametHttpError(413, "Webhook body is too large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * Uber redirects the browser here after the restaurant signs in. The merchant token and its
 * store list go back to Setup Centre sealed in the URL fragment for the store-choice step.
 */
async function completeUberSignIn(url: URL, env: SerametEnv) {
  const back = (fragment: string) =>
    new Response(null, {
      status: 303,
      headers: {
        Location: `${uberLinkReturnPath}?section=DELIVERY_INTEGRATIONS#${fragment}`,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  const secret = env.SERAMET_JWT_SECRET;
  const state = secret
    ? await verifyUberLinkState(url.searchParams.get("state") ?? "", secret)
    : undefined;
  if (!secret || !state) return back("uberError=expired");
  if (url.searchParams.get("error")) return back("uberError=declined");
  const credentials = uberPlatformCredentials(env, state.environment);
  const code = url.searchParams.get("code");
  if (!credentials || !code || !env.SERAMET_CALLBACK_BASE_URL) return back("uberError=config");
  try {
    const merchantAccessToken = await exchangeUberAuthorizationCode({
      fetch: (input, init) => fetch(input, init),
      environment: state.environment,
      ...credentials,
      redirectUri: `${env.SERAMET_CALLBACK_BASE_URL.replace(/\/$/, "")}${uberCallbackPath}`,
      code,
    });
    const stores = await listUberStores({
      fetch: (input, init) => fetch(input, init),
      environment: state.environment,
      accessToken: merchantAccessToken,
    });
    const ticket = await sealUberLinkTicket({ ...state, merchantAccessToken, stores }, secret);
    return back(`uberLink=${ticket}`);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "uber_sign_in_failed",
        message: error instanceof Error ? error.message : "unknown",
      }),
    );
    const missingScope = error instanceof Error && error.message.includes("eats.pos_provisioning");
    return back(missingScope ? "uberError=scope" : "uberError=uber");
  }
}

async function storeMenuCall<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StoreMenuError) throw new SerametHttpError(error.status, error.message);
    throw error;
  }
}

export function integrationWebhookAcknowledgement(
  providerCode: string,
  result: Record<string, unknown>,
) {
  if (providerCode.toUpperCase() === "UBER_EATS") return new Response(null, { status: 200 });
  return json({ ok: true, ...result }, 200);
}

async function requireIntegrationManager(request: Request, env: SerametEnv) {
  const actor = await authenticateSerametRequest(request, env);
  if (
    !actor.permissions.includes(permissions.settingsIntegrationManage) &&
    !actor.permissions.includes(permissions.auditView)
  ) {
    throw new SerametHttpError(403, "Integration management permission is required");
  }
  return actor;
}

async function requirePermission(
  request: Request,
  env: SerametEnv,
  permission: import("@/platform/types").PermissionCode,
) {
  const actor = await authenticateSerametRequest(request, env);
  if (!actor.permissions.includes(permission)) {
    throw new SerametHttpError(403, `${permission} permission is required`);
  }
  return actor;
}

async function requireAnyPermission(
  request: Request,
  env: SerametEnv,
  allowed: import("@/platform/types").PermissionCode[],
) {
  const actor = await authenticateSerametRequest(request, env);
  if (!allowed.some((permission) => actor.permissions.includes(permission))) {
    throw new SerametHttpError(403, "The required integration permission is missing");
  }
  return actor;
}

async function getOperationalMenuCatalog(request: Request, env: SerametEnv) {
  const actor = await authenticateSerametRequest(request, env);
  if (
    !actor.permissions.includes(permissions.ordersCreate) &&
    !actor.permissions.includes(permissions.kitchenView)
  )
    throw new SerametHttpError(403, "Sales entry or kitchen view permission is required");
  if (!env.SERAMET_DB) {
    throw new SerametHttpError(503, "Authoritative menu database unavailable");
  }
  const url = new URL(request.url);
  const branchId = url.searchParams.get("branchId")?.trim() || actor.branchId;
  authorizeBranchRead(actor, actor.tenantId, branchId);
  const canSell = actor.permissions.includes(permissions.ordersCreate);
  // The tax and service rules load alongside the items rather than after them.
  const now = new Date().toISOString();
  const rulesQuery = canSell
    ? env.SERAMET_DB.prepare(
        `SELECT id,code,rule_type,rate_bps,calculation_mode
     FROM tax_service_rules
     WHERE tenant_id=? AND active=1 AND (branch_id=? OR branch_id IS NULL)
       AND effective_from<=? AND (effective_to IS NULL OR effective_to>?)
     ORDER BY CASE WHEN branch_id=? THEN 0 ELSE 1 END,id`,
      )
        .bind(actor.tenantId, branchId, now, now, branchId)
        .all()
    : undefined;
  // Awaited below; this only keeps a failure from going unobserved if the items query fails.
  void rulesQuery?.catch(() => undefined);
  const rows = await env.SERAMET_DB.prepare(
    `SELECT m.id,m.code,m.sku,m.barcode,m.name,m.category_code,m.description,m.selling_price_minor,
            m.currency,m.tax_rule_id,m.service_charge_applicable,bs.station_id,
            s.code AS station_code,m.sellable,
            COALESCE(bs.selling_price_minor,m.selling_price_minor) AS effective_price_minor,
            bs.available AS available,m.payload_json
     FROM menu_catalog_items m
     JOIN menu_item_branch_settings bs ON bs.tenant_id=m.tenant_id
       AND bs.menu_item_id=m.id AND bs.branch_id=?
     LEFT JOIN stations s ON s.tenant_id=m.tenant_id AND s.id=COALESCE(bs.station_id,m.station_id)
       AND s.branch_id=?
     WHERE m.tenant_id=? AND m.active=1 AND m.sellable=1 AND bs.available=1
     ORDER BY m.category_code,m.name LIMIT 5000`,
  )
    .bind(branchId, branchId, actor.tenantId)
    .all<Record<string, unknown>>();
  // Expose only display/pricing fields, never the full import payload.
  const items = (rows.results ?? []).map(({ payload_json, ...row }) => ({
    ...row,
    ...menuDisplayFields(payload_json, branchId),
  }));
  if (!canSell || !rulesQuery) {
    return json({
      ok: true,
      branchId,
      items: items.map((row) => ({ ...row, effective_price_minor: 0, online_price_minor: null })),
      pricingRules: [],
    });
  }
  const rules = await rulesQuery;
  return json({ ok: true, branchId, items, pricingRules: rules.results ?? [] });
}

function menuDisplayFields(payloadJson: unknown, branchId?: string) {
  const empty = { image_url: null, online_price_minor: null };
  if (typeof payloadJson !== "string") return empty;
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown> | null;
    const assignment = effectiveMenuImage(payload ?? {}, branchId);
    const image = assignment.imageUrl;
    const online = payload?.["onlinePriceMinor"];
    return {
      image_url: typeof image === "string" ? image : null,
      image_credit: assignment.imageCredit,
      thumbnail_url: assignment.thumbnailUrl,
      online_price_minor:
        typeof online === "number" && Number.isSafeInteger(online) && online >= 0 ? online : null,
    };
  } catch {
    return empty;
  }
}

async function getTransactions(request: Request, env: SerametEnv, repo: TransactionRepository) {
  const actor = await authenticateSerametRequest(request, env);
  const params = new URL(request.url).searchParams;
  const branchId = params.get("branchId") ?? actor.branchId;
  authorizeBranchRead(actor, actor.tenantId, branchId);
  const commandKey = params.get("commandKey");
  if (commandKey !== null) {
    if (
      !/^command:[a-f0-9-]{36}$/i.test(commandKey) ||
      branchId !== actor.branchId ||
      actor.branchScope.type !== "BRANCH" ||
      !env.SERAMET_DB
    )
      throw new SerametHttpError(400, "A valid command and specific branch are required");
    if (
      !actor.permissions.includes(permissions.ordersView) &&
      !actor.permissions.includes(permissions.ordersCreate)
    )
      throw new SerametHttpError(403, "Order access is required");
    const row = await env.SERAMET_DB.prepare(
      `SELECT m.action,m.new_revision,
              CASE WHEN length(m.response_json) <= 4096 THEN m.response_json ELSE NULL END AS receipt
       FROM mutation_commits m
       WHERE m.tenant_id=? AND m.idempotency_key=? AND m.actor_id=?
         AND COALESCE(m.device_id,'')=?
         AND EXISTS (SELECT 1 FROM audit_events a WHERE a.tenant_id=m.tenant_id
           AND a.correlation_id=m.correlation_id AND a.entity_id=m.idempotency_key AND a.branch_id=?)`,
    )
      .bind(actor.tenantId, commandKey, actor.id, actor.deviceId ?? "", branchId)
      .first<{ action: string; new_revision: number; receipt: string | null }>();
    if (!row || !posDraftActions.has(row.action)) return json({ ok: true, outcome: "UNCONFIRMED" });
    authorizeSerametMutation(actor, row.action, actor.tenantId, branchId);
    const receipt = JSON.parse(row.receipt ?? "{}") as { orderId?: unknown; branchId?: unknown };
    return json({
      ok: true,
      outcome: "COMMITTED",
      revision: row.new_revision,
      orderId:
        receipt.branchId === branchId && typeof receipt.orderId === "string"
          ? receipt.orderId
          : undefined,
    });
  }
  const revision = await repo.revision(actor.tenantId);
  const known = new URL(request.url).searchParams.get("knownRevision");
  if (
    actor.salesTerminal !== false &&
    actor.permissions.includes(permissions.ordersView) &&
    known !== null &&
    /^\d+$/.test(known) &&
    Number(known) === revision
  )
    return json({ ok: true, unchanged: true, revision });
  const state = await repo.loadState(actor.tenantId);
  // The revision read before loading never claims a newer state than the one returned, so a
  // write that lands in between makes the next refresh reload instead of answering "unchanged".
  return json({ ok: true, state: filterStateForActor(state, actor), revision });
}

async function replaceTransactions(request: Request, env: SerametEnv, repo: TransactionRepository) {
  const actor = await authenticateSerametRequest(request, env);
  const body = await readJson<SnapshotReplaceRequest>(request);
  assertKnownFields(body, ["state", "idempotencyKey"]);
  if (!body.state) throw new SerametHttpError(400, "Missing transaction state");
  authorizeSerametMutation(actor, "replaceState");
  const current = await repo.loadState(actor.tenantId);
  if (body.state.tenantId !== actor.tenantId) {
    throw new SerametHttpError(403, "Cross-tenant snapshot replace denied");
  }
  assertBranchSafeSnapshotReplace(current, body.state, actor);
  const stateToSave = mergeSnapshotForActor(current, body.state, actor);

  const requestHash = await hashJson(body.state);
  const idempotencyKey = body.idempotencyKey ?? request.headers.get("idempotency-key");
  if (idempotencyKey) {
    const cached = await loadCachedIdempotency(repo, actor.tenantId, idempotencyKey, requestHash);
    if (cached) return cached;
  }

  await repo.saveState(stateToSave, actor, "Snapshot replace through Seramet API");
  await createIntegrationRuntime(env).captureTransactionDomainEvents(current, stateToSave);
  const response = { ok: true, state: filterStateForActor(stateToSave, actor) };
  if (idempotencyKey)
    await saveIdempotency(repo, idempotencyKey, actor, "replaceState", requestHash, response);
  return json(response);
}

async function mutateTransactions(request: Request, env: SerametEnv, repo: TransactionRepository) {
  const actor = await authenticateSerametRequest(request, env);
  const body = await readJson<MutationRequest>(request);
  assertKnownFields(body, ["action", "payload", "idempotencyKey", "expectedRevision"]);
  if (!body.action) throw new SerametHttpError(400, "Missing transaction action");
  if (repo.authoritative && body.action === "replaceState") {
    throw new SerametHttpError(
      405,
      "Authoritative records and durable kitchen obligations cannot be replaced by a browser snapshot",
    );
  }
  if (!body.idempotencyKey)
    throw new SerametHttpError(400, "Production mutations require an idempotencyKey");
  if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0) {
    throw new SerametHttpError(400, "Production mutations require a non-negative expectedRevision");
  }
  if (["requestRefund", "approveRefund", "rejectRefund", "payOutRefund"].includes(body.action)) {
    await consumeRateLimit(env, `${actor.tenantId}:${actor.id}`, sensitiveRateLimits.refund);
  }
  const current = await repo.loadState(actor.tenantId);
  const validatePosBranch = (state: TransactionState) => {
    if (!posDraftActions.has(body.action!)) return;
    const payload = body.payload as
      | { draft?: { branchId?: string; branch?: string; tenantId?: string }; orderId?: string }
      | undefined;
    authorizeSerametMutation(actor, body.action!);
    explicitPosBranch({
      actor,
      selectedBranchId: request.headers.get("x-seramet-branch-id"),
      requestedScope: request.headers.get("x-seramet-branch-scope"),
      draft: payload?.draft,
      existing: payload?.orderId
        ? state.orders.find((order) => order.id === payload.orderId)
        : undefined,
      existingOrderId: payload?.orderId,
    });
  };
  validatePosBranch(current);
  const branches = branchesForAction(current, body.action, body.payload);
  if (
    ["setProductionStationStatus", "recallProductionStation"].includes(body.action) &&
    actor.kitchenStationIds !== undefined
  ) {
    const payload = body.payload as { station?: string; orderId?: string };
    const order = current.orders.find((order) => order.id === payload.orderId);
    const candidates = await env
      .SERAMET_DB!.prepare(
        "SELECT id FROM stations WHERE tenant_id=? AND branch_id=? AND active=1 AND (id=? OR code=?)",
      )
      .bind(actor.tenantId, actor.branchId, payload.station ?? "", payload.station ?? "")
      .all<{ id: string }>();
    if (
      !order ||
      order.branchId !== actor.branchId ||
      !candidates.results?.length ||
      candidates.results.some((station) => !actor.kitchenStationIds!.includes(station.id))
    ) {
      throw new SerametHttpError(
        403,
        "This preparation station is not assigned to your active branch access",
      );
    }
  }
  branches.forEach((branchId) =>
    authorizeSerametMutation(actor, body.action!, actor.tenantId, branchId),
  );
  if (branches.length === 0) authorizeSerametMutation(actor, body.action);

  const requestHash = await hashJson({ action: body.action, payload: body.payload });
  const correlationId = request.headers.get("x-correlation-id") ?? crypto.randomUUID();
  let result: TransactionMutationResult;
  try {
    result = await repo.commitMutation({
      actor,
      action: body.action,
      payload: body.payload,
      idempotencyKey: body.idempotencyKey,
      requestHash,
      correlationId,
      expectedRevision: body.expectedRevision!,
      validateTransition: (before, after) => {
        validatePosBranch(before);
        assertMutationScope(before, after, actor);
      },
      ...(!closingMutationActions.has(body.action) && repo.authoritative && env.SERAMET_WORK_QUEUE
        ? {
            prepareFollowup: (before: TransactionState, after: TransactionState) => ({
              domain: createIntegrationRuntime(env).planTransactionDomainEvents(before, after),
              managementBranchIds: branches.length ? branches : [actor.branchId],
            }),
          }
        : {}),
      ...(actor.deviceId ? { deviceId: actor.deviceId } : {}),
    });
  } catch (error) {
    if (error instanceof DailyClosingError)
      throw new ServerOperationError(error.code, error.status, error.message);
    if (
      (error instanceof ServerOperationError || error instanceof TransactionConflictError) &&
      error.code === "CONFLICT"
    ) {
      const [latest, currentRevision] = await Promise.all([
        repo.loadState(actor.tenantId),
        repo.revision(actor.tenantId),
      ]);
      return json(
        {
          ok: false,
          code: error.code,
          message: "This order changed on another terminal. Refresh to continue.",
          correlationId,
          current: { revision: currentRevision, state: filterStateForActor(latest, actor) },
        },
        409,
      );
    }
    throw error;
  }
  // Branch authorization runs on the repository's stable before/after state before persistence.
  // A replay writes nothing and must not revalidate unrelated later changes.
  // Closing already commits its report/email jobs with the financial state. A later
  // optional management refresh must not turn a successful close into a failed acknowledgement.
  const closingCommand = closingMutationActions.has(body.action);
  let followupPending = false;
  if (!result.duplicate && !closingCommand) {
    if (repo.authoritative && env.SERAMET_WORK_QUEUE) {
      // Job rows are already committed. A rejected queue wake-up is recoverable by Cron.
      const queue = env.SERAMET_WORK_QUEUE;
      const sends = await Promise.allSettled(
        (result.followupJobIds ?? []).map((jobId) =>
          Promise.resolve().then(() =>
            queue.send(
              { kind: "worker-job", tenantId: actor.tenantId, jobId, correlationId },
              { contentType: "json" },
            ),
          ),
        ),
      );
      followupPending = sends.some((send) => send.status === "rejected");
    } else {
      // Development/test repository without a durable queue: preserve existing behavior,
      // but do not tell the caller that an already committed mutation failed.
      try {
        await createIntegrationRuntime(env).captureTransactionDomainEvents(current, result.state);
      } catch {
        followupPending = true;
      }
    }
  }
  if (followupPending)
    structuredServerLog({
      environment: env.SERAMET_ENVIRONMENT ?? "production",
      operation: "transactions:followup-pending",
      result: "failed",
      correlationId,
      tenantId: actor.tenantId,
      branchId: actor.branchId,
    });
  return json(
    {
      ok: true,
      state: filterStateForActor(result.state, actor),
      revision: result.revision,
      duplicate: result.duplicate,
      orderId: result.orderId,
      followupPending,
      correlationId,
    },
    200,
    result.duplicate ? { "x-seramet-idempotent-replay": "true" } : undefined,
  );
}

async function createMpesaStk(request: Request, env: SerametEnv, repo: TransactionRepository) {
  return createConfiguredProviderPayment(request, env, repo, "MPESA_PROMPT", "PAYMENT_PROMPT");
}

async function createMpesaQr(request: Request, env: SerametEnv, repo: TransactionRepository) {
  return createConfiguredProviderPayment(request, env, repo, "MPESA_QR", "QR_PAYMENT");
}

async function createConfiguredProviderPayment(
  request: Request,
  env: SerametEnv,
  repo: TransactionRepository,
  paymentMethodIdOrCode: string,
  capability: Extract<ProviderCapability, "PAYMENT_PROMPT" | "QR_PAYMENT">,
) {
  const actor = await authenticateSerametRequest(request, env);
  await consumeRateLimit(
    env,
    `${actor.tenantId}:${actor.id}`,
    sensitiveRateLimits.paymentInitiation,
  );
  const body = await readJson<{
    invoiceId?: string;
    amount?: number;
    customerPhone?: string;
    idempotencyKey?: string;
  }>(request);
  if (!body.invoiceId || !body.amount || !body.idempotencyKey) {
    throw new SerametHttpError(400, "invoiceId, amount and idempotencyKey are required");
  }
  if (capability === "PAYMENT_PROMPT" && !body.customerPhone) {
    throw new SerametHttpError(400, "customerPhone is required for a payment prompt");
  }
  const current = await repo.loadState(actor.tenantId);
  const bill = current.bills.find((item) => item.id === body.invoiceId);
  if (!bill) throw new SerametHttpError(404, "Invoice not found");
  authorizeSerametMutation(
    actor,
    "createPaymentIntent",
    bill.tenantId ?? actor.tenantId,
    bill.branchId ?? actor.branchId,
  );
  const requestHash = await hashJson({
    body,
    paymentMethodIdOrCode,
    capability,
    branchId: actor.branchId,
  });
  const cached = await repo.getIdempotency(actor.tenantId, body.idempotencyKey);
  if (cached) {
    if (cached.actorId !== actor.id || cached.requestHash !== requestHash)
      throw new SerametHttpError(
        409,
        "Payment request already exists. Refresh this invoice before retrying.",
      );
    const prior = JSON.parse(cached.responseJson);
    return json({ ...prior, state: filterStateForActor(current, actor) }, prior.ok ? 200 : 424, {
      "x-seramet-idempotent-replay": "true",
    });
  }

  const tenant = getConfigurationRepository().getTenant(actor.tenantId);
  const result = await createIntegrationRuntime(env, { transactions: repo }).initiatePayment({
    tenantId: actor.tenantId,
    branchId: bill.branchId ?? actor.branchId,
    invoiceId: bill.id,
    paymentMethodId: paymentMethodIdOrCode,
    amountMinor: parseMajorAmount(body.amount, tenant.defaultCurrency),
    currency: tenant.defaultCurrency,
    actor: actor.name,
    idempotencyKey: body.idempotencyKey,
    operation: capability,
    ...(body.customerPhone ? { customerPhone: body.customerPhone } : {}),
  });
  const next = await repo.loadState(actor.tenantId);
  const response = {
    ok: !result.provider || result.provider.ok,
    ...(result.provider && !result.provider.ok
      ? { message: "Payment request was not confirmed. Check Payment Control before retrying." }
      : {}),
    provider: result.provider,
    intent: result.intent,
    state: filterStateForActor(next, actor),
  };
  await saveIdempotency(
    repo,
    body.idempotencyKey,
    actor,
    `provider-${capability.toLowerCase()}`,
    requestHash,
    response,
  );
  return json(response, response.ok ? 200 : 424);
}

async function receiveConfiguredWebhook(
  request: Request,
  env: SerametEnv,
  repo: TransactionRepository,
  connectionIdOrProviderCode: string,
) {
  const tenantId = await webhookTenantId(request, env);
  const configuration = getConfigurationRepository();
  const providerDefinition = configuration
    .listProviders()
    .find((provider) => provider.code === connectionIdOrProviderCode);
  const connection = configuration
    .listConnections(tenantId)
    .find(
      (candidate) =>
        candidate.id === connectionIdOrProviderCode ||
        candidate.providerId === providerDefinition?.id,
    );
  if (!connection) throw new SerametHttpError(409, "Provider connection incomplete");
  const definition = configuration
    .listProviders()
    .find((provider) => provider.id === connection.providerId);
  if (!definition) throw new SerametHttpError(409, "Provider definition was not found");
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > 1_048_576) throw new SerametHttpError(413, "Webhook body is too large");
  const rawBody = new Uint8Array(await request.arrayBuffer());
  const result = await createIntegrationRuntime(env, { transactions: repo }).handleWebhook({
    tenantId,
    providerCode: definition.code,
    connectionId: connection.id,
    rawBody,
    headers: Object.fromEntries(request.headers.entries()),
  });
  return json({ ok: true, ...result });
}

async function receiveExternalPaymentWebhook(
  request: Request,
  secret: string | undefined,
  providerCode: string,
  repo: TransactionRepository,
  env: SerametEnv,
) {
  assertSharedSecret(request, secret, "Configured provider");
  const tenantId = await webhookTenantId(request, env);
  const configuration = getConfigurationRepository();
  const definition = configuration
    .listProviders()
    .find((provider) => provider.code === providerCode);
  const connection = definition
    ? configuration
        .listConnections(tenantId)
        .find(
          (candidate) =>
            candidate.providerId === definition.id &&
            (candidate.status === "ACTIVE" || candidate.status === "SANDBOX"),
        )
    : undefined;
  if (!definition || !connection) {
    throw new SerametHttpError(409, "Provider connection incomplete");
  }
  const provider = connection.displayName;
  const payload = await readJson<{
    reference?: string;
    amount?: number;
    branch?: string;
    account?: string;
    status?: string;
    description?: string;
    metadata?: Record<string, string>;
  }>(request);
  if (!payload.reference || !payload.amount)
    throw new SerametHttpError(400, "reference and amount are required");
  await repo.appendProviderEvent({
    id: `${connection.id}-${payload.reference}`,
    tenantId,
    provider,
    eventType: "TRANSACTION",
    externalReference: payload.reference,
    payloadJson: JSON.stringify(payload),
    receivedAt: new Date().toISOString(),
    processed: payload.status === "success" || payload.status === "settled",
  });
  const current = await repo.loadState(tenantId);
  const branch = payload.branch ? configuration.resolveBranch(tenantId, payload.branch) : undefined;
  const next = TransactionEngine.importExternalTransaction(current, {
    tenantId,
    ...(branch ? { branchId: branch.id, branch: branch.name } : {}),
    provider,
    sourceAccount: payload.account ?? provider,
    destination: String(connection.configuration["destinationAccount"] ?? "Operating account"),
    amount: payload.amount,
    direction: "INBOUND",
    currency: configuration.getTenant(tenantId).defaultCurrency,
    reference: payload.reference,
    timestamp: new Date().toISOString(),
    description: payload.description ?? `${provider} transaction`,
    providerMetadata: payload.metadata ?? {},
  });
  await repo.saveState(
    next,
    systemActorForTenant(tenantId),
    `Imported ${provider} webhook transaction`,
  );
  return json({ ok: true, state: next });
}

function normalizedWebhookResult(value: unknown) {
  if (!value || typeof value !== "object") {
    throw new SerametHttpError(400, "Provider returned an invalid webhook result");
  }
  const record = value as Record<string, unknown>;
  const reference = typeof record["reference"] === "string" ? record["reference"] : "";
  const eventType = typeof record["eventType"] === "string" ? record["eventType"] : "PAYMENT";
  const status = typeof record["status"] === "string" ? record["status"] : "PENDING";
  if (!reference) throw new SerametHttpError(400, "Provider webhook reference is missing");
  const intentReference =
    typeof record["intentReference"] === "string" ? record["intentReference"] : undefined;
  return {
    reference,
    eventType,
    status,
    ...(intentReference ? { intentReference } : {}),
  };
}

function branchesForAction(state: TransactionState, action: string, payload: unknown) {
  const input = payload as Record<string, unknown> | undefined;
  const branches = new Set<string>();
  if (!input) return [];
  const draft = input["draft"] as { branchId?: string; branch?: string } | undefined;
  const nestedInput = input["input"] as
    | {
        branchId?: string;
        branch?: string;
        invoiceId?: string;
        orderId?: string;
        receiptId?: string;
      }
    | undefined;
  addBranch(branches, branchReference(draft));
  addBranch(branches, branchReference(nestedInput));
  if (nestedInput?.receiptId)
    addBranch(
      branches,
      branchReference(state.receipts.find((receipt) => receipt.id === nestedInput.receiptId)),
    );
  const invoiceId = String(input["invoiceId"] ?? "");
  const orderId = String(input["orderId"] ?? "");
  const billId = String(input["billId"] ?? "");
  const refundId = String(input["refundId"] ?? "");
  const drawerId = String(input["drawerId"] ?? "");
  const externalTransactionId = String(input["externalTransactionId"] ?? "");
  const paymentId = String(input["paymentId"] ?? "");
  const purchaseOrderId = String(input["purchaseOrderId"] ?? "");
  const wastageId = String(input["wastageId"] ?? "");
  const breakageId = String(input["breakageId"] ?? "");
  const employeeId = String(input["employeeId"] ?? "");
  const obligationId = String(input["obligationId"] ?? "");
  if (obligationId) {
    addBranch(
      branches,
      branchReference(state.kitchenPrintObligations?.find((item) => item.id === obligationId)),
    );
  }
  addBranch(branches, branchReference({ branchId: input["branchId"], branch: input["branch"] }));
  if (invoiceId)
    addBranch(branches, branchReference(state.bills.find((item) => item.id === invoiceId)));
  if (billId) addBranch(branches, branchReference(state.bills.find((item) => item.id === billId)));
  if (orderId)
    addBranch(branches, branchReference(state.orders.find((item) => item.id === orderId)));
  if (refundId) {
    const refund = state.refunds.find((item) => item.id === refundId);
    addBranch(branches, branchReference(refund));
    addBranch(
      branches,
      branchReference(state.receipts.find((item) => item.id === refund?.receiptId)),
    );
  }
  if (drawerId)
    addBranch(branches, branchReference(state.cashDrawers.find((item) => item.id === drawerId)));
  if (externalTransactionId)
    addBranch(
      branches,
      branchReference(state.externalTransactions.find((item) => item.id === externalTransactionId)),
    );
  if (paymentId)
    addBranch(branches, branchReference(state.payments.find((item) => item.id === paymentId)));
  if (purchaseOrderId)
    addBranch(
      branches,
      branchReference(state.purchaseOrders.find((item) => item.id === purchaseOrderId)),
    );
  if (wastageId)
    addBranch(
      branches,
      branchReference(state.wastageRecords.find((item) => item.id === wastageId)),
    );
  if (breakageId)
    addBranch(
      branches,
      branchReference(state.breakageRecords.find((item) => item.id === breakageId)),
    );
  if (employeeId)
    addBranch(branches, branchReference(state.employees.find((item) => item.id === employeeId)));
  if (nestedInput?.invoiceId)
    addBranch(
      branches,
      branchReference(state.bills.find((item) => item.id === nestedInput.invoiceId)),
    );
  if (nestedInput?.orderId)
    addBranch(
      branches,
      branchReference(state.orders.find((item) => item.id === nestedInput.orderId)),
    );
  (input["billIds"] as string[] | undefined)?.forEach((id) =>
    addBranch(branches, branchReference(state.bills.find((item) => item.id === id))),
  );
  if (action === "replaceState") return [];
  const tenantId = state.tenantId;
  if (!tenantId) throw new SerametHttpError(409, "Transaction state has no tenant scope");
  return [...branches].map(
    (branchReference) => getConfigurationRepository().resolveBranch(tenantId, branchReference).id,
  );
}

function addBranch(branches: Set<string>, branch?: string) {
  if (branch) branches.add(branch);
}

// Compare actual branch-scoped records, not the whole tenant snapshot or global counters.
function assertMutationScope(
  current: TransactionState,
  next: TransactionState,
  actor: ServerActor,
) {
  if (current.tenantId !== actor.tenantId || next.tenantId !== actor.tenantId)
    throw new SerametHttpError(403, "Cross-tenant mutation denied");
  const allowed = new Set(
    actor.branchScope.type === "ALL" &&
      actor.permissions.includes(permissions.tenantScopeAllBranches)
      ? actor.assignedBranchIds
      : [actor.branchId],
  );
  const names = new Set(
    actor.assignedBranches.filter((branch) => allowed.has(branch.id)).map((branch) => branch.name),
  );
  const outside = (state: TransactionState) => {
    const collections = [
      ...Object.entries(state),
      ...Object.entries(state.paymentOperations ?? {}).map(([key, value]) => [
        `payments:${key}`,
        value,
      ]),
    ];
    return collections
      .flatMap(([key, rows]) =>
        Array.isArray(rows)
          ? rows
              .filter((row) => {
                if (!row || typeof row !== "object") return false;
                const scoped = row as { tenantId?: unknown; branchId?: unknown; branch?: unknown };
                if (scoped.tenantId && scoped.tenantId !== actor.tenantId) return true;
                if (typeof scoped.branchId === "string" && scoped.branchId)
                  return !allowed.has(scoped.branchId);
                return (
                  typeof scoped.branch === "string" &&
                  Boolean(scoped.branch) &&
                  !allowed.has(scoped.branch) &&
                  !names.has(scoped.branch)
                );
              })
              .map((row) => JSON.stringify([key, row]))
          : [],
      )
      .sort();
  };
  if (JSON.stringify(outside(current)) !== JSON.stringify(outside(next)))
    throw new SerametHttpError(
      403,
      "This command would change records outside the authorized branch scope",
    );
}

function assertBranchSafeSnapshotReplace(
  current: TransactionState,
  next: TransactionState,
  actor: ServerActor,
) {
  if (next.tenantId !== actor.tenantId || current.tenantId !== actor.tenantId) {
    throw new SerametHttpError(403, "Cross-tenant snapshot access denied");
  }
  if (
    actor.branchScope.type === "ALL" &&
    actor.permissions.includes(permissions.tenantScopeAllBranches)
  )
    return;
  const touchedOutsideBranch = (
    rows: { tenantId?: string; branchId?: string; branch?: string }[],
  ) =>
    rows.some(
      (row) =>
        row.tenantId !== undefined &&
        (row.tenantId !== actor.tenantId ||
          (row.branchId !== undefined && row.branchId !== actor.branchId)),
    );
  const directRows = [
    ...next.orders,
    ...next.bills,
    ...next.paymentIntents,
    ...next.payments,
    ...next.receipts,
    ...next.externalTransactions,
    ...next.journalEntries,
    ...next.cashDrawers,
    ...next.refunds,
    ...next.marketplaceReceivables,
    ...next.marketplaceCharges,
    ...next.productionAmendments,
    ...(next.kitchenPrintObligations ?? []),
    ...next.auditEvents,
    ...next.inventory,
    ...next.stockMovements,
    ...next.purchaseOrders,
    ...next.wastageRecords,
    ...next.breakageRecords,
    ...next.employees,
    ...next.attendanceRecords,
    ...paymentOperationRows(next.paymentOperations),
  ];
  if (directRows.length > 0 && touchedOutsideBranch(directRows)) {
    const before = JSON.stringify(branchRestrictedSnapshot(current, actor, false));
    const after = JSON.stringify(branchRestrictedSnapshot(next, actor, false));
    if (before !== after)
      throw new SerametHttpError(403, `Actor cannot change records outside ${actor.branch}`);
  }
}

/**
 * State reads blank employee pay for anyone without payroll or finance rights. A snapshot
 * they send back must not write that blank over the real pay.
 */
export function keepPayUnlessPayroll(
  current: TransactionState,
  next: TransactionState,
  actor: ServerActor,
): Pick<TransactionState, "employees"> {
  if (
    actor.permissions.includes(permissions.payrollManage) ||
    actor.permissions.includes(permissions.financeView)
  )
    return { employees: next.employees };
  const pay = new Map(current.employees.map((employee) => [employee.id, employee.netMonthlyPay]));
  return {
    employees: next.employees.map((employee) => ({
      ...employee,
      netMonthlyPay: pay.get(employee.id) ?? 0,
    })),
  };
}

function mergeSnapshotForActor(
  current: TransactionState,
  sent: TransactionState,
  actor: ServerActor,
): TransactionState {
  if (sent.tenantId !== actor.tenantId || current.tenantId !== actor.tenantId) {
    throw new SerametHttpError(403, "Cross-tenant snapshot access denied");
  }
  const next = { ...sent, ...keepPayUnlessPayroll(current, sent, actor) };
  if (
    actor.branchScope.type === "ALL" &&
    actor.permissions.includes(permissions.tenantScopeAllBranches)
  )
    return next;
  const merge = <T extends { branchId?: string }>(currentRows: T[], nextRows: T[]) => [
    ...nextRows.filter((row) => row.branchId === actor.branchId || row.branchId === undefined),
    ...currentRows.filter((row) => row.branchId !== actor.branchId && row.branchId !== undefined),
  ];
  return {
    ...next,
    orders: merge(current.orders, next.orders),
    bills: merge(current.bills, next.bills),
    paymentIntents: merge(current.paymentIntents, next.paymentIntents),
    payments: merge(current.payments, next.payments),
    receipts: merge(current.receipts, next.receipts),
    externalTransactions: merge(current.externalTransactions, next.externalTransactions),
    reconciliationMatches: current.reconciliationMatches,
    journalEntries: merge(current.journalEntries, next.journalEntries),
    cashDrawers: merge(current.cashDrawers, next.cashDrawers),
    refunds: merge(current.refunds, next.refunds),
    marketplaceReceivables: merge(current.marketplaceReceivables, next.marketplaceReceivables),
    marketplaceCharges: merge(current.marketplaceCharges, next.marketplaceCharges),
    productionAmendments: merge(current.productionAmendments, next.productionAmendments),
    kitchenPrintObligations: merge(
      current.kitchenPrintObligations ?? [],
      next.kitchenPrintObligations ?? [],
    ),
    auditEvents: merge(current.auditEvents, next.auditEvents),
    inventory: merge(current.inventory, next.inventory),
    recipes: next.recipes,
    stockMovements: merge(current.stockMovements, next.stockMovements),
    purchaseOrders: merge(current.purchaseOrders, next.purchaseOrders),
    wastageRecords: merge(current.wastageRecords, next.wastageRecords),
    breakageRecords: merge(current.breakageRecords, next.breakageRecords),
    employees: merge(current.employees, next.employees),
    attendanceRecords: merge(current.attendanceRecords, next.attendanceRecords),
    paymentOperations: mergePaymentOperations(
      current.paymentOperations,
      next.paymentOperations,
      actor,
    ),
  };
}

function branchRestrictedSnapshot(
  state: TransactionState,
  actor: ServerActor,
  includeBranch: boolean,
): TransactionState {
  const keep = <T extends { tenantId?: string; branchId?: string }>(rows: T[]) =>
    rows.filter((row) =>
      includeBranch
        ? row.tenantId === actor.tenantId &&
          (row.branchId === actor.branchId || row.branchId === undefined)
        : row.tenantId !== actor.tenantId ||
          (row.branchId !== actor.branchId && row.branchId !== undefined),
    );
  return {
    ...state,
    orders: keep(state.orders),
    bills: keep(state.bills),
    paymentIntents: keep(state.paymentIntents),
    payments: keep(state.payments),
    receipts: keep(state.receipts),
    externalTransactions: keep(state.externalTransactions),
    reconciliationMatches: state.reconciliationMatches,
    journalEntries: keep(state.journalEntries),
    cashDrawers: keep(state.cashDrawers),
    refunds: keep(state.refunds),
    marketplaceReceivables: keep(state.marketplaceReceivables),
    marketplaceCharges: keep(state.marketplaceCharges),
    productionAmendments: keep(state.productionAmendments),
    kitchenPrintObligations: keep(state.kitchenPrintObligations ?? []),
    auditEvents: keep(state.auditEvents),
    inventory: keep(state.inventory),
    recipes: state.recipes,
    stockMovements: keep(state.stockMovements),
    purchaseOrders: keep(state.purchaseOrders),
    wastageRecords: keep(state.wastageRecords),
    breakageRecords: keep(state.breakageRecords),
    employees: keep(state.employees),
    attendanceRecords: keep(state.attendanceRecords),
    paymentOperations: filterPaymentOperations(state.paymentOperations, actor, includeBranch),
  };
}

function paymentOperationRows(operations?: PaymentOperationsState) {
  if (!operations) return [];
  return Object.values(operations).flatMap((value) =>
    Array.isArray(value) ? (value as Array<{ tenantId?: string; branchId?: string }>) : [],
  );
}

function filterPaymentOperations(
  operations: PaymentOperationsState | undefined,
  actor: ServerActor,
  includeBranch: boolean,
) {
  if (!operations) return emptyPaymentOperationsState();
  const keep = <T extends { tenantId: string; branchId?: string }>(rows: T[]) =>
    rows.filter((row) =>
      includeBranch
        ? row.tenantId === actor.tenantId &&
          (row.branchId === actor.branchId || row.branchId === undefined)
        : row.tenantId !== actor.tenantId ||
          (row.branchId !== actor.branchId && row.branchId !== undefined),
    );
  const settlementBatches = keep(operations.settlementBatches);
  const settlementIds = new Set(settlementBatches.map((batch) => batch.id));
  return {
    ...operations,
    accounts: keep(operations.accounts),
    intents: keep(operations.intents),
    transactions: keep(operations.transactions),
    allocations: keep(operations.allocations),
    collections: keep(operations.collections),
    drawerSessions: keep(operations.drawerSessions),
    cashMovements: keep(operations.cashMovements),
    bankTransactions: keep(operations.bankTransactions),
    settlementBatches,
    settlementLines: operations.settlementLines.filter(
      (line) => line.tenantId === actor.tenantId && settlementIds.has(line.settlementBatchId),
    ),
    reconciliationSessions: keep(operations.reconciliationSessions),
    matches: keep(operations.matches),
    exceptions: keep(operations.exceptions),
    refunds: keep(operations.refunds),
    disputes: keep(operations.disputes),
    journals: keep(operations.journals),
    dayCloses: keep(operations.dayCloses),
    closingPolicies: keep(operations.closingPolicies ?? []),
    storedValueAccounts: operations.storedValueAccounts.filter(
      (account) => account.tenantId === actor.tenantId,
    ),
    customerAccounts: operations.customerAccounts.filter(
      (account) => account.tenantId === actor.tenantId,
    ),
    customerAccountEntries: keep(operations.customerAccountEntries),
    auditEvents: keep(operations.auditEvents),
    fraudFlags: keep(operations.fraudFlags),
  };
}

function mergePaymentOperations(
  current: PaymentOperationsState | undefined,
  next: PaymentOperationsState | undefined,
  actor: ServerActor,
) {
  if (!current) return next ?? emptyPaymentOperationsState();
  if (!next) return current;
  const merge = <T extends { branchId?: string }>(currentRows: T[], nextRows: T[]) => [
    ...nextRows.filter((row) => row.branchId === actor.branchId || row.branchId === undefined),
    ...currentRows.filter((row) => row.branchId !== actor.branchId && row.branchId !== undefined),
  ];
  const settlementBatches = merge(current.settlementBatches, next.settlementBatches);
  const currentProtectedSettlementIds = new Set(
    current.settlementBatches
      .filter((batch) => batch.branchId && batch.branchId !== actor.branchId)
      .map((batch) => batch.id),
  );
  return {
    ...next,
    accounts: merge(current.accounts, next.accounts),
    intents: merge(current.intents, next.intents),
    transactions: merge(current.transactions, next.transactions),
    allocations: merge(current.allocations, next.allocations),
    collections: merge(current.collections, next.collections),
    drawerSessions: merge(current.drawerSessions, next.drawerSessions),
    cashMovements: merge(current.cashMovements, next.cashMovements),
    bankTransactions: merge(current.bankTransactions, next.bankTransactions),
    settlementBatches,
    settlementLines: [
      ...next.settlementLines.filter(
        (line) => !currentProtectedSettlementIds.has(line.settlementBatchId),
      ),
      ...current.settlementLines.filter((line) =>
        currentProtectedSettlementIds.has(line.settlementBatchId),
      ),
    ],
    reconciliationSessions: merge(current.reconciliationSessions, next.reconciliationSessions),
    matches: merge(current.matches, next.matches),
    exceptions: merge(current.exceptions, next.exceptions),
    refunds: merge(current.refunds, next.refunds),
    disputes: merge(current.disputes, next.disputes),
    journals: merge(current.journals, next.journals),
    dayCloses: merge(current.dayCloses, next.dayCloses),
    closingPolicies: merge(current.closingPolicies ?? [], next.closingPolicies ?? []),
    storedValueAccounts: next.storedValueAccounts,
    customerAccounts: next.customerAccounts,
    customerAccountEntries: merge(current.customerAccountEntries, next.customerAccountEntries),
    auditEvents: merge(current.auditEvents, next.auditEvents),
    fraudFlags: merge(current.fraudFlags, next.fraudFlags),
  };
}

export function filterStateForActor(state: TransactionState, actor: ServerActor): TransactionState {
  if (state.tenantId !== actor.tenantId) {
    throw new SerametHttpError(403, "Cross-tenant read denied");
  }
  const scoped =
    actor.branchScope.type === "ALL" &&
    actor.permissions.includes(permissions.tenantScopeAllBranches)
      ? state
      : branchRestrictedSnapshot(state, actor, true);
  if (
    (actor.salesTerminal === false ||
      (!actor.permissions.includes(permissions.ordersView) &&
        actor.permissions.includes(permissions.kitchenView))) &&
    !actor.permissions.includes(permissions.reconciliationView)
  ) {
    const canSeeOrders = actor.permissions.includes(permissions.ordersView);
    const stationCodes = getConfigurationRepository()
      .snapshot()
      .stations.filter(
        (station) =>
          station.tenantId === actor.tenantId &&
          station.branchId === actor.branchId &&
          actor.kitchenStationIds?.includes(station.id),
      )
      .flatMap((station) => [station.id, station.code]);
    const orders = scoped.orders
      .filter(
        (order) =>
          canSeeOrders ||
          (actor.permissions.includes(permissions.kitchenView) &&
            order.lines.some((line) => stationCodes.includes(line.productionStation ?? ""))),
      )
      .map((order) => ({
        id: order.id,
        tenantId: order.tenantId,
        branchId: order.branchId,
        branch: order.branch,
        table: order.table,
        customer: canSeeOrders ? order.customer : "Guest",
        channel: order.channel,
        cashier: order.cashier,
        waiter: order.waiter,
        kitchenNote: order.kitchenNote,
        status: order.status,
        paymentStatus: order.paymentStatus,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        businessDate: order.businessDate,
        lines: order.lines
          .filter((line) => canSeeOrders || stationCodes.includes(line.productionStation ?? ""))
          .map((line) => ({ ...line, unitPrice: canSeeOrders ? line.unitPrice : 0 })),
        subtotal: canSeeOrders ? order.subtotal : 0,
        tax: canSeeOrders ? order.tax : 0,
        total: canSeeOrders ? order.total : 0,
      }));
    return { ...createEmptyTransactionState(actor.tenantId), orders };
  }
  const readable = closingStateForReader(
    scoped,
    actor.permissions.includes(permissions.reconciliationView),
  );
  // Pay is for payroll and finance; others (a supervisor closing the day) see names only.
  if (
    actor.permissions.includes(permissions.payrollManage) ||
    actor.permissions.includes(permissions.financeView)
  )
    return readable;
  return {
    ...readable,
    employees: readable.employees.map((employee) => ({ ...employee, netMonthlyPay: 0 })),
  };
}

async function loadCachedIdempotency(
  repo: TransactionRepository,
  tenantId: string,
  key: string,
  requestHash: string,
) {
  const cached = await repo.getIdempotency(tenantId, key);
  if (!cached) return null;
  if (cached.requestHash !== requestHash)
    throw new SerametHttpError(409, "Idempotency key reused with a different request");
  return json(JSON.parse(cached.responseJson), 200, { "x-seramet-idempotent-replay": "true" });
}

async function saveIdempotency(
  repo: TransactionRepository,
  key: string,
  actor: ServerActor,
  action: string,
  requestHash: string,
  response: unknown,
) {
  await repo.saveIdempotency({
    tenantId: actor.tenantId,
    key,
    actorId: actor.id,
    action,
    requestHash,
    responseJson: JSON.stringify(response),
    createdAt: new Date().toISOString(),
  });
}

async function webhookTenantId(request: Request, env: SerametEnv) {
  let tenantId = request.headers.get("x-seramet-tenant-id")?.trim();
  // Only local development may omit the tenant; elsewhere a webhook must name its restaurant.
  if (!tenantId && isDevelopmentAuthRequest(request, env)) {
    tenantId =
      (env.SERAMET_DB ? await firstActiveTenantId(env.SERAMET_DB) : undefined) ??
      LOCAL_PILOT_TENANT_ID;
  }
  if (!tenantId) throw new SerametHttpError(400, "x-seramet-tenant-id is required");
  const configuration = env.SERAMET_DB
    ? await hydrateTenantConfiguration(env.SERAMET_DB, env, tenantId)
    : getConfigurationRepository();
  configuration.getTenant(tenantId);
  return tenantId;
}

function systemActorForTenant(tenantId: string): ServerActor {
  const repository = getConfigurationRepository();
  const assignedBranches = repository
    .listBranches(tenantId)
    .map((branch) => ({ id: branch.id, name: branch.name }));
  const branchIds = assignedBranches.map((branch) => branch.id);
  const branchId = branchIds[0];
  if (!branchId) throw new SerametHttpError(409, "No active branch is configured");
  return {
    id: "provider-webhook",
    name: "Provider Webhook",
    tenantId,
    roleIds: ["system-provider-webhook"],
    permissions: [...allPermissionCodes, permissions.tenantScopeAllBranches],
    assignedBranchIds: branchIds,
    assignedBranches,
    branchScope: { type: "ALL" },
    branchId,
    role: "System integration",
    branch: repository.getBranch(tenantId, branchId).name,
  };
}

async function readJson<T>(request: Request): Promise<T> {
  try {
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > 1_048_576) throw new SerametHttpError(413, "Request body is too large");
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > 1_048_576) {
      throw new SerametHttpError(413, "Request body is too large");
    }
    return JSON.parse(text) as T;
  } catch (error) {
    if (error instanceof SerametHttpError) throw error;
    throw new SerametHttpError(400, "Request body must be valid JSON");
  }
}

function assertKnownFields(body: unknown, allowed: string[]) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new SerametHttpError(400, "Request body must be an object");
  }
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new SerametHttpError(400, `Unknown fields: ${unknown.join(", ")}`);
}

async function hashJson(value: unknown) {
  const text = JSON.stringify(value);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function consumeRateLimit(
  env: SerametEnv,
  scope: string,
  policy: (typeof sensitiveRateLimits)[keyof typeof sensitiveRateLimits],
) {
  if (!env.SERAMET_DB) return;
  await new DatabaseRateLimiter(env.SERAMET_DB).consume(scope, policy);
}

function assertSharedSecret(request: Request, secret: string | undefined, provider: string) {
  if (!secret) return;
  if (request.headers.get("x-seramet-webhook-secret") !== secret) {
    throw new SerametHttpError(401, `Invalid ${provider} webhook secret`);
  }
}

function providerMode() {
  return getProviderRegistry()
    .list()
    .map((adapter) => ({
      id: adapter.definition.id,
      name: adapter.definition.displayName,
      capabilities: adapter.definition.capabilities,
    }));
}

function json(body: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

async function assertCurrentSchema(database: NonNullable<SerametEnv["SERAMET_DB"]>) {
  const row = await database
    .prepare("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations")
    .first<{ version: number }>();
  if (Number(row?.version ?? 0) !== CURRENT_SCHEMA_VERSION) {
    throw new ServerOperationError(
      "DATABASE_UNAVAILABLE",
      503,
      `Database schema ${Number(row?.version ?? 0)} does not match required schema ${CURRENT_SCHEMA_VERSION}`,
    );
  }
}
