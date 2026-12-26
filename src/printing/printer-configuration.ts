import { z } from "zod";
import { validateRenderProfile } from "../../printing-core/thermal-layout.mjs";

const rasterCapabilities = z
  .object({
    command: z.literal("GS_V_0"),
    printableWidthDots: z.number().int().min(256).max(832).multipleOf(8),
    dpi: z.union([z.literal(203), z.literal(300)]),
    maxBandHeight: z.number().int().min(16).max(256),
    maxHeightDots: z.number().int().min(256).max(32768),
    maxBytes: z.number().int().min(4096).max(1048576),
  })
  .strict();

export const TEXT_COLUMN_MIN = 42;
export const TEXT_COLUMN_DEFAULT = 45;
export const TEXT_COLUMN_MAX = 46;

export const printerConfigurationSchema = z
  .object({
    id: z.string().uuid().optional(),
    branchId: z.string().min(1).max(160),
    name: z.string().trim().min(2).max(160),
    bridgeId: z.string().trim().min(8).max(160),
    transport: z.enum(["WINDOWS", "TCP"]),
    osPrinterName: z.string().trim().max(200).optional(),
    host: z
      .string()
      .regex(/^[a-zA-Z0-9.:-]{1,253}$/)
      .optional(),
    port: z.number().int().min(1024).max(65535).default(9100),
    paperWidth: z.enum(["58mm", "80mm"]).default("80mm"),
    encoding: z.literal("ascii").default("ascii"),
    cutter: z.enum(["none", "partial", "full"]).default("none"),
    emphasis: z.boolean().default(true),
    renderingMode: z.enum(["TEXT_ESC_POS", "RASTER_ESC_POS"]).optional(),
    /** Width in Font A columns for 80mm financial text printing. */
    textColumns: z.number().int().min(TEXT_COLUMN_MIN).max(TEXT_COLUMN_MAX).optional(),
    /** Independent financial heading size for compatible text-mode bridges. */
    headingSize: z.enum(["STANDARD", "TALL", "LARGE"]).optional(),
    raster: rasterCapabilities.optional(),
    /** Text mode table borders: printer box-drawing glyphs (default) or plain +-| for printers without CP437. */
    ruleStyle: z.enum(["SOLID", "ASCII"]).optional(),
    roles: z
      .array(
        z.enum(["FRONT", "BILL", "RECEIPT", "INVOICE", "KITCHEN", "BAR", "DISPATCH", "REPORT"]),
      )
      .min(1)
      .max(8),
    stations: z.array(z.string().trim().min(1).max(160)).max(32).default([]),
    fallbackPrinterId: z.string().uuid().optional(),
    copies: z.number().int().min(1).max(3).default(1),
    enabled: z.boolean().default(true),
    kitchenMode: z
      .enum(["PRINTER_ONLY", "KDS_ONLY", "KDS_AND_PRINTER", "NO_DEDICATED_KITCHEN_SYSTEM"])
      .default("PRINTER_ONLY"),
  })
  .strict()
  .superRefine((value, ctx) => {
    try {
      validateRenderProfile(value, value.transport);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Explicit supported TCP raster capabilities are required",
      });
    }
    if (
      (value.transport === "TCP" && !value.host) ||
      (value.transport === "WINDOWS" && !value.osPrinterName)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "The selected transport requires a printer endpoint",
      });
    }
  });
export type PrinterConfiguration = z.infer<typeof printerConfigurationSchema>;

/** One width for both primary and fallback; legacy or incompatible routes retain the standard layout. */
export function financialTextColumns(
  config: PrinterConfiguration,
  fallback: PrinterConfiguration | undefined,
  mode: PrinterConfiguration["renderingMode"],
  features: readonly string[] | undefined,
) {
  if (
    !features?.includes("WIDE_TEXT") ||
    config.paperWidth !== "80mm" ||
    mode === "RASTER_ESC_POS" ||
    (fallback && (fallback.paperWidth !== "80mm" || fallback.renderingMode === "RASTER_ESC_POS"))
  )
    return undefined;
  const primaryWidth = config.textColumns ?? TEXT_COLUMN_DEFAULT;
  return fallback
    ? Math.min(primaryWidth, fallback.textColumns ?? TEXT_COLUMN_DEFAULT)
    : primaryWidth;
}

export function printerRenderingProfile(
  config: PrinterConfiguration,
  mode = config.renderingMode,
  textColumns?: number,
  features?: readonly string[],
) {
  return {
    paperWidth: config.paperWidth,
    encoding: config.encoding,
    cutter: config.cutter,
    emphasis: config.emphasis,
    ...(config.ruleStyle ? { ruleStyle: config.ruleStyle } : {}),
    ...(mode ? { renderingMode: mode } : {}),
    ...(textColumns !== undefined ? { textColumns } : {}),
    ...(mode !== "RASTER_ESC_POS" && features?.includes("HEADING_SIZE") && config.headingSize
      ? { headingSize: config.headingSize }
      : {}),
    ...(mode === "RASTER_ESC_POS" ? { raster: config.raster } : {}),
  };
}

export function printerTarget(config: PrinterConfiguration & { id: string }) {
  return {
    id: config.id,
    transport: config.transport,
    ...(config.transport === "TCP"
      ? { host: config.host, port: config.port }
      : { osPrinterName: config.osPrinterName }),
  };
}

/**
 * Other enabled printers that would also print the given printer's kitchen/bar
 * stations. Ticket routing refuses a station claimed by two printers, so the
 * save form warns before creating that state. Saved printers store each station
 * under its code, name and upper-case name, so names are matched through the
 * branch's station list as well as directly.
 */
export function stationConflicts(
  draft: Pick<PrinterConfiguration, "stations" | "enabled"> & { id?: string },
  others: (Pick<PrinterConfiguration, "stations" | "enabled" | "name"> & { id: string })[],
  stations: { code: string; name: string }[],
) {
  if (draft.enabled === false || !draft.stations.length) return [];
  const aliases = (key: string) => {
    const station = stations.find(
      (item) => item.code === key || item.name === key || item.name.toUpperCase() === key,
    );
    return station ? [station.code, station.name, station.name.toUpperCase()] : [key];
  };
  const label = (key: string) =>
    stations.find((item) => aliases(key).includes(item.code))?.name ?? key;
  return others
    .filter((printer) => printer.id !== draft.id && printer.enabled !== false)
    .map((printer) => {
      const theirs = new Set(printer.stations.flatMap(aliases));
      const shared = draft.stations.filter((key) =>
        aliases(key).some((alias) => theirs.has(alias)),
      );
      return { printer: printer.name, stations: [...new Set(shared.map(label))] };
    })
    .filter((conflict) => conflict.stations.length > 0);
}
