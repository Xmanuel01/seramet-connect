import {
  darajaHistoryDate,
  parseHistoryPage,
  validateHistoryWindow,
} from "@/integrations/payments/daraja/history";
import {
  createPaymentAdapterRuntime,
  type PaymentAdapterRuntime,
} from "@/integrations/payments/adapter-runtime";
import { normalizeIntegrationError } from "@/integrations/runtime/integration-errors";
import type {
  NormalizedPaymentProviderStatus,
  ParsedProviderEvent,
  ProviderAdapter,
  ProviderExecutionContext,
  ProviderOperationResult,
  ProviderWebhookRequest,
} from "@/integrations/types";
import type { PaymentIntent } from "@/lib/transaction-engine";
import type { SerametEnv } from "@/lib/seramet-auth";
import { majorFromMinor, parseMajorAmount } from "@/payments/money";
import type { PaymentIntentRecord } from "@/payments/types";
import type { IntegrationConnection, ProviderDefinition } from "@/platform/types";

const baseUrls = {
  SANDBOX: "https://sandbox.safaricom.co.ke",
  PRODUCTION: "https://api.safaricom.co.ke",
} as const;

export const darajaDefinition: ProviderDefinition = {
  id: "provider-daraja",
  code: "DARAJA",
  displayName: "M-Pesa Daraja",
  category: "PAYMENT",
  version: "Daraja 3.0",
  supportedCountries: ["KE"],
  capabilities: [
    "CREATE_PAYMENT_INTENT",
    "PAYMENT_PROMPT",
    "STK_PUSH",
    "QR_PAYMENT",
    "WEBHOOK_CONFIRMATION",
    "QUERY_TRANSACTION",
  ],
  configurationSchema: {
    // PAYBILL collects to a Paybill number; TILL (Buy Goods) to a till under a store number.
    accountType: { type: "string" },
    // Paybill number, or the store (head office) number that owns the till.
    shortcode: { type: "string" },
    tillNumber: { type: "string" },
    // Shortcode registered for payment notifications, when it differs from `shortcode`.
    c2bShortcode: { type: "string" },
    callbackUrl: { type: "string" },
    transactionType: { type: "string" },
    qrCpi: { type: "string" },
    qrMerchantName: { type: "string" },
    pullOrganizationName: { type: "string" },
    pullQueryTransport: { type: "string" },
  },
  secretFields: [
    "consumerKey",
    "consumerSecret",
    "passkey",
    "webhookSecret",
    "initiatorName",
    "securityCredential",
  ],
  enabled: true,
};

export function createDarajaAdapter(
  env: SerametEnv,
  runtime: PaymentAdapterRuntime = createPaymentAdapterRuntime(),
): ProviderAdapter {
  return {
    definition: darajaDefinition,
    healthCheck: async (connection, context) => {
      const platform = sandboxFallback(connection, env);
      const configured = Boolean(
        connection.secretReference &&
        (context?.credentials["consumerKey"] || platform.consumerKey) &&
        (context?.credentials["consumerSecret"] || platform.consumerSecret) &&
        (context?.credentials["passkey"] || platform.passkey) &&
        (connection.configuration["shortcode"] || platform.shortcode) &&
        (accountType(connection) === "PAYBILL" || connection.configuration["tillNumber"]),
      );
      return {
        status: configured ? "HEALTHY" : "CONFIG_REQUIRED",
        checkedAt: new Date().toISOString(),
        message: configured
          ? "Daraja credentials are referenced server-side"
          : "Daraja consumer credentials, passkey and shortcode are required",
      };
    },
    verifyWebhook: (request) => verifyGatewayBoundary(request, env),
    parseWebhook: async (request) => parseDarajaWebhook(request),
    createPaymentPrompt: async (input, connection, context) => {
      if (!context) return failure("VALIDATION", "Server payment execution context is required");
      try {
        const request = input as {
          intent: PaymentIntent | PaymentIntentRecord;
          customerPhone: string;
        };
        const details = intentDetails(request.intent);
        const phone = normalizePhone(request.customerPhone);
        if (!/^254[17]\d{8}$/.test(phone))
          return failure("VALIDATION", "Enter a Kenyan mobile number");
        if (
          request.intent.currency !== "KES" ||
          !Number.isSafeInteger(details.amountMajor) ||
          details.amountMajor <= 0
        )
          return failure(
            "VALIDATION",
            "M-Pesa prompts require a positive whole shilling amount in KES",
          );
        const token = await darajaToken(context, runtime);
        const config = darajaConfig(connection, context, env);
        const timestamp = darajaTimestamp();
        const response = await runtime.http.request<{
          MerchantRequestID?: string;
          CheckoutRequestID?: string;
          ResponseCode?: string;
          ResponseDescription?: string;
          CustomerMessage?: string;
          errorMessage?: string;
        }>({
          ...requestBase(context, "stk-push"),
          baseUrls,
          path: "/mpesa/stkpush/v1/processrequest",
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: {
            BusinessShortCode: config.shortcode,
            Password: base64(`${config.shortcode}${config.passkey}${timestamp}`),
            Timestamp: timestamp,
            TransactionType: config.transactionType,
            Amount: details.amountMajor,
            PartyA: phone,
            // A till is paid directly; its store number authorises the request.
            PartyB: config.partyB,
            PhoneNumber: phone,
            CallBackURL: config.callbackUrl,
            AccountReference: accountReference(details.merchantReference),
            TransactionDesc: "Payment",
          },
        });
        if (!response.data.CheckoutRequestID || response.data.ResponseCode !== "0") {
          return failure(
            "PROVIDER_ERROR",
            response.data.errorMessage ??
              response.data.ResponseDescription ??
              "Daraja rejected the STK request",
          );
        }
        return {
          ok: true,
          value: response.data,
          providerReference: response.data.CheckoutRequestID,
          responseMetadata: {
            customerMessage: response.data.CustomerMessage,
            accountReference: accountReference(details.merchantReference),
          },
        };
      } catch (error) {
        return providerFailure(error);
      }
    },
    createPaymentQr: async (input, connection, context) => {
      if (!context) return failure("VALIDATION", "Server payment execution context is required");
      try {
        const token = await darajaToken(context, runtime);
        const config = darajaConfig(connection, context, env);
        const details = intentDetails(
          (input as { intent: PaymentIntent | PaymentIntentRecord }).intent,
        );
        if (!config.qrCpi || !config.qrMerchantName) {
          return failure("NOT_CONFIGURED", "M-Pesa QR needs the business name shown to customers");
        }
        const response = await runtime.http.request<{
          QRCode?: string;
          ResponseDescription?: string;
        }>({
          ...requestBase(context, "generate-qr"),
          baseUrls,
          path: "/mpesa/qrcode/v1/generate",
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: {
            MerchantName: config.qrMerchantName,
            RefNo: accountReference(details.merchantReference),
            Amount: Math.round(details.amountMajor),
            // BG pays a till (Buy Goods); PB pays a Paybill with RefNo as the account number.
            TrxCode: config.accountType === "TILL" ? "BG" : "PB",
            CPI: config.qrCpi,
            Size: "300",
          },
        });
        if (!response.data.QRCode) {
          return failure(
            "PROVIDER_ERROR",
            response.data.ResponseDescription ?? "Daraja did not return a QR code",
          );
        }
        return { ok: true, value: response.data, providerReference: details.intentId };
      } catch (error) {
        return providerFailure(error);
      }
    },
    registerPaymentNotification: async (_input, context) => {
      try {
        const token = await darajaToken(context, runtime);
        const config = darajaConfig(context.connection, context, env);
        const response = await runtime.http.request<{
          ResponseCode?: string;
          ResponseDescription?: string;
          errorMessage?: string;
        }>({
          ...requestBase(context, "c2b-register"),
          baseUrls,
          path: "/mpesa/c2b/v1/registerurl",
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: {
            ShortCode: config.c2bShortcode,
            // Completed: if Seramet cannot answer validation in time, M-Pesa still completes.
            ResponseType: "Completed",
            ConfirmationURL: config.callbackUrl,
            ValidationURL: `${config.callbackUrl}/validate`,
          },
        });
        const accepted =
          response.data.ResponseCode === "0" ||
          /success/i.test(response.data.ResponseDescription ?? "");
        if (!accepted) {
          return failure(
            "PROVIDER_ERROR",
            response.data.errorMessage ??
              response.data.ResponseDescription ??
              "M-Pesa did not accept the notification addresses",
          );
        }
        return {
          ok: true,
          value: { shortcode: config.c2bShortcode, confirmationUrl: redactKey(config.callbackUrl) },
        };
      } catch (error) {
        return providerFailure(error);
      }
    },
    // Uncertified organization APIs are deliberately sandbox-only. This is a balance query,
    // not a payment authorization; it never creates a ledger entry.
    registerPaymentHistory: async (input, context) => {
      const connection = context.connection;
      if (connection.environment !== "SANDBOX")
        return failure("AUTHORIZATION", "Live Pull Transactions requires certification");
      const shortcode = String(
        connection.configuration["c2bShortcode"] ??
          connection.configuration["tillNumber"] ??
          connection.configuration["shortcode"] ??
          "",
      );
      const number = normalizePhone(input.nominatedNumber);
      const callback = darajaCallbackUrl(connection, context, env);
      if (
        !connection.branchId ||
        !/^\d{5,7}$/.test(shortcode) ||
        !/^254[17]\d{8}$/.test(number) ||
        !callback.startsWith("https://") ||
        !context.credentials["webhookSecret"]
      )
        return failure(
          "VALIDATION",
          "Configure the merchant shortcode, nominated Kenyan number and secure callback",
        );
      try {
        const token = await darajaToken(context, runtime);
        const { data } = await runtime.http.request<Record<string, unknown>>({
          ...requestBase(context, "pull-register"),
          baseUrls,
          method: "POST",
          path: "/pulltransactions/v1/register",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: {
            ShortCode: shortcode,
            RequestType: "Pull",
            NominatedNumber: number,
            CallBackURL: callback,
          },
        });
        const code = String(data["ResponseStatus"] ?? data["Response Status"] ?? "");
        if (
          !["1000", "1001"].includes(code) ||
          String(data["ShortCode"]) !== shortcode ||
          !data["ResponseRefID"]
        )
          return failure(
            "PROVIDER_ERROR",
            "M-Pesa did not confirm registration for this shortcode",
          );
        return {
          ok: true,
          value: { status: "REGISTERED", reference: String(data["ResponseRefID"]) },
        };
      } catch (error) {
        return providerFailure(error);
      }
    },
    pullPaymentHistory: async (input, context) => {
      const connection = context.connection;
      if (connection.environment !== "SANDBOX")
        return failure("AUTHORIZATION", "Live Pull Transactions requires certification");
      const shortcode = String(
        connection.configuration["c2bShortcode"] ??
          connection.configuration["tillNumber"] ??
          connection.configuration["shortcode"] ??
          "",
      );
      const organization = String(connection.configuration["pullOrganizationName"] ?? "").trim();
      const transport = connection.configuration["pullQueryTransport"];
      if (
        !connection.branchId ||
        !/^\d{5,7}$/.test(shortcode) ||
        !organization ||
        !["POST_JSON", "GET_QUERY"].includes(String(transport))
      )
        return failure(
          "NOT_CONFIGURED",
          "Confirm the sandbox Pull Transactions merchant name and transport profile",
        );
      try {
        validateHistoryWindow(input);
      } catch {
        return failure("VALIDATION", "History is limited to a valid 48-hour window");
      }
      try {
        const token = await darajaToken(context, runtime);
        const body = {
          ShortCode: shortcode,
          StartDate: darajaHistoryDate(input.start),
          EndDate: darajaHistoryDate(input.end),
          OffSetValue: String(input.offset),
        };
        const { data } = await runtime.http.request<unknown>({
          ...requestBase(context, "pull-query"),
          baseUrls,
          method: transport === "POST_JSON" ? "POST" : "GET",
          path:
            "/pulltransactions/v1/query" +
            (transport === "GET_QUERY" ? "?" + new URLSearchParams(body).toString() : ""),
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          ...(transport === "POST_JSON" ? { body } : {}),
        });
        return { ok: true, value: parseHistoryPage(data, input, organization) };
      } catch (error) {
        return providerFailure(error);
      }
    },
    requestOrganizationPayout: async (input, context) => {
      const connection = context.connection;
      if (connection.environment !== "SANDBOX")
        return failure("AUTHORIZATION", "M-Pesa disbursements require separate live certification");
      const initiator = context.credentials["initiatorName"];
      const securityCredential = context.credentials["securityCredential"];
      const shortcode = String(connection.configuration["shortcode"] ?? "");
      const callbackUrl = darajaCallbackUrl(connection, context, env);
      if (
        !connection.branchId ||
        !initiator ||
        !securityCredential ||
        !/^\d{5,7}$/.test(shortcode) ||
        !callbackUrl.startsWith("https://") ||
        !context.credentials["webhookSecret"]
      )
        return failure(
          "NOT_CONFIGURED",
          "Configure the branch, API initiator, encrypted credential and HTTPS callback",
        );
      if (
        !Number.isSafeInteger(input.amountMinor) ||
        input.amountMinor <= 0 ||
        input.amountMinor % 100 !== 0 ||
        !/^[A-Za-z0-9]{1,19}$/.test(input.requestId) ||
        input.currency !== "KES" ||
        input.remarks.trim().length < 2 ||
        input.remarks.length > 100
      )
        return failure("VALIDATION", "Invalid payout reference, amount or remarks");
      const mobile = input.kind === "B2C";
      if (
        !["B2C", "BUSINESS_BUY_GOODS", "BUSINESS_PAYBILL"].includes(input.kind) ||
        (mobile
          ? !/^254[17]\d{8}$/.test(input.recipient)
          : !/^\d{5,7}$/.test(input.recipient) ||
            !input.accountReference ||
            input.accountReference.length > 13)
      )
        return failure("VALIDATION", "Invalid recipient or account reference");
      try {
        const token = await darajaToken(context, runtime);
        const common = {
          SecurityCredential: securityCredential,
          Amount: input.amountMinor / 100,
          PartyA: shortcode,
          PartyB: input.recipient,
          Remarks: input.remarks,
          QueueTimeOutURL: callbackUrl,
          ResultURL: callbackUrl,
        };
        const { data } = await runtime.http.request<{
          ResponseCode?: string | number;
          ConversationID?: string;
          OriginatorConversationID?: string;
        }>({
          ...requestBase(context, "sandbox-organization-payout"),
          baseUrls,
          path: mobile ? "/mpesa/b2c/v3/paymentrequest" : "/mpesa/b2b/v1/paymentrequest",
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: mobile
            ? {
                ...common,
                OriginatorConversationID: input.requestId,
                InitiatorName: initiator,
                CommandID: "BusinessPayment",
                Occasion: "Seramet payout",
              }
            : {
                ...common,
                Initiator: initiator,
                CommandID:
                  input.kind === "BUSINESS_BUY_GOODS" ? "BusinessBuyGoods" : "BusinessPayBill",
                SenderIdentifierType: "4",
                RecieverIdentifierType: "4",
                AccountReference: input.accountReference,
              },
        });
        if (
          String(data.ResponseCode) !== "0" ||
          !data.ConversationID ||
          !data.OriginatorConversationID
        )
          return failure("PROVIDER_ERROR", "M-Pesa did not acknowledge the disbursement");
        return {
          ok: true,
          value: {
            status: "PENDING",
            conversationId: data.ConversationID,
            originatorConversationId: data.OriginatorConversationID,
          },
        };
      } catch (error) {
        return providerFailure(error);
      }
    },
    requestOrganizationReversal: async (input, context) => {
      const connection = context.connection;
      if (connection.environment !== "SANDBOX")
        return failure("AUTHORIZATION", "Live reversals require certification");
      const initiator = context.credentials["initiatorName"];
      const securityCredential = context.credentials["securityCredential"];
      const shortcode = String(
        connection.configuration["c2bShortcode"] ??
          connection.configuration["tillNumber"] ??
          connection.configuration["shortcode"] ??
          "",
      );
      const callback = darajaCallbackUrl(connection, context, env);
      if (
        !connection.branchId ||
        !initiator ||
        !securityCredential ||
        !/^\d{5,7}$/.test(shortcode) ||
        !callback.startsWith("https://") ||
        !context.credentials["webhookSecret"]
      )
        return failure("NOT_CONFIGURED", "Configure merchant reversal credentials");
      if (
        !/^[A-Z0-9]{6,40}$/.test(input.receipt) ||
        !Number.isSafeInteger(input.amountMinor) ||
        input.amountMinor <= 0 ||
        input.remarks.length < 2 ||
        input.remarks.length > 100
      )
        return failure("VALIDATION", "Invalid original receipt, amount or remarks");
      try {
        const token = await darajaToken(context, runtime);
        const { data } = await runtime.http.request<{
          ResponseCode?: string | number;
          ConversationID?: string;
          OriginatorConversationID?: string;
        }>({
          ...requestBase(context, "reversal"),
          baseUrls,
          path: "/mpesa/reversal/v1/request",
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: {
            Initiator: initiator,
            SecurityCredential: securityCredential,
            CommandID: "TransactionReversal",
            TransactionID: input.receipt,
            Amount: (input.amountMinor / 100).toFixed(2),
            ReceiverParty: shortcode,
            RecieverIdentifierType: "4",
            ResultURL: callback,
            QueueTimeOutURL: callback,
            Remarks: input.remarks,
            Occasion: "Refund",
          },
        });
        if (
          String(data.ResponseCode) !== "0" ||
          !data.ConversationID ||
          !data.OriginatorConversationID
        )
          return failure("PROVIDER_ERROR", "Reversal was not acknowledged");
        return {
          ok: true,
          value: {
            status: "PENDING",
            conversationId: data.ConversationID,
            originatorConversationId: data.OriginatorConversationID,
          },
        };
      } catch (error) {
        return providerFailure(error);
      }
    },
    queryAccountBalance: async (context) => {
      const connection = context.connection;
      if (connection.environment !== "SANDBOX")
        return failure("AUTHORIZATION", "M-Pesa organization balance requires live certification");
      const initiator = context.credentials["initiatorName"];
      const securityCredential = context.credentials["securityCredential"];
      const shortcode = String(connection.configuration["shortcode"] ?? "");
      const callbackUrl = darajaCallbackUrl(connection, context, env);
      if (
        !connection.branchId ||
        !initiator ||
        !securityCredential ||
        !/^\d{5,7}$/.test(shortcode) ||
        !callbackUrl.startsWith("https://") ||
        !context.credentials["webhookSecret"]
      )
        return failure(
          "NOT_CONFIGURED",
          "Configure the branch, API initiator, encrypted security credential and HTTPS callback",
        );
      try {
        const token = await darajaToken(context, runtime);
        const { data } = await runtime.http.request<{
          ResponseCode?: string | number;
          ConversationID?: string;
          OriginatorConversationID?: string;
        }>({
          ...requestBase(context, "account-balance"),
          baseUrls,
          path: "/mpesa/accountbalance/v1/query",
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: {
            Initiator: initiator,
            SecurityCredential: securityCredential,
            CommandID: "AccountBalance",
            PartyA: shortcode,
            IdentifierType: "4",
            Remarks: "Seramet balance inquiry",
            QueueTimeOutURL: callbackUrl,
            ResultURL: callbackUrl,
          },
        });
        if (
          String(data.ResponseCode) !== "0" ||
          !data.ConversationID ||
          !data.OriginatorConversationID
        )
          return failure("PROVIDER_ERROR", "M-Pesa did not acknowledge the balance inquiry");
        return {
          ok: true,
          value: {
            conversationId: data.ConversationID,
            originatorConversationId: data.OriginatorConversationID,
          },
        };
      } catch (error) {
        return providerFailure(error);
      }
    },
    queryPayment: async (providerReference, context) => {
      try {
        const token = await darajaToken(context, runtime);
        const config = darajaConfig(context.connection, context, env);
        const timestamp = darajaTimestamp();
        const response = await runtime.http.request<{
          ResultCode?: string | number;
          ResultDesc?: string;
          CheckoutRequestID?: string;
          MerchantRequestID?: string;
        }>({
          ...requestBase(context, "stk-query"),
          baseUrls,
          path: "/mpesa/stkpushquery/v1/query",
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: {
            BusinessShortCode: config.shortcode,
            Password: base64(`${config.shortcode}${config.passkey}${timestamp}`),
            Timestamp: timestamp,
            CheckoutRequestID: providerReference,
          },
        });
        if (
          response.data.CheckoutRequestID &&
          response.data.CheckoutRequestID !== providerReference
        )
          return failure("VALIDATION", "The response refers to a different M-Pesa prompt");
        const code = String(response.data.ResultCode ?? "");
        // 4999: Safaricom is still processing the prompt.
        const status: NormalizedPaymentProviderStatus["status"] =
          code === "0" ? "CONFIRMED" : !code || code === "4999" ? "PENDING" : "FAILED";
        return {
          ok: true,
          value: {
            providerTransactionId: providerReference,
            merchantReference: response.data.MerchantRequestID ?? providerReference,
            status,
            amountMinor: 0,
            currency: "KES",
            ...(status === "FAILED"
              ? { failureReason: promptFailureReason(code, response.data.ResultDesc) }
              : {}),
            raw: response.data,
          },
        };
      } catch (error) {
        return providerFailure(error);
      }
    },
  };
}

async function darajaToken(context: ProviderExecutionContext, runtime: PaymentAdapterRuntime) {
  const consumerKey = context.credentials["consumerKey"];
  const consumerSecret = context.credentials["consumerSecret"];
  if (!consumerKey || !consumerSecret) throw new Error("Daraja consumer credentials are required");
  const token = await runtime.tokens.getValidToken(context.connection.id, async () => {
    const response = await runtime.http.request<{
      access_token?: string;
      expires_in?: string;
      errorMessage?: string;
    }>({
      ...requestBase(context, "oauth"),
      baseUrls,
      path: "/oauth/v1/generate?grant_type=client_credentials",
      headers: { Authorization: `Basic ${base64(`${consumerKey}:${consumerSecret}`)}` },
    });
    if (!response.data.access_token) {
      throw new Error(response.data.errorMessage ?? "Daraja token response is invalid");
    }
    return {
      connectionId: context.connection.id,
      accessToken: response.data.access_token,
      expiresAt: new Date(
        Date.now() + Math.max(60, Number(response.data.expires_in ?? 3600)) * 1000,
      ).toISOString(),
      tokenType: "Bearer",
    };
  });
  return token.accessToken;
}

function parseDarajaWebhook(
  request: ProviderWebhookRequest,
): ProviderOperationResult<ParsedProviderEvent> {
  let payload: unknown;
  try {
    payload = request.payload ?? JSON.parse(new TextDecoder().decode(request.rawBody));
  } catch {
    return failure("VALIDATION", "Invalid Daraja callback JSON");
  }
  if (!payload || typeof payload !== "object")
    return failure("VALIDATION", "Invalid Daraja callback");
  const root = payload as {
    Result?: {
      ResultType?: number | string;
      ResultCode?: number | string;
      ConversationID?: string;
      OriginatorConversationID?: string;
      ResultParameters?: { ResultParameter?: Array<{ Key?: string; Value?: unknown }> };
    };
    Body?: { stkCallback?: Record<string, unknown> };
    TransID?: string;
    BusinessShortCode?: string | number;
    TransAmount?: string | number;
    TransTime?: string;
    BillRefNumber?: string;
    MSISDN?: string;
    FirstName?: string;
    LastName?: string;
  };
  if (root.Result && request.connection.environment === "SANDBOX") {
    const result = root.Result;
    if (
      !result.ConversationID ||
      !result.OriginatorConversationID ||
      !/^-?\d+$/.test(String(result.ResultCode)) ||
      !["0", "1"].includes(String(result.ResultType))
    )
      return failure("VALIDATION", "Invalid M-Pesa organization result");
    const balances = result.ResultParameters?.ResultParameter?.find(
      (entry) => entry.Key === "AccountBalance",
    )?.Value;
    const balance = typeof balances === "string";
    return {
      ok: true,
      value: {
        eventType: balance ? "ACCOUNT_BALANCE_RESULT" : "MPESA_ORGANIZATION_RESULT",
        providerEventId: `organization:${result.ConversationID}:${result.ResultType}:${result.ResultCode}`,
        externalResourceId: result.ConversationID,
        payload,
      },
    };
  }
  const callback = root.Body?.stkCallback;
  if (callback) {
    const metadata = callback["CallbackMetadata"] as
      { Item?: Array<{ Name?: string; Value?: string | number }> } | undefined;
    const metadataValue = (name: string) =>
      metadata?.Item?.find((item) => item.Name === name)?.Value;
    const checkoutId = String(callback["CheckoutRequestID"] ?? "").trim();
    if (!checkoutId || !/^-?\d+$/.test(String(callback["ResultCode"])))
      return failure("VALIDATION", "Missing M-Pesa checkout ID or result code");
    const resultCode = Number(callback["ResultCode"]);
    const receipt = String(metadataValue("MpesaReceiptNumber") ?? "").trim();
    const amount = metadataValue("Amount");
    const occurredAt = darajaTime(String(metadataValue("TransactionDate") ?? ""));
    if (
      resultCode === 0 &&
      (!receipt ||
        receipt === checkoutId ||
        !Number.isFinite(Number(amount)) ||
        Number(amount) <= 0)
    )
      return failure(
        "VALIDATION",
        "Successful M-Pesa prompts require a receipt and a positive amount",
      );
    return {
      ok: true,
      value: {
        providerEventId: `${checkoutId}:${resultCode}`,
        eventType: resultCode === 0 ? "PAYMENT_CONFIRMED" : "PAYMENT_FAILED",
        ...(resultCode === 0
          ? {}
          : {
              failureReason: promptFailureReason(
                String(resultCode),
                typeof callback["ResultDesc"] === "string" ? callback["ResultDesc"] : undefined,
              ),
            }),
        externalResourceId: checkoutId,
        ...(receipt ? { providerTransactionId: receipt } : {}),
        ...(occurredAt ? { occurredAt } : {}),
        ...(amount === undefined ? {} : { amountMinor: parseMajorAmount(String(amount), "KES") }),
        currency: "KES",
        payload,
      },
    };
  }
  if (root.TransID && root.TransAmount) {
    const config = request.connection.configuration;
    const merchant = String(root.BusinessShortCode ?? "").trim();
    const expected = [
      String(config["c2bShortcode"] ?? "").trim(),
      String(
        accountType(request.connection) === "TILL"
          ? (config["tillNumber"] ?? "")
          : (config["shortcode"] ?? ""),
      ).trim(),
    ].filter(Boolean);
    if (!merchant || !expected.includes(merchant))
      return failure("VALIDATION", "M-Pesa payment belongs to an unknown merchant account");
    if (typeof root.TransID !== "string" || !/^[A-Za-z0-9]{6,40}$/.test(root.TransID.trim()))
      return failure("VALIDATION", "M-Pesa confirmation is missing a valid transaction code");
    let amountMinor: number;
    try {
      amountMinor = parseMajorAmount(String(root.TransAmount), "KES");
    } catch {
      return failure("VALIDATION", "Invalid M-Pesa transaction amount");
    }
    if (amountMinor <= 0) return failure("VALIDATION", "M-Pesa collection must be positive");
    // Till, Paybill and QR payments: the customer paid without an STK prompt.
    const billReference = root.BillRefNumber?.trim();
    const payerName = [root.FirstName, root.LastName].filter(Boolean).join(" ").trim();
    const occurredAt = darajaTime(root.TransTime);
    return {
      ok: true,
      value: {
        providerEventId: root.TransID,
        eventType: "PAYMENT_CONFIRMED",
        externalResourceId: billReference || root.TransID,
        providerTransactionId: root.TransID,
        ...(billReference ? { merchantReference: billReference } : {}),
        amountMinor,
        currency: "KES",
        ...(occurredAt ? { occurredAt } : {}),
        directPayment: {
          ...(root.MSISDN ? { customerReference: String(root.MSISDN) } : {}),
          ...(payerName ? { payerName } : {}),
        },
        payload,
      },
    };
  }
  return failure("VALIDATION", "Unsupported Daraja callback shape");
}

function darajaConfig(
  connection: IntegrationConnection,
  context: ProviderExecutionContext,
  env: SerametEnv,
) {
  const platform = sandboxFallback(connection, env);
  const type = accountType(connection);
  const shortcode = String(
    connection.configuration["shortcode"] ??
      context.credentials["shortcode"] ??
      platform.shortcode ??
      "",
  ).trim();
  const tillNumber = String(connection.configuration["tillNumber"] ?? "").trim();
  const passkey = context.credentials["passkey"] ?? platform.passkey ?? "";
  const callbackUrl = darajaCallbackUrl(connection, context, env);
  if (!shortcode || !passkey || !callbackUrl) {
    throw new Error("M-Pesa shortcode, passkey and callback address are required");
  }
  if (type === "TILL" && !tillNumber) throw new Error("M-Pesa till number is required");
  return {
    accountType: type,
    shortcode,
    partyB: type === "TILL" ? tillNumber : shortcode,
    c2bShortcode: String(connection.configuration["c2bShortcode"] ?? "").trim() || shortcode,
    passkey,
    callbackUrl,
    transactionType: type === "TILL" ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline",
    qrCpi: String(connection.configuration["qrCpi"] ?? (type === "TILL" ? tillNumber : shortcode)),
    qrMerchantName: String(
      connection.configuration["qrMerchantName"] ?? platform.qrMerchantName ?? "",
    ),
  };
}

function accountType(connection: IntegrationConnection): "PAYBILL" | "TILL" {
  const configured = String(connection.configuration["accountType"] ?? "").toUpperCase();
  if (configured === "TILL" || configured === "BUY_GOODS") return "TILL";
  if (connection.configuration["transactionType"] === "CustomerBuyGoodsOnline") return "TILL";
  return "PAYBILL";
}

/**
 * Platform-wide M-Pesa settings exist for sandbox testing only. A production connection must use
 * the restaurant's own credentials and numbers, or one restaurant could collect another's sales.
 */
function sandboxFallback(
  connection: IntegrationConnection,
  env: SerametEnv,
): Partial<
  Record<"consumerKey" | "consumerSecret" | "passkey" | "shortcode" | "qrMerchantName", string>
> {
  if (connection.environment !== "SANDBOX") return {};
  return {
    consumerKey: env.SERAMET_MPESA_CONSUMER_KEY,
    consumerSecret: env.SERAMET_MPESA_CONSUMER_SECRET,
    passkey: env.SERAMET_MPESA_PASSKEY,
    shortcode: env.SERAMET_MPESA_SHORTCODE,
    qrMerchantName: env.SERAMET_MPESA_QR_MERCHANT_NAME,
  };
}

/**
 * Safaricom cannot send custom headers, so the callback address carries the connection's random
 * webhook key as its last path segment; the route turns it back into the verified header.
 */
export function darajaCallbackUrl(
  connection: IntegrationConnection,
  context: Pick<ProviderExecutionContext, "credentials">,
  env: SerametEnv,
) {
  const explicit = connection.configuration["callbackUrl"];
  if (typeof explicit === "string" && explicit) return explicit;
  const base = env.SERAMET_CALLBACK_BASE_URL?.replace(/\/$/, "");
  const key = context.credentials["webhookSecret"];
  if (!base || !key) return "";
  return `${base}/api/seramet/integrations/webhooks/DARAJA/${encodeURIComponent(connection.id)}/${encodeURIComponent(key)}`;
}

function redactKey(url: string) {
  return url.replace(/\/[^/]+$/, "/…");
}

// Daraja accepts at most 12 characters; the full reference stays on the payment intent.
export function accountReference(reference: string) {
  return reference.replace(/[^A-Za-z0-9]/g, "").slice(-12) || "Seramet";
}

function intentDetails(intent: PaymentIntent | PaymentIntentRecord) {
  if ("amountRequestedMinor" in intent) {
    return {
      intentId: intent.id,
      amountMajor: majorFromMinor(intent.amountRequestedMinor, intent.currency),
      merchantReference: intent.invoiceIds[0] ?? intent.id,
    };
  }
  return { intentId: intent.id, amountMajor: intent.amount, merchantReference: intent.invoiceId };
}

function requestBase(context: ProviderExecutionContext, operation: string) {
  return {
    tenantId: context.connection.tenantId,
    ...(context.connection.branchId ? { branchId: context.connection.branchId } : {}),
    connectionId: context.connection.id,
    providerId: context.connection.providerId,
    environment: context.connection.environment,
    operation,
    correlationId: context.correlationId,
  };
}

function verifyGatewayBoundary(request: ProviderWebhookRequest, env: SerametEnv) {
  const expected = request.credentials["webhookSecret"] ?? env.SERAMET_MPESA_WEBHOOK_SECRET;
  if (expected) {
    return safeEqual(request.headers["x-seramet-webhook-secret"] ?? "", expected);
  }
  return (
    request.connection.environment === "SANDBOX" &&
    request.connection.configuration["allowUnsignedSandboxCallbacks"] === true
  );
}

function providerFailure(error: unknown): ProviderOperationResult<never> {
  const normalized = normalizeIntegrationError(error);
  const allowed = [
    "AUTHENTICATION",
    "AUTHORIZATION",
    "RATE_LIMITED",
    "TIMEOUT",
    "PROVIDER_UNAVAILABLE",
  ] as const;
  const code = allowed.includes(normalized.code as (typeof allowed)[number])
    ? (normalized.code as (typeof allowed)[number])
    : "PROVIDER_ERROR";
  return {
    ok: false,
    code,
    message: normalized.message,
    retryable: normalized.retryable,
    ...(normalized.retryAfterMs ? { retryAfterMs: normalized.retryAfterMs } : {}),
  };
}

function failure(
  code: "NOT_CONFIGURED" | "VALIDATION" | "PROVIDER_ERROR" | "AUTHORIZATION",
  message: string,
): ProviderOperationResult<never> {
  return { ok: false, code, message, retryable: false };
}

function safeEqual(left: string, right: string) {
  if (!left || left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

function base64(value: string) {
  if (typeof btoa === "function") return btoa(value);
  return Buffer.from(value, "utf8").toString("base64");
}

const promptFailures: Record<string, string> = {
  "1": "The customer's M-Pesa balance was not enough",
  "1001": "The customer has another M-Pesa payment in progress; try again shortly",
  "1019": "The payment prompt expired before the customer answered",
  "1025": "M-Pesa could not send the prompt; try again",
  "1032": "The customer cancelled the payment prompt",
  "1037": "The customer's phone could not be reached",
  "2001": "The customer entered the wrong M-Pesa PIN",
};

export function promptFailureReason(code: string, description?: string) {
  return promptFailures[code] ?? description ?? "M-Pesa did not complete the payment";
}

// M-Pesa reports TransTime as YYYYMMDDHHmmss in East Africa Time.
function darajaTime(value: string | undefined) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value ?? "");
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match.map(Number) as number[];
  const date = new Date(Date.UTC(year!, month! - 1, day!, hour! - 3, minute!, second!));
  return darajaTimestamp(date) === value ? date.toISOString() : undefined;
}

// Daraja timestamps are East Africa Time (UTC+3, no daylight saving); servers run on UTC.
export function darajaTimestamp(now = new Date()) {
  const date = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function normalizePhone(phone: string) {
  const digits = phone.replace(/[\s()-]/g, "").replace(/^\+/, "");
  if (/^[17]\d{8}$/.test(digits)) return `254${digits}`;
  if (digits.startsWith("254")) return digits;
  if (digits.startsWith("0")) return `254${digits.slice(1)}`;
  return digits;
}

export function darajaConnectionIsConfigured(connection: IntegrationConnection) {
  return connection.providerId === darajaDefinition.id && Boolean(connection.secretReference);
}
