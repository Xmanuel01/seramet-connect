import { textRows, richRows, type TemplateKey } from "@/printing/template-rows";
import { defaultTypography, type PrintTypography } from "@/printing/receipt-payment";
import { activeLocale, activeCurrency } from "@/lib/currency";
import { parseMajorAmount, formatMinor, minorDigits } from "@/payments/money";
import {
  renderAmendmentTicket as renderOrderChangeTemplate,
  duplicateRich,
  renderApprovedInvoice,
  renderApprovedReceipt,
  renderCustomerBill,
  renderOrderTicket,
  renderProductionTicket as renderStationTicketTemplate,
  renderSalesReceipt,
  renderTaxInvoice,
  renderVoidTicket as renderVoidTemplate,
  type PrintedDocument,
  type RichDocument,
} from "@/printing/documents";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getSerametAccessToken } from "@/lib/access-token";
import type { Product } from "@/lib/menu-product";
import {
  getConfiguredBranchHardwareProfile,
  getConfiguredBranchHardwareProfiles,
  getConfiguredPrintTemplates,
  saveConfiguredBranchHardwareProfile,
} from "@/platform/adapters/print-profile-adapter";

export type PrinterRole =
  "FRONT" | "RECEIPT" | "BILL" | "INVOICE" | "KITCHEN" | "BAR" | "DISPATCH" | "REPORT" | "KDS";
export type PrintDocumentType =
  | "BILL"
  | "RECEIPT"
  | "INVOICE"
  | "FOOD_KOT"
  | "BAR_TICKET"
  | "DISPATCH_TICKET"
  | "KDS_TICKET"
  | "REPORT";
export type PrintJobStatus =
  | "Queued"
  | "Sending"
  | "Printed"
  | "Displayed"
  | "Failed"
  | "Retrying"
  | "Bridge accepted"
  | "Delivery uncertain"
  | "Fallback Printed"
  | "Cancelled";
export type KitchenTicketDelivery = "KDS_DISPLAY" | "PRODUCTION_PRINT" | "POS_FRONT_PRINT";
export type PrinterConnection = "Connected" | "Offline" | "Degraded" | "Unknown";
export type KitchenOperatingMode =
  "KDS_ONLY" | "PRINTER_ONLY" | "KDS_AND_PRINTER" | "NO_DEDICATED_KITCHEN_SYSTEM";
export type ProductionStation = NonNullable<Product["productionStation"]>;
export type BranchCapability =
  | "POS_ENABLED"
  | "TABLE_SERVICE"
  | "KDS_ENABLED"
  | "KITCHEN_PRINTING"
  | "BAR_PRINTING"
  | "RESERVATIONS"
  | "TAKEAWAY"
  | "DELIVERY"
  | "ONLINE_ORDERS"
  | "LOYALTY"
  | "CUSTOMER_DISPLAY"
  | "BAR_MODULE"
  | "RECEIPT_PRINTING"
  | "INVOICE_PRINTING";

export type BranchPrintIdentity = {
  currency?: string;
  locale?: string;
  businessName: string;
  receiptBrand: string;
  branchName: string;
  address: string;
  phone: string;
  email: string;
  pin: string;
  tillNumber: string;
  receiptContact?: import("@/printing/receipt-payment").ReceiptContact;
  /** M-Pesa payment lines below the total: till, paybill and account, or Pochi la Biashara. */
  payTo?: string[];
  bankName: string;
  bankAccountName: string;
  bankAccountNumber: string;
  paymentInstructions: string[];
  timeZone: string;
  footerMessage: string;
};

export type PrinterDevice = {
  id: string;
  name: string;
  branch: string;
  roles: PrinterRole[];
  connection: PrinterConnection;
  lastPrintAt: string;
  queue: number;
  failures: number;
  fallbackPrinterId?: string;
  enabled?: boolean;
  stationKeys?: string[];
  configuredTransport?: boolean;
  copies?: number;
};

export type BranchHardwareProfile = {
  tenantId: string;
  branchId: string;
  branch: string;
  printIdentity: BranchPrintIdentity;
  posTerminals: number;
  kitchenMode: KitchenOperatingMode;
  /** Dispatch prints the whole order, even where the kitchen works from screens. */
  dispatchWholeOrder?: boolean;
  capabilities: Record<BranchCapability, boolean>;
  printers: PrinterDevice[];
  stationRoutes: Record<ProductionStation, PrinterRole>;
  documentRoutes: Record<
    PrintDocumentType,
    {
      primaryRole: PrinterRole;
      fallbackRole?: PrinterRole;
      copies: number;
      template: string;
    }
  >;
  templateSettings: Record<"BILL" | "RECEIPT" | "INVOICE", PrintTemplateSettings>;
};

export type PrintTemplateSettings = {
  id: string;
  label: string;
  documentType: "BILL" | "RECEIPT" | "INVOICE";
  width: "58mm" | "80mm" | "A4";
  copies: number;
  logoText: string;
  showBranch: boolean;
  showCashier: boolean;
  showCustomer: boolean;
  showTax: boolean;
  showPayment: boolean;
  showQrCode: boolean;
  showKotPrices?: boolean;
  footerMessage: string;
};

export type OrderLineForPrint = {
  id: string;
  name: string;
  category: string;
  quantity: number;
  unitPrice: number;
  productionStation: ProductionStation;
  modifiers?: string[];
  itemNote?: string;
};

export type OrderForPrint = {
  deliveryDetails?: import("@/printing/documents/front-of-house").DeliveryDetails[];
  deliveryCharge?: number;
  orderId: string;
  kitchenObligationId?: string;
  branch: string;
  terminalId: string;
  table?: string;
  orderType: string;
  requestedBy: string;
  cashier: string;
  waiter: string;
  createdAt: string;
  lines: OrderLineForPrint[];
  subtotal: number;
  tax: number;
  total: number;
  serviceCharge?: number;
  discount?: number;
  paid?: number;
  change?: number;
  paymentMethod?: string;
  customer?: string;
  customerPhone?: string;
  /** The time slot of an order placed for later. */
  scheduledFor?: { from: string; until?: string };
  customerEmail?: string;
  kitchenNote?: string;
  /** Void tickets only: why the items were cancelled and who cancelled and approved it. */
  voidReason?: string;
  voidedBy?: string;
  voidApprovedBy?: string;
  receiptNumber?: string;
  invoiceNumber?: string;
  tillNumber?: string;
  /**
   * Rates (basis points) of the branch's active VAT rules, for the "VAT (16%)"
   * label. The amount printed is always the recorded tax.
   */
  taxRatesBps?: number[];
  /** Module rows of a real M-Pesa dynamic QR for the amount due (Daraja). */
  mpesaQrModules?: string[];
  /** KRA eTIMS signature for a receipt, from the OSCU's signed response. */
  etims?: import("@/printing/documents").EtimsStatus;
  paymentReference?: string;
  paymentBreakdown?: { method: string; amount: number; reference?: string }[];
  loyaltySummary?: {
    memberCode?: string;
    tier?: string;
    pointsBalance?: number;
    pointsEarned?: number;
    rewardUsed?: string;
    voucherUsed?: string;
    message?: string;
  };
};

export type PrintJob = {
  id: string;
  branchId?: string;
  tenantId?: string;
  branch: string;
  orderId: string;
  documentType: PrintDocumentType;
  destination: PrinterRole;
  printerId: string;
  fallbackPrinterId?: string;
  createdAt: string;
  requestedBy: string;
  copies: number;
  status: PrintJobStatus;
  retryCount: number;
  printedAt?: string;
  failureReason?: string;
  template: string;
  content: string;
  /** Typeset form of the approved documents, printed by raster printers and shown in previews. */
  rich?: RichDocument;
  duplicateKey: string;
  reprintOfJobId?: string;
  productionStation?: ProductionStation;
  kitchenTicketId?: string;
  kitchenTicketRecordId?: string;
  kitchenDelivery?: KitchenTicketDelivery;
  amendmentType?: "NEW" | "ADDITION" | "VOID" | "REPRINT";
  obligationId?: string;
  claimToken?: string;
  recordId?: string;
  copyIndex?: number;
  reprintReason?: string;
  diagnosticRenderingMode?: "TEXT_ESC_POS" | "RASTER_ESC_POS";
  authorizationReprintId?: string;
};

/** What the server needs to approve a print; it writes the document itself from the record. */
export type PrintSubmission = Pick<PrintJob, "orderId" | "printerId"> &
  Partial<Omit<PrintJob, "documentType">> & { documentType: PrintDocumentType | "APP_ORDER" };

export type PrintPlanResult = {
  jobs: PrintJob[];
  skipped: string[];
};

export type ReprintLogEntry = {
  id: string;
  jobId: string;
  originalJobId: string;
  orderId: string;
  branch: string;
  documentType: PrintDocumentType;
  requestedBy: string;
  reason: string;
  createdAt: string;
  status: "Logged" | "Duplicate blocked";
};

export type ReprintResult = {
  job?: PrintJob;
  log: ReprintLogEntry;
  skipped?: string;
};

export type PrintBridgeStatus = {
  id: string;
  name: string;
  version: string;
  machine: string;
  online: boolean;
  authenticated: boolean;
  lastHeartbeat: string;
  acceptedJobs: number;
  rejectedJobs: number;
  supportedConnections: string[];
};

export type BridgeSubmitResult = {
  accepted: boolean;
  bridgeJobId?: string;
  spoolPath?: string;
  message: string;
};

export type DevicePreview = {
  bytes: string;
  widthDots: number;
  printerName: string;
  paper: "58mm" | "80mm";
  mode: "Text" | "Image";
  columns?: number;
  notes: string[];
};

export type InstalledBridgeHealth = {
  id: string;
  ok: boolean;
  dryRun: boolean;
  platform: string;
  dataDir: string;
  version: string;
  /** Optional abilities, e.g. RICH_LOGO (bridge 3.6.0+). Absent on older bridges. */
  features?: string[];
};

const bridgeFeatureCache = new Map<string, { features: string[]; version?: string; at: number }>();

/**
 * What the till's bridge reports it can print, cached briefly so every print
 * does not ask. No answer means no optional features: the server then sends
 * only what every bridge accepts.
 */
const bridgeNotLinkedMessage =
  "Not printed. This browser isn't linked to the print bridge on this computer. " +
  "On the Printers page, choose Reconnect this PC.";

/** Seramet never answered the bridge's release, so nothing went to the printer. */
const releaseUnavailableMessage =
  "This attempt did not reach the printer: the PC could not confirm release. Check connectivity and review the ticket before retrying.";

async function installedBridgeFeatures(endpoint: string): Promise<string[]> {
  const cached = bridgeFeatureCache.get(endpoint);
  if (cached && Date.now() - cached.at < 60000) return cached.features;
  let features: string[] = [];
  let version: string | undefined;
  try {
    const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(2000) });
    const body = (await response.json()) as { features?: unknown; version?: unknown };
    if (response.ok && Array.isArray(body.features))
      features = body.features.filter((f): f is string => typeof f === "string").slice(0, 20);
    if (
      response.ok &&
      typeof body.version === "string" &&
      /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(body.version)
    )
      version = body.version;
  } catch {
    features = [];
  }
  bridgeFeatureCache.set(endpoint, { features, ...(version ? { version } : {}), at: Date.now() });
  return features;
}

/** The print app's version, as its last /health answered; sent with each approval to diagnose. */
function installedBridgeVersion(endpoint: string) {
  return bridgeFeatureCache.get(endpoint)?.version;
}

export type InstalledPrinter = {
  name: string;
  status: string;
  rawStatus?: string | number;
};

export type KitchenAnalyticsAdjustment = {
  mode: KitchenOperatingMode;
  label: string;
  captureMethod: string;
  confidence: "High" | "Medium" | "Low";
  ticketTimeMultiplier: number;
  lateTicketMultiplier: number;
  remakeVisibility: "Live" | "Print queue" | "Manual";
  notes: string[];
};

const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const nowStamp = (timeZone = localTimeZone) =>
  new Date().toLocaleString(undefined, { timeZone, hour12: false });

const makeId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`.toUpperCase();

const liveRecord = <T>(load: () => Record<string, T>) =>
  new Proxy({} as Record<string, T>, {
    get: (_target, property) => load()[String(property)],
    ownKeys: () => Reflect.ownKeys(load()),
    getOwnPropertyDescriptor: (_target, property) => {
      const record = load();
      if (!(property in record)) return undefined;
      return { configurable: true, enumerable: true, value: record[String(property)] };
    },
  });

export const documentTemplates = liveRecord<PrintTemplateSettings>(
  getConfiguredPrintTemplates,
) as Record<"BILL" | "RECEIPT" | "INVOICE", PrintTemplateSettings>;

let bridgeCounters = { acceptedJobs: 0, rejectedJobs: 0, authenticated: true };

export const serametPrintBridge: PrintBridgeStatus = {
  id: "SERAMET-BRIDGE-LOCAL-01",
  name: "Seramet Local Print Bridge",
  version: "1.0.0",
  machine: "Front counter Windows terminal",
  online: true,
  authenticated: true,
  lastHeartbeat: "Now",
  acceptedJobs: 0,
  rejectedJobs: 0,
  supportedConnections: ["USB", "LAN", "Bluetooth", "Windows spooler"],
};

export const branchHardwareProfiles = liveRecord<BranchHardwareProfile>(
  getConfiguredBranchHardwareProfiles,
);

type RouteResolution = {
  destination: PrinterRole;
  printer?: PrinterDevice;
  fallbackPrinter?: PrinterDevice;
  routeMode: "primary" | "fallback" | "failed";
  failureReason?: string;
  route: BranchHardwareProfile["documentRoutes"][PrintDocumentType];
};

export const SerametPrintService = {
  formatDuplicateCopy(
    content: string,
    paperWidth: "58mm" | "80mm" | "A4",
    operator?: string,
    textColumns?: number,
  ) {
    const width = paperWidth === "58mm" ? 32 : paperWidth === "80mm" ? (textColumns ?? 42) : 78;
    return joinThermalSections([
      ...centeredLines("DUPLICATE COPY", width),
      operator?.trim() ? thermalBox("", [`Reprinted by: ${operator}`], width) : "",
      content,
    ]);
  },
  getBranchHardwareProfile(branch: string, tenantId?: string) {
    return getConfiguredBranchHardwareProfile(branch, tenantId);
  },

  saveBranchHardwareProfile(profile: BranchHardwareProfile) {
    const saved = saveConfiguredBranchHardwareProfile(profile);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("seramet:hardware-profile-change", { detail: { branch: profile.branch } }),
      );
    }
    return saved;
  },

  getBranchCapabilities(branch: string) {
    return this.getBranchHardwareProfile(branch).capabilities;
  },

  resolvePrinter(
    profile: BranchHardwareProfile,
    documentType: PrintDocumentType,
    productionStation?: ProductionStation,
  ): RouteResolution {
    const route = profile.documentRoutes[documentType];
    const eligible = profile.printers.filter((printer) => printer.enabled !== false);
    const explicitStation = productionStation
      ? eligible.filter((printer) => printer.stationKeys?.includes(productionStation))
      : [];
    if (explicitStation.length > 1)
      throw new Error(
        `${explicitStation.map((printer) => printer.name).join(" and ")} are both set to print ` +
          `${productionStation} tickets. In Printers & devices, edit one so only one printer ` +
          `prints ${productionStation}.`,
      );
    const configured = eligible.filter((printer) => printer.configuredTransport);
    const exact =
      explicitStation[0] ??
      (!productionStation
        ? configured.find((printer) => printer.roles.includes(route.primaryRole))
        : undefined);
    if (profile.printers.some((printer) => printer.configuredTransport)) {
      if (!exact)
        return {
          destination: route.primaryRole,
          routeMode: "failed",
          route,
          failureReason: "No explicit enabled printer assignment for this document/station",
        };
      const fallbackPrinter = eligible.find((printer) => printer.id === exact.fallbackPrinterId);
      return {
        destination: route.primaryRole,
        printer: exact,
        route: { ...route, copies: exact.copies ?? route.copies },
        ...(fallbackPrinter ? { fallbackPrinter } : {}),
        routeMode: "primary",
      };
    }
    const onePrinter =
      profile.printers.filter((printer) => printer.connection !== "Offline").length === 1;
    const destination = productionStation
      ? (profile.stationRoutes[productionStation] ?? route.primaryRole)
      : route.primaryRole;
    const primaryRole = onePrinter
      ? (profile.printers.find((printer) => printer.connection !== "Offline")?.roles[0] ??
        route.primaryRole)
      : destination;
    const configuredPrimary = findPrinterByRole(profile, primaryRole);
    const primary = configuredPrimary ?? findPrinterByRole(profile, route.primaryRole);
    const fallbackByRoute = route.fallbackRole
      ? findPrinterByRole(profile, route.fallbackRole)
      : undefined;
    const fallbackByDevice = primary?.fallbackPrinterId
      ? profile.printers.find((printer) => printer.id === primary.fallbackPrinterId)
      : undefined;
    const fallbackPrinter = fallbackByRoute ?? fallbackByDevice;

    if (primary?.connection === "Connected" || primary?.connection === "Degraded") {
      return {
        destination,
        printer: primary,
        ...(fallbackPrinter ? { fallbackPrinter } : {}),
        routeMode: "primary",
        route,
      };
    }
    if (fallbackPrinter && fallbackPrinter.connection !== "Offline") {
      return {
        destination,
        ...(primary ? { printer: primary } : {}),
        fallbackPrinter,
        routeMode: "fallback",
        route,
      };
    }
    if (primary) {
      return {
        destination,
        printer: primary,
        ...(fallbackPrinter ? { fallbackPrinter } : {}),
        routeMode: "failed",
        failureReason: `${primary.name} is ${primary.connection.toLowerCase()} and no fallback printer is available`,
        route,
      };
    }
    return {
      destination,
      routeMode: "failed",
      failureReason: `No printer is mapped for ${destination}`,
      route,
    };
  },

  createDocumentJob(
    profile: BranchHardwareProfile,
    order: OrderForPrint,
    documentType: "BILL" | "RECEIPT" | "INVOICE",
    textColumns?: number,
  ): PrintJob {
    const resolution = this.resolvePrinter(profile, documentType);
    const job = createJob({
      profile,
      order,
      documentType,
      resolution,
      textColumns,
      content: renderCustomerDocument(
        documentType,
        order,
        profile.templateSettings[documentType],
        profile,
        textColumns,
      ),
    });
    return {
      ...job,
      recordId: documentType === "RECEIPT" ? order.receiptNumber : order.invoiceNumber,
    };
  },

  createProductionTicketJobs(
    profile: BranchHardwareProfile,
    order: OrderForPrint,
    existingJobs: PrintJob[],
    amendmentType: "NEW" | "ADDITION" | "VOID" | "REPRINT" = "NEW",
  ): PrintPlanResult {
    const groups = groupProductionLines(order.lines);
    const jobs: PrintJob[] = [];
    const skipped: string[] = [];

    groups.forEach((lines, station) => {
      const ticketId = `KT-${order.orderId.replace(/[^A-Z0-9]/gi, "")}-${station.replace(/[^A-Z0-9]/gi, "")}`;
      const ticketRecordId = `KTR-${order.branch.replace(/[^A-Z0-9]/gi, "")}-${ticketId}`;
      const duplicateKey = `PRODUCTION:${order.branch}:${ticketId}:${amendmentType}`;
      const duplicate = existingJobs.some(
        (job) => job.duplicateKey === duplicateKey && job.amendmentType === amendmentType,
      );
      if (duplicate && amendmentType === "NEW") {
        skipped.push(`${ticketId} already exists`);
        return;
      }
      const kitchenTicketId =
        order.kitchenObligationId ??
        (amendmentType === "NEW"
          ? ticketId
          : `${ticketId}-${amendmentType}-${Date.now().toString(36)}`);
      const stationRole = profile.stationRoutes[station];
      const printDocumentType =
        stationRole === "BAR"
          ? "BAR_TICKET"
          : stationRole === "DISPATCH"
            ? "DISPATCH_TICKET"
            : productionDocumentType(station);
      const deliveries: KitchenTicketDelivery[] =
        stationRole === "DISPATCH" && profile.dispatchWholeOrder
          ? ["PRODUCTION_PRINT"]
          : productionDeliveriesForMode(profile.kitchenMode);

      deliveries.forEach((delivery) => {
        const documentType = delivery === "KDS_DISPLAY" ? "KDS_TICKET" : printDocumentType;
        const resolution =
          delivery === "POS_FRONT_PRINT"
            ? resolveFrontProductionPrinter(profile, documentType)
            : this.resolvePrinter(profile, documentType, station);
        jobs.push(
          createJob({
            profile,
            order,
            documentType,
            productionStation: station,
            kitchenTicketId,
            kitchenTicketRecordId: ticketRecordId,
            kitchenDelivery: delivery,
            amendmentType,
            resolution,
            content: renderProductionTicket(
              documentType,
              order,
              station,
              lines,
              amendmentType,
              profile,
              kitchenTicketId,
            ),
            duplicateKey,
          }),
        );
      });
    });

    return { jobs, skipped };
  },

  createReprintJob(
    profile: BranchHardwareProfile,
    original: PrintJob,
    requestedBy: string,
    reason: string,
    existingJobs: PrintJob[],
  ): ReprintResult {
    const duplicateKey = `REPRINT:${original.id}:${original.orderId}`;
    const duplicate = existingJobs.some(
      (job) =>
        job.duplicateKey === duplicateKey && (job.status === "Queued" || job.status === "Retrying"),
    );
    const logBase = {
      id: makeId("RPL"),
      originalJobId: original.id,
      orderId: original.orderId,
      branch: original.branch,
      documentType: original.documentType,
      requestedBy,
      reason,
      createdAt: nowStamp(),
    };

    if (duplicate) {
      return {
        log: {
          ...logBase,
          jobId: original.id,
          status: "Duplicate blocked",
        },
        skipped: `A reprint for ${original.id} is already queued`,
      };
    }

    const resolution = this.resolvePrinter(
      profile,
      original.documentType,
      original.productionStation,
    );
    const assignedPrinter =
      resolution.routeMode === "fallback" ? resolution.fallbackPrinter : resolution.printer;
    const reprint: PrintJob = {
      ...original,
      id: makeId("RP"),
      createdAt: nowStamp(),
      requestedBy,
      printerId: assignedPrinter?.id ?? resolution.printer?.id ?? original.printerId,
      status: "Queued" as const,
      retryCount: 0,
      content: [
        thermalBox(
          "DUPLICATE COPY",
          [`Reprinted by: ${requestedBy}`, `Reason: ${reason}`],
          productionTicketWidth(profile, original.documentType),
        ),
        original.content,
      ].join("\n"),
      ...(original.rich ? { rich: duplicateRich(original.rich, requestedBy) } : {}),
      duplicateKey,
      reprintOfJobId: original.id,
      ...(resolution.routeMode === "fallback" && resolution.fallbackPrinter?.id
        ? { fallbackPrinterId: resolution.fallbackPrinter.id }
        : {}),
      ...(resolution.routeMode === "failed" && resolution.failureReason
        ? { failureReason: resolution.failureReason }
        : {}),
      ...(original.kitchenTicketId
        ? { kitchenTicketId: `${original.kitchenTicketId}-REPRINT-${Date.now().toString(36)}` }
        : {}),
      ...(original.amendmentType ? { amendmentType: "REPRINT" as const } : {}),
    };
    delete reprint.printedAt;
    if (resolution.routeMode !== "fallback") delete reprint.fallbackPrinterId;
    if (resolution.routeMode !== "failed") delete reprint.failureReason;

    return {
      job: reprint,
      log: {
        ...logBase,
        jobId: reprint.id,
        status: "Logged",
      },
    };
  },

  processQueuedJobs(jobs: PrintJob[]) {
    return jobs.map((job) => {
      if (job.status !== "Queued" && job.status !== "Retrying") return job;
      if (!job.printerId) {
        return failJob(job, "No printer was assigned");
      }
      if (job.printerId === "KDS-DISPLAY") {
        return {
          ...job,
          status: "Displayed" as const,
          printedAt: nowStamp(),
        };
      }
      const bridgeResult = SerametLocalPrintBridge.submitJob(job);
      if (!bridgeResult.accepted) {
        return failJob(job, bridgeResult.message);
      }
      if (job.fallbackPrinterId && job.status !== "Retrying") {
        return {
          ...job,
          status: "Fallback Printed" as const,
          printedAt: nowStamp(),
        };
      }
      if (job.failureReason) {
        return failJob(job, job.failureReason);
      }
      return {
        ...job,
        status: "Printed" as const,
        printedAt: nowStamp(),
      };
    });
  },

  retryJob(profile: BranchHardwareProfile, jobs: PrintJob[], jobId: string) {
    const next: PrintJob[] = jobs.map((job) => {
      if (job.id !== jobId || (job.status !== "Failed" && job.status !== "Cancelled")) return job;
      const resolution = this.resolvePrinter(profile, job.documentType, job.productionStation);
      const retried = {
        ...job,
        status: "Retrying" as const,
        retryCount: job.retryCount + 1,
        printerId: resolution.fallbackPrinter?.id ?? resolution.printer?.id ?? job.printerId,
        fallbackPrinterId:
          resolution.routeMode === "fallback" ? resolution.fallbackPrinter?.id : undefined,
        failureReason: resolution.routeMode === "failed" ? resolution.failureReason : undefined,
      };
      return stripUndefined(retried) as PrintJob;
    });
    return this.processQueuedJobs(next);
  },

  printAtFallback(profile: BranchHardwareProfile, jobs: PrintJob[], jobId: string) {
    return jobs
      .map((job) => {
        if (job.id !== jobId) return job;
        const route = profile.documentRoutes[job.documentType];
        const fallback =
          (route.fallbackRole ? findPrinterByRole(profile, route.fallbackRole) : undefined) ??
          profile.printers.find((printer) => printer.id === job.fallbackPrinterId) ??
          findPrinterByRole(profile, "FRONT");
        if (!fallback || fallback.connection === "Offline") {
          return failJob(job, "Fallback printer is not available");
        }
        const fallbackJob: PrintJob = {
          ...job,
          fallbackPrinterId: fallback.id,
          status: "Fallback Printed" as const,
          printedAt: nowStamp(),
          retryCount: job.retryCount + 1,
        };
        delete fallbackJob.failureReason;
        return fallbackJob;
      })
      .map((job) => stripUndefined(job) as PrintJob);
  },

  cancelJob(jobs: PrintJob[], jobId: string) {
    return jobs.map((job) => (job.id === jobId ? { ...job, status: "Cancelled" as const } : job));
  },

  getKitchenAnalyticsAdjustment(profile: BranchHardwareProfile): KitchenAnalyticsAdjustment {
    const adjustments: Record<KitchenOperatingMode, KitchenAnalyticsAdjustment> = {
      KDS_ONLY: {
        mode: "KDS_ONLY",
        label: "KDS only",
        captureMethod: "KDS touch events",
        confidence: "High",
        ticketTimeMultiplier: 0.92,
        lateTicketMultiplier: 0.78,
        remakeVisibility: "Live",
        notes: [
          "Start, bump and serve times are captured from KDS events.",
          "Printer latency is excluded from ticket-time calculations.",
        ],
      },
      PRINTER_ONLY: {
        mode: "PRINTER_ONLY",
        label: "Printer only",
        captureMethod: "Print queue and POS serve actions",
        confidence: "Medium",
        ticketTimeMultiplier: 1.08,
        lateTicketMultiplier: 1.18,
        remakeVisibility: "Print queue",
        notes: [
          "Ticket start time comes from print acceptance.",
          "Ready and serve events rely on POS or manager confirmation.",
        ],
      },
      KDS_AND_PRINTER: {
        mode: "KDS_AND_PRINTER",
        label: "KDS and printer",
        captureMethod: "KDS lifecycle plus printer acknowledgement",
        confidence: "High",
        ticketTimeMultiplier: 1,
        lateTicketMultiplier: 1,
        remakeVisibility: "Live",
        notes: [
          "KDS lifecycle is reconciled with printer delivery.",
          "Fallback prints are included in station pressure.",
        ],
      },
      NO_DEDICATED_KITCHEN_SYSTEM: {
        mode: "NO_DEDICATED_KITCHEN_SYSTEM",
        label: "No dedicated kitchen system",
        captureMethod: "Manual POS timestamps",
        confidence: "Low",
        ticketTimeMultiplier: 1.35,
        lateTicketMultiplier: 1.65,
        remakeVisibility: "Manual",
        notes: [
          "Kitchen start and ready times require manual entry.",
          "Late ticket metrics are estimated until hardware is configured.",
        ],
      },
    };
    return adjustments[profile.kitchenMode];
  },
};

export const SerametLocalPrintBridge = {
  getStatus(): PrintBridgeStatus {
    return {
      ...serametPrintBridge,
      authenticated: bridgeCounters.authenticated,
      lastHeartbeat: nowStamp(),
      acceptedJobs: bridgeCounters.acceptedJobs,
      rejectedJobs: bridgeCounters.rejectedJobs,
    };
  },

  authenticate(pin: string) {
    bridgeCounters = { ...bridgeCounters, authenticated: pin.trim().length >= 4 };
    return this.getStatus();
  },

  discoverPrinters(profile: BranchHardwareProfile) {
    return profile.printers.map((printer) => ({
      ...printer,
      bridgeVisible: printer.connection !== "Offline",
      driver: printer.roles.includes("KITCHEN") ? "ESC/POS impact" : "ESC/POS thermal",
    }));
  },

  validateJob(job: PrintJob) {
    if (!this.getStatus().online) return { valid: false, message: "Local print bridge is offline" };
    if (!this.getStatus().authenticated)
      return { valid: false, message: "Local print bridge is not authenticated" };
    if (!job.content.trim()) return { valid: false, message: "Print job has no rendered content" };
    if (job.printerId === "UNASSIGNED")
      return { valid: false, message: "Print job has no printer assignment" };
    return { valid: true, message: "Ready" };
  },

  submitJob(job: PrintJob): BridgeSubmitResult {
    const validation = this.validateJob(job);
    if (!validation.valid) {
      bridgeCounters = { ...bridgeCounters, rejectedJobs: bridgeCounters.rejectedJobs + 1 };
      return { accepted: false, message: validation.message };
    }
    bridgeCounters = { ...bridgeCounters, acceptedJobs: bridgeCounters.acceptedJobs + 1 };
    return { accepted: true, bridgeJobId: makeId("BR"), message: "Accepted by local print bridge" };
  },

  createTrustedBridgePayload(job: PrintJob, printerName?: string) {
    return stripUndefined({
      id: job.id,
      branch: job.branch,
      orderId: job.orderId,
      documentType: job.documentType,
      printerId: job.printerId,
      printerName,
      destination: job.destination,
      copies: job.copies,
      template: job.template,
      kitchenTicketId: job.kitchenTicketId,
      kitchenTicketRecordId: job.kitchenTicketRecordId,
      kitchenDelivery: job.kitchenDelivery,
      content: job.content,
    });
  },

  async getInstalledBridgeHealth(
    endpoint = "http://127.0.0.1:48777",
  ): Promise<InstalledBridgeHealth> {
    const response = await fetch(`${endpoint}/health`);
    if (!response.ok) throw new Error(`Print bridge health check failed: ${response.status}`);
    return (await response.json()) as InstalledBridgeHealth;
  },

  async discoverInstalledPrinters(
    token: string,
    endpoint = "http://127.0.0.1:48777",
  ): Promise<InstalledPrinter[]> {
    const response = await fetch(`${endpoint}/printers`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const payload = (await response.json()) as { printers?: InstalledPrinter[]; message?: string };
    if (!response.ok) throw new Error(payload.message ?? "Print bridge printer discovery failed");
    return payload.printers ?? [];
  },

  async previewDeviceDocument(
    job: PrintJob,
    endpoint: string,
    signal: AbortSignal,
  ): Promise<DevicePreview> {
    if (job.printerId === "UNASSIGNED" || job.printerId === "KDS-DISPLAY")
      throw new Error("No thermal printer is assigned to this document.");
    let bridgeFeatures: string[] = [];
    try {
      const url = new URL(endpoint);
      if (
        url.protocol === "http:" &&
        ["127.0.0.1", "localhost"].includes(url.hostname) &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash
      )
        bridgeFeatures = await installedBridgeFeatures(endpoint);
    } catch {
      // No connected bridge: preview the compatible baseline instead.
    }
    const token = getSerametAccessToken();
    const diagnostic = job.orderId === "#PRINT-TEST";
    const testKind =
      job.documentType === "RECEIPT"
        ? "RECEIPT"
        : ["BILL", "INVOICE"].includes(job.documentType)
          ? "BILL"
          : "FOOD_KOT";
    const response = await authenticatedFetch("/api/seramet/printing/preview", {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(job.branchId ? { "x-seramet-branch-id": job.branchId } : {}),
        ...(job.tenantId ? { "x-seramet-tenant-id": job.tenantId } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        printerId: job.printerId,
        documentType: diagnostic ? "TEST" : job.documentType,
        recordId: diagnostic ? job.id : (job.recordId ?? job.orderId),
        ...(diagnostic ? { testKind } : {}),
        ...(bridgeFeatures.length ? { bridgeFeatures } : {}),
      }),
    });
    if (!response.ok)
      throw new Error(
        "Couldn't load the configured printer preview. Check the printer assignment and try again.",
      );
    return response.json() as Promise<DevicePreview>;
  },

  async submitToInstalledBridge(
    job: PrintSubmission,
    token: string,
    endpoint = "http://127.0.0.1:48777",
    printerName?: string,
  ): Promise<BridgeSubmitResult> {
    const reportFailure = (message: string) => {
      // Only a bounded reason code, never arbitrary error/receipt text. If the
      // network is down the local bridge outbox and kitchen obligation supply
      // their own durable evidence; do not delay or retry a physical print here.
      const recordId =
        job.orderId === "#PRINT-TEST" ? job.id : (job.obligationId ?? job.recordId ?? job.orderId);
      if (!recordId || !/^[A-Za-z0-9:_-]{1,260}$/.test(recordId)) return;
      const prefix = message.match(/^([A-Z0-9_]+)(?:[/:]|$)/)?.[1];
      const code =
        prefix &&
        /^(?:AUTHORIZATION|BRIDGE|CLIENT|NOT_SENT|UNCERTAIN|CANCELLED|RELEASE)_[A-Z0-9_]{1,70}$/.test(
          prefix,
        )
          ? prefix
          : "CLIENT_PRINT_UNCONFIRMED";
      const accessToken = getSerametAccessToken();
      void fetch("/api/seramet/printing/client-failure", {
        method: "POST",
        credentials: "same-origin",
        signal: AbortSignal.timeout(5000),
        headers: {
          "Content-Type": "application/json",
          ...(job.branchId ? { "x-seramet-branch-id": job.branchId } : {}),
          ...(job.tenantId ? { "x-seramet-tenant-id": job.tenantId } : {}),
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({
          recordId,
          copyIndex: job.copyIndex ?? 0,
          documentType: job.orderId === "#PRINT-TEST" ? "TEST" : job.documentType,
          code,
        }),
      }).catch(() => undefined);
    };
    const perform = async (): Promise<BridgeSubmitResult> => {
      const targetUrl = new URL(endpoint);
      if (
        targetUrl.protocol !== "http:" ||
        !["127.0.0.1", "localhost"].includes(targetUrl.hostname) ||
        targetUrl.username ||
        targetUrl.password
      ) {
        throw new Error("Only an enrolled loopback print bridge is supported");
      }
      // Without the bridge's token every job is refused, so don't ask the server to approve one.
      if (token.length < 32)
        return { accepted: false, message: `BRIDGE_NOT_LINKED: ${bridgeNotLinkedMessage}` };
      const accessToken = getSerametAccessToken();
      const bridgeFeatures = await installedBridgeFeatures(endpoint);
      const bridgeVersion = installedBridgeVersion(endpoint);
      const authorized = await authenticatedFetch("/api/seramet/printing/authorize", {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: {
          "Content-Type": "application/json",
          ...(job.branchId ? { "x-seramet-branch-id": job.branchId } : {}),
          ...(job.tenantId ? { "x-seramet-tenant-id": job.tenantId } : {}),
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({
          printerId: job.printerId,
          documentType: job.orderId === "#PRINT-TEST" ? "TEST" : job.documentType,
          recordId: job.obligationId ?? job.recordId ?? job.orderId,
          ...(job.orderId === "#PRINT-TEST"
            ? {
                testKind:
                  job.documentType === "FOOD_KOT" || job.documentType === "BAR_TICKET"
                    ? "FOOD_KOT"
                    : job.documentType === "INVOICE"
                      ? "BILL"
                      : job.documentType,
                recordId: job.id,
                ...(job.diagnosticRenderingMode
                  ? { testRenderingMode: job.diagnosticRenderingMode }
                  : {}),
              }
            : {}),
          ...(job.claimToken ? { claimToken: job.claimToken } : {}),
          ...(job.reprintReason
            ? { reprintReason: job.reprintReason, reprintId: job.authorizationReprintId }
            : {}),
          copyIndex: job.copyIndex ?? 0,
          ...(bridgeFeatures.length ? { bridgeFeatures } : {}),
          ...(bridgeVersion ? { bridgeVersion } : {}),
        }),
      }).catch((error: unknown) => {
        const timeout =
          error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name);
        throw new Error(
          timeout
            ? "AUTHORIZATION_TIMEOUT: Seramet did not answer the approval request"
            : "AUTHORIZATION_NETWORK_ERROR: Could not contact Seramet for print approval",
        );
      });
      if (!authorized.ok) {
        // Keep Seramet's own reason: "check the settings" alone hides why a ticket stopped.
        const refusal = (await authorized.json().catch(() => ({}))) as {
          message?: unknown;
          code?: unknown;
        };
        const reason = typeof refusal.message === "string" ? refusal.message.slice(0, 120) : "";
        const code =
          typeof refusal.code === "string" && /^AUTHORIZATION_[A-Z0-9_]{1,65}$/.test(refusal.code)
            ? refusal.code
            : `AUTHORIZATION_HTTP_${authorized.status}`;
        throw new Error(
          `${code}: Seramet couldn't approve this print` +
            (reason ? ` (${authorized.status}: ${reason})` : ` (${authorized.status})`) +
            ". Check the printer's settings on the Printers page, then try again.",
        );
      }
      const submission = await authorized.json().catch(() => {
        throw new Error("AUTHORIZATION_INVALID_RESPONSE: Seramet returned no usable approval");
      });
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        const response = await fetch(`${endpoint}/jobs`, {
          method: "POST",
          signal: AbortSignal.timeout(5000),
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(submission),
        }).catch((error: unknown) => {
          const timeout =
            error instanceof DOMException && ["TimeoutError", "AbortError"].includes(error.name);
          throw new Error(
            timeout
              ? "BRIDGE_SUBMISSION_TIMEOUT: The print app did not answer; check physical output before recovery"
              : "BRIDGE_SUBMISSION_NETWORK_ERROR: The print app connection failed; check physical output before recovery",
          );
        });
        if (response.status === 401)
          return { accepted: false, message: `BRIDGE_HTTP_401: ${bridgeNotLinkedMessage}` };
        if (!response.ok) {
          const rejected = (await response.json().catch(() => ({}))) as { code?: unknown };
          const code =
            typeof rejected.code === "string" && /^[A-Z0-9_]{1,80}$/.test(rejected.code)
              ? rejected.code
              : "UNCLASSIFIED_REFUSAL";
          return {
            accepted: false,
            message: `BRIDGE_HTTP_${response.status}/${code}: The print bridge refused this print. Check physical output before trying again.`,
          };
        }
        const payload = (await response.json().catch(() => {
          throw new Error(
            "BRIDGE_INVALID_RESPONSE: Print app returned an invalid response; reconcile physical output",
          );
        })) as {
          stage: string;
          bridgeJobId: string;
          message: string;
          outcome?: string | null;
        };
        if (["BYTES_SUBMITTED", "SPOOL_ACCEPTED"].includes(payload.stage))
          return {
            accepted: true,
            bridgeJobId: payload.bridgeJobId,
            message: "Sent to the printer. Check that it printed.",
          };
        const code =
          typeof payload.outcome === "string" && /^[A-Z0-9_]{1,80}$/.test(payload.outcome)
            ? payload.outcome
            : "OUTCOME_UNCONFIRMED";
        // A local attempt may not have sent bytes, but the cloud must check any prior reservation.
        if (payload.stage === "NOT_SENT" && code.startsWith("RELEASE_"))
          return { accepted: false, message: `${code}: ${releaseUnavailableMessage}` };
        if (["NOT_SENT", "UNCERTAIN", "CANCELLED"].includes(payload.stage))
          return {
            accepted: false,
            message:
              `BRIDGE_${code}/${payload.stage}: ` +
              (payload.stage === "NOT_SENT"
                ? "Didn't reach the printer in this attempt. Check it's switched on and connected."
                : payload.stage === "CANCELLED"
                  ? "The print was cancelled."
                  : "This may not have printed. Check the printer before printing again."),
          };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return {
        accepted: false,
        message:
          "BRIDGE_RESULT_TIMEOUT: No final print outcome yet. Check whether it printed before trying again.",
      };
    };
    try {
      const result = await perform();
      if (!result.accepted) reportFailure(result.message);
      return result;
    } catch (error) {
      reportFailure(error instanceof Error ? error.message : "CLIENT_PRINT_UNCONFIRMED");
      throw error;
    }
  },
};

export function branchHasCapability(
  branch: string | undefined,
  capability: BranchCapability,
  tenantId?: string,
) {
  try {
    if (!branch || /^all(?:\s+branches)?$/i.test(branch.trim())) {
      return Object.values(getConfiguredBranchHardwareProfiles()).some(
        (profile) =>
          (!tenantId || profile.tenantId === tenantId) && profile.capabilities[capability] === true,
      );
    }
    return (
      SerametPrintService.getBranchHardwareProfile(branch, tenantId).capabilities[capability] ===
      true
    );
  } catch {
    return false;
  }
}

function findPrinterByRole(profile: BranchHardwareProfile, role: PrinterRole) {
  if (role === "KDS") return undefined;
  return profile.printers.find(
    (printer) => printer.enabled !== false && printer.roles.includes(role),
  );
}

function createJob({
  profile,
  order,
  documentType,
  resolution,
  content: rendered,
  textColumns,
  productionStation,
  kitchenTicketId,
  kitchenTicketRecordId,
  kitchenDelivery,
  amendmentType,
  duplicateKey,
}: {
  profile: BranchHardwareProfile;
  order: OrderForPrint;
  documentType: PrintDocumentType;
  resolution: RouteResolution;
  /** Ruled text, or a rendered document carrying its typeset form too. */
  content: string | PrintedDocument;
  textColumns?: number;
  productionStation?: ProductionStation;
  kitchenTicketId?: string;
  kitchenTicketRecordId?: string;
  kitchenDelivery?: KitchenTicketDelivery;
  amendmentType?: PrintJob["amendmentType"];
  duplicateKey?: string;
}): PrintJob {
  let content = typeof rendered === "string" ? rendered : rendered.content;
  const rich =
    typeof rendered === "string" || !rendered.rich
      ? undefined
      : {
          ...rendered.rich,
          typography: profile.printIdentity.receiptContact?.typography ?? defaultTypography,
        };
  const layout = profile.printIdentity.receiptContact?.templates?.[documentType as TemplateKey];
  if (
    layout &&
    kitchenDelivery !== "KDS_DISPLAY" &&
    resolution.destination !== "KDS" &&
    (layout.top.length || layout.bottom.length)
  ) {
    const customer =
      documentType === "BILL" || documentType === "RECEIPT" || documentType === "INVOICE";
    const paper =
      rich?.paper ?? (customer ? profile.templateSettings[documentType].width : undefined);
    const width =
      paper === "A4"
        ? 78
        : paper === "58mm"
          ? 32
          : paper === "80mm"
            ? (textColumns ?? 42)
            : productionTicketWidth(profile, documentType);
    const values = {
      Branch: profile.printIdentity.branchName,
      Reference:
        (documentType === "RECEIPT"
          ? order.receiptNumber
          : customer
            ? order.invoiceNumber
            : undefined) || order.orderId,
      Type: order.orderType,
      Table: order.table,
      "Requested by": order.requestedBy,
      Date: approvedDateTime(order.createdAt, profile.printIdentity.timeZone).date,
    };
    content = [
      ...textRows(layout.top, values, width),
      content,
      ...textRows(layout.bottom, values, width),
    ].join("\n");
    if (rich)
      rich.blocks = [
        ...richRows(layout.top, values),
        ...rich.blocks,
        ...richRows(layout.bottom, values),
      ];
  }
  const assignedPrinter =
    resolution.routeMode === "fallback" ? resolution.fallbackPrinter : resolution.printer;
  const isKdsTicket = resolution.destination === "KDS" || documentType === "KDS_TICKET";
  const base: PrintJob = {
    id: makeId("PJ"),
    branchId: profile.branchId,
    tenantId: profile.tenantId,
    branch: profile.branch,
    orderId: order.orderId,
    documentType,
    destination: resolution.destination,
    printerId: isKdsTicket
      ? "KDS-DISPLAY"
      : (assignedPrinter?.id ?? resolution.printer?.id ?? "UNASSIGNED"),
    createdAt: nowStamp(),
    requestedBy: order.requestedBy,
    copies: resolution.route.copies,
    status: "Queued",
    retryCount: 0,
    template: resolution.route.template,
    content,
    duplicateKey:
      duplicateKey ?? `DOCUMENT:${order.branch}:${order.orderId}:${documentType}:${makeId("DUP")}`,
  };
  return stripUndefined({
    ...base,
    fallbackPrinterId:
      resolution.routeMode === "fallback" ? resolution.fallbackPrinter?.id : undefined,
    failureReason: resolution.routeMode === "failed" ? resolution.failureReason : undefined,
    productionStation,
    kitchenTicketId,
    kitchenTicketRecordId,
    kitchenDelivery,
    amendmentType,
    rich,
  }) as PrintJob;
}

function productionDocumentType(station: ProductionStation): PrintDocumentType {
  if (station === "BAR") return "BAR_TICKET";
  if (station === "DISPATCH") return "DISPATCH_TICKET";
  return "FOOD_KOT";
}

function productionDeliveriesForMode(mode: KitchenOperatingMode): KitchenTicketDelivery[] {
  if (mode === "KDS_ONLY") return ["KDS_DISPLAY"];
  if (mode === "KDS_AND_PRINTER") return ["KDS_DISPLAY", "PRODUCTION_PRINT"];
  if (mode === "NO_DEDICATED_KITCHEN_SYSTEM") return ["POS_FRONT_PRINT"];
  return ["PRODUCTION_PRINT"];
}

function resolveFrontProductionPrinter(
  profile: BranchHardwareProfile,
  documentType: PrintDocumentType,
): RouteResolution {
  const route = profile.documentRoutes[documentType];
  const front =
    findPrinterByRole(profile, "FRONT") ??
    profile.printers.find((printer) => printer.connection !== "Offline");
  if (front?.connection === "Connected" || front?.connection === "Degraded") {
    return {
      destination: "FRONT",
      printer: front,
      routeMode: "primary",
      route,
    };
  }
  return {
    destination: "FRONT",
    ...(front ? { printer: front } : {}),
    routeMode: "failed",
    failureReason: front
      ? `${front.name} is ${front.connection.toLowerCase()}`
      : "No POS/front printer is configured",
    route,
  };
}

function groupProductionLines(lines: OrderLineForPrint[]) {
  const groups = new Map<ProductionStation, OrderLineForPrint[]>();
  lines.forEach((line) => {
    const station = line.productionStation;
    if (station === "NONE") return;
    groups.set(station, [...(groups.get(station) ?? []), line]);
  });
  return groups;
}

function renderProductionTicket(
  documentType: PrintDocumentType,
  order: OrderForPrint,
  station: ProductionStation,
  lines: OrderLineForPrint[],
  amendmentType: NonNullable<PrintJob["amendmentType"]>,
  profile: BranchHardwareProfile,
  kitchenTicketId?: string,
) {
  const width = productionTicketWidth(profile, documentType);
  const isBar = documentType === "BAR_TICKET";
  const title =
    documentType === "KDS_TICKET"
      ? "KDS ORDER"
      : isBar
        ? "BAR ORDER"
        : documentType === "DISPATCH_TICKET"
          ? "DISPATCH ORDER"
          : "KITCHEN ORDER";
  const ticketPrefix = isBar ? "BAR" : "KOT";
  const showPrices = profile.templateSettings.BILL.showKotPrices === true;
  const identity = profile.printIdentity;
  const money = (amount: number) => formatMoney(amount, identity.currency, identity.locale);
  const issued = documentDateTime(order.createdAt, identity.timeZone);
  const ticketNumber = printableTicketNumber(kitchenTicketId, order.orderId);

  // Kitchen and bar tickets print the approved KOT/BOT layout: no branding,
  // no prices, only this station's items. Dispatch and KDS keep their layouts.
  if (documentType === "FOOD_KOT" || documentType === "BAR_TICKET") {
    return renderApprovedOrderTicket(
      isBar ? "BAR" : "KITCHEN",
      order,
      lines,
      amendmentType,
      identity.timeZone,
      width === 32 ? "58mm" : "80mm",
      identity.receiptContact?.typography ?? defaultTypography,
    );
  }

  // KDS screens and tickets with prices keep the legacy layout for now.
  if (documentType !== "KDS_TICKET" && !showPrices) {
    return renderStationTicket(
      isBar ? "BAR" : documentType === "DISPATCH_TICKET" ? "DISPATCH" : "KITCHEN",
      order,
      station,
      lines,
      amendmentType,
      profile,
      ticketNumber,
      width === 32 ? "58mm" : "80mm",
    );
  }

  if (amendmentType !== "NEW") {
    return renderAmendmentTicket(
      amendmentType,
      order,
      lines,
      identity,
      width,
      ticketNumber,
      station,
      title,
    );
  }

  return joinThermalSections([
    ...wrap(`${title} ${ticketPrefix} ${ticketNumber}`, width),
    rule(width),
    ...compactDetails(
      [
        ["Order", cleanOrderId(order.orderId)],
        ["Type", order.orderType],
        ["Table", order.table],
        ["Date", `${issued.date} ${issued.time}`],
        ["STATION", station],
        ["Branch", identity.branchName],
        ["Server", order.waiter && order.waiter !== order.requestedBy ? order.waiter : undefined],
        ["Requested by", order.requestedBy],
        [
          "Route",
          profile.kitchenMode === "NO_DEDICATED_KITCHEN_SYSTEM" ? "POS front printer" : undefined,
        ],
      ],
      width,
    ),
    thermalItems(lines, width, showPrices, money, true),
    boxedNote("SPECIAL REQUEST", order.kitchenNote, width),
  ]);
}

/** Date and time as the approved documents print them, in the branch's time zone. */
export function approvedDateTime(value: string, timeZone = localTimeZone) {
  const parsed = new Date(value);
  const at = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  let zone = timeZone;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
  } catch {
    zone = localTimeZone;
  }
  const part = (options: Intl.DateTimeFormatOptions, locale: string) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: zone }).formatToParts(at);
  const dateParts = part({ day: "2-digit", month: "short", year: "numeric" }, "en-GB");
  const pick = (parts: Intl.DateTimeFormatPart[], type: string) =>
    parts.find((p) => p.type === type)?.value ?? "";
  const timeParts = part({ hour: "numeric", minute: "2-digit", hour12: true }, "en-US");
  return {
    date: `${pick(dateParts, "day")} ${pick(dateParts, "month")} ${pick(dateParts, "year")}`,
    time: `${pick(timeParts, "hour")}:${pick(timeParts, "minute")} ${pick(timeParts, "dayPeriod").toUpperCase()}`,
  };
}

/**
 * Who the ticket is for: the customer's name or the marketplace, as the POS
 * recorded it. Generic defaults print as the approved "Walk-in".
 */
export function ticketCustomer(order: Pick<OrderForPrint, "customer" | "table">) {
  const name = order.customer?.trim();
  if (!name || name === "-" || /^walk[\s-]?in(\s+customer)?$/i.test(name)) return "Walk-in";
  if (order.table && name.toLowerCase() === `table ${order.table}`.toLowerCase()) return "Dine-in";
  return name;
}

/** "Fri 1 Jan, 6:00 PM - 6:30 PM", in the branch's time. */
function scheduledSlot(slot: { from: string; until?: string }, timeZone: string) {
  const show = (value: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(new Date(value));
  const time = { hour: "numeric", minute: "2-digit" } as const;
  return (
    `${show(slot.from, { weekday: "short", month: "short", day: "numeric" })}, ${show(slot.from, time)}` +
    (slot.until ? ` - ${show(slot.until, time)}` : "")
  );
}

function renderApprovedOrderTicket(
  station: "KITCHEN" | "BAR",
  order: OrderForPrint,
  lines: OrderLineForPrint[],
  amendmentType: NonNullable<PrintJob["amendmentType"]>,
  timeZone: string,
  paper: "58mm" | "80mm",
  typography: PrintTypography,
) {
  const issued = approvedDateTime(order.createdAt, timeZone);
  const set = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed && trimmed !== "-" ? trimmed : undefined;
  };
  const voided = amendmentType === "VOID";
  return renderOrderTicket(
    {
      station,
      status: amendmentType,
      orderNumber: cleanOrderId(order.orderId),
      orderType: set(order.orderType),
      date: issued.date,
      time: issued.time,
      ...(order.scheduledFor ? { scheduledFor: scheduledSlot(order.scheduledFor, timeZone) } : {}),
      customer: ticketCustomer(order),
      ...(set(order.table) ? { table: set(order.table) } : {}),
      lines: lines.map((line) => ({
        name: line.name,
        quantity: line.quantity,
        modifiers: line.modifiers ?? [],
        ...(set(line.itemNote) ? { note: set(line.itemNote) } : {}),
      })),
      ...(set(order.kitchenNote) ? { generalInstructions: set(order.kitchenNote) } : {}),
      requestedBy: (voided ? set(order.voidedBy) : undefined) ?? set(order.requestedBy) ?? "-",
      ...(voided && set(order.voidReason) ? { voidReason: set(order.voidReason) } : {}),
      ...(voided && set(order.voidApprovedBy) ? { voidApprovedBy: set(order.voidApprovedBy) } : {}),
    },
    { paper, typography },
  );
}

/**
 * With tax inside the prices, the printed subtotal is what the item lines above it add up to, so
 * the guest can check it; the tax is then shown as included, not added. The till records the
 * subtotal without tax, which would disagree with the lines.
 */
function withLineSubtotal(order: OrderForPrint): OrderForPrint & { taxInPrices: boolean } {
  const cents = (value: number | undefined) => Math.round((value ?? 0) * 100);
  const lines = order.lines.reduce((sum, line) => sum + cents(line.unitPrice * line.quantity), 0);
  const taxInPrices =
    cents(order.tax) > 0 &&
    lines + cents(order.serviceCharge) + cents(order.deliveryCharge) - cents(order.discount) ===
      cents(order.total);
  return { ...order, ...(taxInPrices ? { subtotal: lines / 100 } : {}), taxInPrices };
}

/**
 * Bill, invoice and receipt on the approved thermal layouts, printing the
 * till's own settled figures: nothing is recalculated here.
 */
function renderApprovedCustomerDocument(
  documentType: "BILL" | "RECEIPT" | "INVOICE",
  recorded: OrderForPrint,
  template: PrintTemplateSettings,
  profile: BranchHardwareProfile,
  paper: "58mm" | "80mm",
  textColumns?: number,
) {
  const order = withLineSubtotal(recorded);
  const identity = profile.printIdentity;
  const set = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed && trimmed !== "-" ? trimmed : undefined;
  };
  const brand = /^seramet(?:\s+(?:lite|pos))?$/i.test(identity.receiptBrand.trim())
    ? identity.businessName
    : identity.receiptBrand;
  const business = {
    name: set(brand) ?? identity.businessName,
    address: set(identity.receiptContact?.location) ?? set(identity.address),
    socials: identity.receiptContact?.socials,
    phone: set(identity.receiptContact?.phone) ?? set(identity.phone),
    ...(identity.payTo?.length ? { payTo: identity.payTo } : {}),
  };
  const issued = approvedDateTime(order.createdAt, identity.timeZone);
  const lines = order.lines.map((line) => ({
    name: line.name,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    modifiers: line.modifiers ?? [],
  }));
  const delivery = order.deliveryCharge ?? 0;
  const service = order.serviceCharge ?? 0;
  const discount = order.discount ?? 0;
  // The VAT row prints when tax was charged, or when the branch has a VAT rule
  // configured (a zero-rated branch prints "VAT (0%) 0.00", as in the approved
  // design). A business with no VAT configured gets no VAT row: a rate is never
  // invented. The rate comes from the configured rule; with no single
  // configured rate it prints as "VAT". Whether VAT was added on top or is
  // inside the prices follows from the recorded figures. The amount is always
  // the recorded tax.
  const cents = (value: number) => Math.round(value * 100);
  const exclusive =
    cents(order.subtotal) +
      cents(service) +
      cents(delivery) -
      cents(discount) +
      cents(order.tax) ===
    cents(order.total);
  const configuredRates = (order.taxRatesBps ?? []).filter(Number.isFinite);
  const showVat = template.showTax && (cents(order.tax) !== 0 || configuredRates.length > 0);
  const vatLabel = (() => {
    if (cents(order.tax) === 0)
      return configuredRates.every((rate) => rate === 0) ? "VAT (0%)" : "VAT";
    const rates = [...new Set(configuredRates.filter((r) => r > 0))];
    const rate =
      rates.length === 1 ? `${Number((rates[0]! / 100).toFixed(2)).toString()}%` : undefined;
    if (exclusive) return rate ? `VAT (${rate})` : "VAT";
    return rate ? `VAT (${rate} incl.)` : "VAT (incl.)";
  })();
  // With VAT inside the prices, the guest also sees the total without it.
  const totalExclVat =
    showVat && !exclusive && cents(order.tax) > 0 && recorded.subtotal === order.subtotal
      ? (cents(order.total) - cents(order.tax)) / 100
      : undefined;
  const totals = {
    subtotal: order.subtotal,
    ...(showVat ? { vat: order.tax, vatLabel } : {}),
    ...(delivery ? { deliveryCharge: delivery } : {}),
    ...(service ? { serviceCharge: service } : {}),
    ...(discount ? { discount } : {}),
    total: order.total,
    ...(totalExclVat !== undefined ? { totalExclVat } : {}),
  };
  const ctx = { paper, currency: identity.currency ?? activeCurrency(), textColumns } as const;
  const customer = ticketCustomer(order);
  const table = set(order.table);
  // Order details from the till's records. Stand-ins that adapters use when a
  // record has no value ("Branch Operator", "Configured channel") never print.
  const real = (value: string | undefined) => {
    const v = set(value);
    return v && !/^(branch operator|configured channel)$/i.test(v) ? v : undefined;
  };
  const orderNumber = set(order.orderId?.replace(/^#/, ""));
  const cashier = template.showCashier ? real(order.cashier) : undefined;
  const servedBy = real(order.waiter);
  const orderDetails = {
    ...(orderNumber && orderNumber !== order.invoiceNumber && orderNumber !== order.receiptNumber
      ? { orderNumber }
      : {}),
    ...(real(order.orderType) ? { orderType: real(order.orderType) } : {}),
    ...(servedBy && servedBy !== cashier ? { servedBy } : {}),
    ...(cashier ? { cashier } : {}),
  };
  const footer = set(template.footerMessage) ?? set(identity.footerMessage);

  if (documentType === "RECEIPT") {
    const payments = (
      order.paymentBreakdown?.length
        ? order.paymentBreakdown
        : [
            {
              method: order.paymentMethod ?? "Recorded",
              amount: order.paid ?? order.total,
              reference: order.paymentReference,
            },
          ]
    ).map((payment) => ({
      method: payment.method,
      amount: payment.amount,
      // Cash has no outside reference; the till's internal id means nothing to the guest.
      ...(payment.reference &&
      !/^cash$/i.test(payment.method.trim()) &&
      !/^CASH-/i.test(payment.reference)
        ? { reference: payment.reference }
        : {}),
    }));
    // Cash is recorded at the amount applied; print what was handed over.
    const cash = payments.map((p) => /^cash$/i.test(p.method.trim())).lastIndexOf(true);
    if (cash >= 0 && (order.change ?? 0) > 0)
      payments[cash] = { ...payments[cash]!, amount: payments[cash]!.amount + order.change! };
    const applied =
      order.paid ??
      payments.reduce((total, payment) => total + payment.amount, 0) - (order.change ?? 0);
    return renderApprovedReceipt(
      {
        business,
        receiptNumber: order.receiptNumber ?? `RCPT ${cleanOrderId(order.orderId)}`,
        date: issued.date,
        time: issued.time,
        customer,
        ...(table ? { table } : {}),
        order: orderDetails,
        ...(footer ? { footer } : {}),
        lines,
        totals,
        payments,
        ...(order.change ? { change: order.change } : {}),
        paid: applied,
        ...(order.loyaltySummary ? { loyalty: order.loyaltySummary } : {}),
        ...(order.etims ? { etims: order.etims } : {}),
      },
      ctx,
    );
  }

  const till = set(order.tillNumber) ?? set(identity.tillNumber);
  const bank = [identity.bankName, identity.bankAccountName, identity.bankAccountNumber]
    .map(set)
    .filter((value): value is string => Boolean(value));
  // Instructions that only repeat the till, or the M-Pesa details below the total, are dropped.
  const headerNumbers = (identity.payTo ?? []).flatMap(
    (line) => line.match(/\d[\d ]{3,}\d/g) ?? [],
  );
  const instructions = identity.paymentInstructions.filter(
    (line) =>
      set(line) &&
      !(till && line.includes(till)) &&
      !headerNumbers.some((number) => line.includes(number)),
  );
  const deliverTo = (order.deliveryDetails ?? [])
    .map((detail) =>
      [detail.recipientName, detail.phone, detail.address, detail.doorNumber]
        .map((value) => set(value))
        .filter(Boolean)
        .join(", "),
    )
    .filter(Boolean)
    .join("; ");
  return renderApprovedInvoice(
    {
      business,
      invoiceNumber: order.invoiceNumber ?? `INV ${cleanOrderId(order.orderId)}`,
      date: issued.date,
      time: issued.time,
      customer,
      ...(table ? { table } : {}),
      ...(deliverTo ? { deliverTo } : {}),
      order: orderDetails,
      ...(footer ? { footer } : {}),
      lines,
      totals,
      paid: order.paid ?? 0,
      // The scan-to-pay QR is the one Safaricom issued for this bill (see
      // server/print-payment-qr.ts); without it the till prints alone and says so.
      ...(till
        ? {
            mpesa: {
              till,
              ...(order.mpesaQrModules?.length ? { qrModules: order.mpesaQrModules } : {}),
            },
          }
        : {}),
      paymentInstructions: till
        ? instructions
        : [...(bank.length ? [bank.join(", ")] : []), ...instructions],
    },
    ctx,
    documentType === "BILL" ? "BILL" : "TAX_INVOICE",
  );
}

/** Kitchen and bar tickets on the shared table templates. */
function renderStationTicket(
  kind: "KITCHEN" | "BAR" | "DISPATCH",
  order: OrderForPrint,
  station: ProductionStation,
  lines: OrderLineForPrint[],
  amendmentType: NonNullable<PrintJob["amendmentType"]>,
  profile: BranchHardwareProfile,
  ticketNumber: string,
  paper: "58mm" | "80mm",
) {
  const identity = profile.printIdentity;
  const set = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed && trimmed !== "-" ? trimmed : undefined;
  };
  const issued = documentDateTime(order.createdAt, identity.timeZone);
  const at = `${issued.date} ${issued.time}`;
  const orderNumber = cleanOrderId(order.orderId);
  const table = set(order.table);
  const server = set(order.waiter);
  const note = set(order.kitchenNote);
  const branch = set(identity.branchName);
  const ctx = { paper };
  const items = lines.map((line) => ({
    name: line.name,
    quantity: line.quantity,
    modifiers: line.modifiers ?? [],
    ...(line.itemNote ? { note: line.itemNote } : {}),
  }));

  if (amendmentType === "VOID") {
    const voidedBy = set(order.voidedBy) ?? order.requestedBy;
    const reason = set(order.voidReason);
    const approvedBy = set(order.voidApprovedBy);
    return renderVoidTemplate(
      {
        station: kind,
        voidNumber: ticketNumber,
        orderNumber,
        ...(table ? { table } : {}),
        at,
        lines: items,
        ...(reason ? { reason } : {}),
        requestedBy: voidedBy,
        ...(approvedBy ? { authorisedBy: approvedBy } : {}),
      },
      ctx,
    ).content;
  }

  if (amendmentType === "ADDITION") {
    return renderOrderChangeTemplate(
      {
        station: kind,
        ticketNumber,
        orderNumber,
        ...(table ? { table } : {}),
        ...(server ? { server } : {}),
        stationName: station,
        ...(branch ? { branch } : {}),
        at,
        changes: items.map((item) => ({ action: "ADD" as const, item: item.name, ...item })),
        ...(note ? { note } : {}),
      },
      ctx,
    ).content;
  }

  // A reprint's createdAt is the reprint request, so re-rendering stays reproducible.
  const reprint = amendmentType === "REPRINT";
  const sentBy =
    !reprint && order.requestedBy !== order.waiter ? set(order.requestedBy) : undefined;
  return renderStationTicketTemplate(
    {
      station: kind,
      ticketNumber,
      orderNumber,
      orderType: order.orderType,
      ...(table ? { table } : {}),
      ...(server ? { server } : {}),
      stationName: station,
      ...(branch ? { branch } : {}),
      ...(sentBy ? { sentBy } : {}),
      ...(profile.kitchenMode === "NO_DEDICATED_KITCHEN_SYSTEM"
        ? { via: "POS front printer" }
        : {}),
      printedAt: at,
      lines: items,
      ...(note ? { note } : {}),
    },
    reprint ? { ...ctx, copy: { at, by: order.requestedBy } } : ctx,
  ).content;
}

function renderCustomerDocument(
  documentType: "BILL" | "RECEIPT" | "INVOICE",
  order: OrderForPrint,
  template: PrintTemplateSettings,
  profile: BranchHardwareProfile,
  textColumns?: number,
) {
  // The shared templates print two-decimal amounts; other currencies keep the
  // legacy layout until the templates format by currency.
  const currency = profile.printIdentity.currency ?? activeCurrency();
  if (minorDigits(currency) === 2) {
    // Thermal paper prints the approved invoice and receipt; A4 keeps the tax invoice.
    if (template.width !== "A4")
      return renderApprovedCustomerDocument(
        documentType,
        order,
        template,
        profile,
        template.width,
        textColumns,
      );
    return renderTableDocument(documentType, order, template, profile, template.width);
  }
  if (template.width === "A4") {
    return renderA4Invoice(order, template, profile);
  }

  const width = template.width === "58mm" ? 32 : (textColumns ?? 42);
  const title = documentType === "INVOICE" ? "TAX INVOICE" : documentType;
  const identity = profile.printIdentity;
  const money = (amount: number) => formatMoney(amount, identity.currency, identity.locale);
  const documentNumber =
    documentType !== "RECEIPT"
      ? (order.invoiceNumber ?? `INV ${cleanOrderId(order.orderId)}`)
      : (order.receiptNumber ?? `RCP ${cleanOrderId(order.orderId)}`);
  const issued = documentDateTime(order.createdAt, identity.timeZone);
  const paymentRows =
    documentType === "RECEIPT" || (documentType === "INVOICE" && (order.paid ?? 0) > 0)
      ? renderPaymentRows(order, width, money)
      : [];
  const loyaltyRows = documentType === "RECEIPT" ? renderLoyaltyRows(order, width) : [];
  const settlementBanner =
    documentType === "BILL" || (documentType === "INVOICE" && (order.paid ?? 0) < order.total)
      ? centeredLines("PAYMENT PENDING", width).join("\n")
      : "";
  const qrBlock =
    documentType !== "RECEIPT" ? [boxedPaymentPrompt(identity.paymentInstructions, width)] : [];
  const footer = documentType !== "RECEIPT" ? template.footerMessage : identity.footerMessage;

  return joinThermalSections([
    ...thermalHeader(identity, width, template.showBranch, true),
    rule(width),
    ...centeredLines(title, width),
    ...(documentType === "RECEIPT" ? centeredLines("PAID", width) : []),
    ...compactDetails(
      [
        [
          documentType === "BILL" ? "Bill" : documentType === "INVOICE" ? "Invoice" : "Receipt",
          documentNumber,
        ],
        ["Order", order.orderId],
        ["Date", `${issued.date} ${issued.time}`],
        ["Table", order.table],
        ["Type", order.orderType],
        [
          documentType === "BILL" ? "Server" : "Cashier",
          template.showCashier ? order.cashier : undefined,
        ],
        ["Customer", template.showCustomer ? order.customer : undefined],
        ["Phone", template.showCustomer ? order.customerPhone : undefined],
        ["Email", template.showCustomer ? order.customerEmail : undefined],
      ],
      width,
    ),
    thermalItems(order.lines, width, true, money, false, documentType === "INVOICE"),
    thermalTotals(order, template, width, money),
    ...(identity.payTo ?? []).flatMap((line) => wrap(line, width)),
    settlementBanner,
    ...paymentRows,
    ...loyaltyRows,
    ...qrBlock,
    rule(width),
    ...footer.split("\n").flatMap((line) => centeredLines(line, width)),
  ]);
}

/**
 * Bill, receipt and invoice on the shared table templates, printing the till's
 * settled totals. A4 paper always prints the invoice layout.
 */
function renderTableDocument(
  documentType: "BILL" | "RECEIPT" | "INVOICE",
  recorded: OrderForPrint,
  template: PrintTemplateSettings,
  profile: BranchHardwareProfile,
  paper: "58mm" | "80mm" | "A4",
) {
  const order = withLineSubtotal(recorded);
  const identity = profile.printIdentity;
  const set = (value: string | undefined) => {
    const trimmed = value?.trim();
    return trimmed && trimmed !== "-" ? trimmed : undefined;
  };
  const brand = /^seramet(?:\s+(?:lite|pos))?$/i.test(identity.receiptBrand.trim())
    ? identity.businessName
    : identity.receiptBrand;
  const business = {
    name: brand,
    branch: [
      identity.businessName !== brand ? set(identity.businessName) : undefined,
      template.showBranch ? set(identity.branchName) : undefined,
    ]
      .filter(Boolean)
      .join(", "),
    address: set(identity.receiptContact?.location) ?? set(identity.address),
    socials: identity.receiptContact?.socials,
    phone: set(identity.receiptContact?.phone) ?? set(identity.phone),
    email: set(identity.email),
    taxPin: set(identity.pin),
  };
  const issued = documentDateTime(order.createdAt, identity.timeZone);
  const lines = order.lines.map((line) => ({
    name: line.name,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    modifiers: line.modifiers ?? [],
    ...(line.itemNote ? { note: line.itemNote } : {}),
  }));
  const tax = order.tax !== 0 && template.showTax ? order.tax : undefined;
  const totals = {
    subtotal: order.subtotal,
    deliveryCharge: order.deliveryCharge ?? 0,
    serviceCharge: order.serviceCharge ?? 0,
    discount: order.discount ?? 0,
    ...(tax !== undefined ? { vat: tax, vatIncluded: order.taxInPrices } : {}),
    levies: [],
    total: order.total,
  };
  const common = {
    deliveryDetails: order.deliveryDetails,
    business,
    tax: { vatRegistered: tax !== undefined, pricesIncludeVat: order.taxInPrices },
    orderNumber: cleanOrderId(order.orderId),
    orderType: order.orderType,
    ...(set(order.table) ? { table: set(order.table) } : {}),
    ...(template.showCashier && set(order.cashier) ? { cashier: set(order.cashier) } : {}),
    ...(template.showCustomer
      ? {
          customer: {
            ...(set(order.customer) ? { name: set(order.customer) } : {}),
            ...(set(order.customerPhone) ? { phone: set(order.customerPhone) } : {}),
            ...(set(order.customerEmail) ? { email: set(order.customerEmail) } : {}),
          },
        }
      : {}),
    issuedAt: `${issued.date} ${issued.time}`,
    lines,
    totals,
  };
  const ctx = { paper, currency: identity.currency ?? activeCurrency() };
  const till = set(order.tillNumber) ?? set(identity.tillNumber);
  const bankDetails = [identity.bankName, identity.bankAccountName, identity.bankAccountNumber]
    .map(set)
    .filter((value): value is string => Boolean(value));
  // Instructions that only repeat the till or bank details printed above are dropped.
  const extraInstructions = (shown: string[]) =>
    identity.paymentInstructions.filter(
      (line) => set(line) && !shown.some((value) => line.includes(value)),
    );
  const payments = (
    order.paymentBreakdown?.length
      ? order.paymentBreakdown
      : [
          {
            method: order.paymentMethod ?? "Recorded",
            amount: order.paid ?? order.total,
            reference: order.paymentReference,
          },
        ]
  ).map((payment) => ({
    method: payment.method,
    amount: payment.amount,
    // Cash has no outside reference: what the till records is an internal id
    // that means nothing to the guest and costs a line.
    ...(payment.reference &&
    !/^cash$/i.test(payment.method.trim()) &&
    !/^CASH-/i.test(payment.reference)
      ? { reference: payment.reference }
      : {}),
  }));
  // Cash is recorded at the amount applied to the bill, with change kept apart.
  // Print what the guest handed over, so the receipt shows the change returned.
  const cash = payments.map((payment) => /^cash$/i.test(payment.method.trim())).lastIndexOf(true);
  if (documentType === "RECEIPT" && cash >= 0 && (order.change ?? 0) > 0)
    payments[cash] = { ...payments[cash]!, amount: payments[cash]!.amount + order.change! };

  if (documentType === "INVOICE" || paper === "A4") {
    const paid = order.paid ?? 0;
    const bank = [set(identity.bankName), set(identity.bankAccountName)].filter(Boolean).join(", ");
    const bankAccount = set(identity.bankAccountNumber);
    const contact = [set(order.customerPhone), set(order.customerEmail)]
      .filter(Boolean)
      .join(" / ");
    return renderTaxInvoice(
      {
        ...common,
        payTo: identity.payTo,
        // The title follows whether tax was charged, not whether the tax line is shown.
        tax: { vatRegistered: order.tax !== 0, pricesIncludeVat: false },
        client: {
          name: set(order.customer) ?? "Walk-in customer",
          ...(contact ? { contact } : {}),
        },
        invoiceNumber: order.invoiceNumber ?? `INV ${cleanOrderId(order.orderId)}`,
        issueDate: common.issuedAt,
        ...(paid !== 0 ? { paidToDate: paid, payments } : {}),
        ...(till || bank
          ? {
              payment: {
                ...(till && !identity.payTo?.length ? { till, account: "" } : {}),
                ...(bank ? { bank } : {}),
                ...(bankAccount ? { bankAccount } : {}),
              },
            }
          : {}),
        paymentInstructions: extraInstructions([...(till ? [till] : []), ...bankDetails]),
        footerMessage: template.footerMessage,
      },
      ctx,
    ).content;
  }

  if (documentType === "BILL") {
    return renderCustomerBill(
      {
        ...common,
        billNumber: order.invoiceNumber ?? `INV ${cleanOrderId(order.orderId)}`,
        ...(set(order.waiter) ? { server: set(order.waiter) } : {}),
        // Buy Goods tills take no account number.
        ...(till ? { payment: { till, account: "" } } : {}),
        paymentInstructions: extraInstructions(till ? [till] : []),
        footerMessage: template.footerMessage,
      },
      ctx,
    ).content;
  }

  const loyalty = order.loyaltySummary;
  return renderSalesReceipt(
    {
      ...common,
      receiptNumber: order.receiptNumber ?? `RCP ${cleanOrderId(order.orderId)}`,
      ...(order.invoiceNumber ? { billNumber: order.invoiceNumber } : {}),
      ...(set(order.waiter) && order.waiter !== order.cashier ? { server: set(order.waiter) } : {}),
      payments,
      ...(loyalty ? { loyalty } : {}),
      footerMessage: identity.footerMessage,
    },
    ctx,
  ).content;
}

function renderA4Invoice(
  order: OrderForPrint,
  template: PrintTemplateSettings,
  profile: BranchHardwareProfile,
) {
  const width = 78;
  const identity = profile.printIdentity;
  const money = (amount: number) => formatMoney(amount, identity.currency, identity.locale);
  const invoiceNumber = order.invoiceNumber ?? `INV ${cleanOrderId(order.orderId)}`;
  const issued = documentDateTime(order.createdAt, identity.timeZone);
  return joinThermalSections([
    ...thermalHeader(identity, width, true, true),
    thermalBox("TAX INVOICE", [invoiceNumber], width),
    thermalBox(
      "BILL TO / SERVICE INFO",
      [
        order.customer ?? "Walk-in Customer",
        order.customerEmail ?? "",
        order.customerPhone ?? "",
        `Order: ${order.orderId}`,
        `Date: ${issued.date} ${issued.time}`,
        `Mode: ${order.orderType}${order.table ? ` / Table: ${order.table}` : ""}`,
        ...(template.showCashier ? [`Cashier: ${order.cashier}`] : []),
      ],
      width,
    ),
    thermalItems(order.lines, width, true, money, false, true),
    thermalTotals(order, template, width, money),
    ...(identity.payTo ?? []).flatMap((line) => wrap(line, width)),
    thermalBox("PAYMENT INFORMATION", identity.paymentInstructions, width),
    ...centeredLines("THANK YOU", width),
    ...centeredLines("Authorised Signatory", width),
    ...centeredLines(template.footerMessage, width),
  ]);
}

function renderAmendmentTicket(
  amendmentType: NonNullable<PrintJob["amendmentType"]>,
  order: OrderForPrint,
  lines: OrderLineForPrint[],
  identity: BranchPrintIdentity,
  width: number,
  ticketNumber?: string,
  station?: ProductionStation,
  title = "KITCHEN ORDER",
) {
  const issued = documentDateTime(order.createdAt, identity.timeZone);
  const header =
    amendmentType === "VOID"
      ? "*** CANCEL ITEM ***"
      : amendmentType === "REPRINT"
        ? "*** REPRINT ***"
        : "*** ADDITION ***";
  return joinThermalSections([
    ...wrap(
      `${title} ${title === "BAR ORDER" ? "BAR" : "KOT"} ${ticketNumber ?? cleanOrderId(order.orderId)}`,
      width,
    ),
    header,
    rule(width),
    ...compactDetails(
      [
        ["Order", cleanOrderId(order.orderId)],
        ["Type", order.orderType],
        ["Table", order.table],
        ["Date", `${issued.date} ${issued.time}`],
        ["STATION", station],
        ["Branch", identity.branchName],
        [amendmentType === "REPRINT" ? "Reprinted by" : "Requested by", order.requestedBy],
      ],
      width,
    ),
    thermalItems(lines, width, false, formatMoney, true),
    boxedNote("SPECIAL REQUEST", order.kitchenNote, width),
    // Missing void details print as blanks to fill by hand, never as made-up text.
    ...(amendmentType === "VOID"
      ? [
          ["Reason", order.voidReason],
          ["Cancelled by", order.voidedBy ?? order.requestedBy],
          ["Approved by", order.voidApprovedBy],
        ].flatMap(([label, value]) =>
          value?.trim()
            ? compactDetails([[label!, value]], width)
            : [`${label!.padEnd(7)}: ${"_".repeat(Math.max(4, width - 14))}`],
        )
      : []),
  ]);
}

function boxedPaymentPrompt(paymentInstructions: string[], width: number) {
  const innerWidth = Math.max(10, width - 4);
  const instructions = paymentInstructions.filter((line) => line.trim() && line.trim() !== "-");
  if (!instructions.length) return "";
  return [
    boxLine(width),
    `| ${"PAYMENT OPTIONS".padEnd(innerWidth)} |`,
    ...instructions.flatMap((instruction) =>
      wrap(instruction, innerWidth).map((line) => `| ${line.padEnd(innerWidth)} |`),
    ),
    boxLine(width),
  ].join("\n");
}

function productionTicketWidth(profile: BranchHardwareProfile, documentType: PrintDocumentType) {
  if (documentType === "KDS_TICKET") return 42;
  const template = profile.documentRoutes[documentType]?.template ?? "";
  return template.includes("58mm") || template.includes("single-printer") ? 32 : 42;
}

function printableTicketNumber(kitchenTicketId: string | undefined, orderId: string) {
  if (orderId.startsWith("#")) return orderId;
  const source = kitchenTicketId ?? orderId;
  const digits = source.replace(/\D/g, "");
  if (digits) return `#${digits.slice(-5).padStart(5, "0")}`;
  return cleanOrderId(orderId);
}

function centeredLines(text: string, width: number) {
  if (!text.trim()) return [];
  return wrap(text, width).map((line) => " ".repeat(Math.floor((width - line.length) / 2)) + line);
}

function compactDetails(entries: Array<[string, string | undefined]>, width: number) {
  return entries
    .filter(([, value]) => value?.trim() && value.trim() !== "-")
    .flatMap(([label, value]) => {
      const prefix = `${label.padEnd(7)}: `;
      return wrap(value!, width - prefix.length).map(
        (line, index) => `${index === 0 ? prefix : " ".repeat(prefix.length)}${line}`,
      );
    });
}

function thermalHeader(
  identity: BranchPrintIdentity,
  width: number,
  branch: boolean,
  pin: boolean,
  contact = true,
) {
  const brand = /^seramet(?:\s+(?:lite|pos))?$/i.test(identity.receiptBrand.trim())
    ? identity.businessName
    : identity.receiptBrand;
  const lines = [
    brand,
    identity.businessName !== brand ? identity.businessName : "",
    branch ? identity.branchName : "",
    contact ? identity.receiptContact?.location || identity.address : "",
    contact &&
    (identity.receiptContact?.phone || identity.phone.trim()) &&
    (identity.receiptContact?.phone || identity.phone.trim()) !== "-"
      ? `Tel: ${identity.receiptContact?.phone || identity.phone}`
      : "",
    ...(contact ? (identity.receiptContact?.socials ?? []) : []),
    contact ? identity.email : "",
    pin && identity.pin.trim() && identity.pin.trim() !== "-" ? `PIN: ${identity.pin}` : "",
  ];
  return lines.filter((line) => line.trim() !== "-").flatMap((line) => centeredLines(line, width));
}

function thermalBox(title: string, lines: string[], width: number) {
  const cell = (line: string) => `| ${line.padEnd(width - 4)} |`;
  const centered = [
    "BILL",
    "RECEIPT",
    "INVOICE",
    "TAX INVOICE",
    "KITCHEN ORDER",
    "BAR ORDER",
    "KDS ORDER",
    "DUPLICATE COPY",
    "PAID",
    "SPECIAL REQUEST",
  ].includes(title);
  return [
    boxLine(width),
    ...(title
      ? (centered ? centeredLines(title, width - 4) : wrap(title, width - 4)).map(cell)
      : []),
    ...(title && lines.some(Boolean) ? [boxLine(width)] : []),
    ...lines.filter(Boolean).flatMap((line) => wrap(line, width - 4).map(cell)),
    boxLine(width),
  ].join("\n");
}

function tableRule(columns: number[]) {
  return `+${columns.map((width) => "-".repeat(width)).join("+")}+`;
}

function joinThermalSections(sections: string[]) {
  const lines: string[] = [];
  for (const line of sections.filter(Boolean).join("\n").split("\n")) {
    if (/^\+[+\-=]+\+$/.test(line) && lines.at(-1) === line) continue;
    lines.push(line);
  }
  return lines.join("\n");
}

function tableCells(cells: string[], columns: number[], right: number[] = []) {
  const wrapped = cells.map((cell, index) => wrap(cell, columns[index]));
  return Array.from(
    { length: Math.max(...wrapped.map((lines) => lines.length)) },
    (_, line) =>
      `|${columns
        .map((width, index) => {
          const value = wrapped[index][line] ?? "";
          return right.includes(index) ? value.padStart(width) : value.padEnd(width);
        })
        .join("|")}|`,
  );
}

function thermalItems(
  lines: OrderLineForPrint[],
  width: number,
  prices: boolean,
  money: (amount: number) => string,
  production = false,
  unitPrices = false,
) {
  const amountWidth = width === 32 ? 10 : 12;
  const columns = prices ? [3, width - amountWidth - 7, amountWidth] : [3, width - 6];
  const border = tableRule(columns);
  const rows = [
    border,
    ...tableCells(
      prices ? ["QTY", "ITEM", width === 32 ? "AMT" : "AMOUNT"] : ["QTY", "ITEM"],
      columns,
    ),
    border,
  ];
  for (const [index, line] of lines.entries()) {
    const amount = prices ? money(line.quantity * line.unitPrice) : "";
    const name = production ? line.name.toUpperCase() : line.name;
    rows.push(
      ...tableCells(
        prices
          ? [String(line.quantity), name, amount.length <= amountWidth ? amount : ""]
          : [String(line.quantity), name],
        columns,
        prices ? [0, 2] : [0],
      ),
    );
    if (prices && amount.length > amountWidth)
      rows.push(
        ...wrap(`Amount: ${amount}`, width - 4).map((text) => `| ${text.padEnd(width - 4)} |`),
      );
    const details = [
      ...(unitPrices ? [`Unit: ${money(line.unitPrice)}`] : []),
      ...(line.modifiers ?? []).map((item) => `- ${production ? item.toUpperCase() : item}`),
      ...(line.itemNote
        ? [`Note: ${production ? line.itemNote.toUpperCase() : line.itemNote}`]
        : []),
    ];
    // Details span the table interior, preserving indentation without squeezing
    // instructions into the narrow description column.
    for (const detail of details)
      rows.push(...wrap(detail, width - 6).map((text) => `|   ${text.padEnd(width - 6)} |`));
    if (production || index === lines.length - 1) rows.push(border);
  }
  return rows.join("\n");
}

function thermalTotals(
  order: OrderForPrint,
  template: PrintTemplateSettings,
  width: number,
  money: (amount: number) => string,
) {
  const columns = [width - 17, 14];
  const values: Array<[string, number]> = [
    ["SUBTOTAL", order.subtotal],
    ...(template.showTax ? [["TAX", order.tax] as [string, number]] : []),
    ...(order.serviceCharge ? [["SERVICE", order.serviceCharge] as [string, number]] : []),
    ...(order.discount ? [["DISCOUNT", order.discount] as [string, number]] : []),
  ];
  return [
    tableRule(columns),
    ...values.flatMap(([label, amount]) => tableCells([label, money(amount)], columns, [1])),
    tableRule(columns),
    ...tableCells(["TOTAL", money(order.total)], columns, [1]),
    tableRule(columns).replace(/-/g, "="),
  ].join("\n");
}

function renderPaymentRows(
  order: OrderForPrint,
  width: number,
  money: (amount: number) => string = formatMoney,
) {
  const breakdown = order.paymentBreakdown?.length
    ? order.paymentBreakdown
    : [
        {
          method: order.paymentMethod ?? "Recorded",
          amount: order.paid ?? order.total,
          reference: order.paymentReference,
        },
      ];

  return [
    thermalBox(
      "",
      [
        `Paid: ${money(order.paid ?? order.total)}`,
        ...(order.change ? [`Change: ${money(order.change)}`] : []),
        ...breakdown.flatMap((payment) => [
          `${payment.method.toUpperCase()} ${money(payment.amount)}`,
          ...(payment.reference ? [`Ref: ${payment.reference}`] : []),
        ]),
      ],
      width,
    ),
  ];
}

function renderLoyaltyRows(order: OrderForPrint, width: number) {
  const summary = order.loyaltySummary;
  if (!summary) return [];
  return [
    dotted(width),
    summary.memberCode ? row("MEMBER", summary.memberCode, width) : "",
    summary.tier ? row("TIER", summary.tier, width) : "",
    summary.pointsEarned !== undefined
      ? row("POINTS EARNED", summary.pointsEarned.toLocaleString(), width)
      : "",
    summary.pointsBalance !== undefined
      ? row("POINTS BALANCE", summary.pointsBalance.toLocaleString(), width)
      : "",
    summary.rewardUsed ? `Reward: ${summary.rewardUsed}` : "",
    summary.voucherUsed ? `Voucher: ${summary.voucherUsed}` : "",
    ...(summary.message ? wrap(summary.message, width) : []),
  ]
    .filter((line): line is string => Boolean(line))
    .flatMap((line) => line.split("\n").flatMap((part) => wrap(part, width)));
}

function boxedNote(label: string, note: string | undefined, width: number) {
  const trimmed = note?.trim();
  if (!trimmed) return "";
  return thermalBox(label, [trimmed], width);
}

function dotted(width: number) {
  return ".".repeat(width);
}

function boxLine(width: number) {
  return `+${"-".repeat(Math.max(2, width - 2))}+`;
}

function row(left: string, right: string, width: number) {
  const cleanLeft = sanitizePrintText(left);
  const cleanRight = sanitizePrintText(right);
  const gap = Math.max(1, width - cleanLeft.length - cleanRight.length);
  if (gap === 1 && cleanLeft.length + cleanRight.length + gap > width) {
    return `${cleanLeft}\n${cleanRight.padStart(width)}`;
  }
  return `${cleanLeft}${" ".repeat(gap)}${cleanRight}`.slice(0, width);
}

function rule(width: number) {
  return "-".repeat(width);
}

function wrap(text: string, width: number) {
  const clean = sanitizePrintText(text);
  const words = clean
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((word) => {
      const chunks = [];
      for (let start = 0; start < word.length; start += width)
        chunks.push(word.slice(start, start + width));
      return chunks;
    });
  const lines: string[] = [];
  let current = "";

  words.forEach((word) => {
    if (!current) {
      current = word;
      return;
    }
    if (`${current} ${word}`.length <= width) {
      current = `${current} ${word}`;
      return;
    }
    lines.push(current);
    current = word;
  });

  if (current) lines.push(current);
  return lines.length ? lines : [clean.slice(0, width)];
}

function sanitizePrintText(text: string) {
  return text
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanOrderId(orderId: string) {
  return orderId.startsWith("#") ? orderId : `#${orderId}`;
}

function formatMoney(amount: number, currency = activeCurrency(), locale = activeLocale()) {
  if (!Number.isFinite(amount)) throw new Error("Invalid authoritative print amount");
  const minor = parseMajorAmount(amount.toFixed(minorDigits(currency)), currency);
  return formatMinor(minor, currency, locale).replace(/\u00a0/g, " ");
}

function timeOnly(value: string) {
  const parts = value.split(",");
  return parts[1]?.trim() ?? value;
}

function documentDateTime(value: string, timeZone = localTimeZone) {
  const parsed = new Date(value);
  const dateOptions = {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone,
  } as const;
  const timeOptions = {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  } as const;
  const date = Number.isNaN(parsed.getTime())
    ? new Date().toLocaleDateString(activeLocale(), dateOptions)
    : parsed.toLocaleDateString(activeLocale(), dateOptions);
  const time = Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleTimeString(activeLocale(), timeOptions);
  return { date, time };
}

function failJob(job: PrintJob, reason: string) {
  return stripUndefined({
    ...job,
    status: "Failed" as const,
    failureReason: reason,
  });
}

function stripUndefined<T extends Record<string, unknown>>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
