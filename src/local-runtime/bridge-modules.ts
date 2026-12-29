/**
 * Typed entry points into the Windows print bridge's own plain-JavaScript modules, so the local
 * runtime sends bytes exactly as the bridge does (one ESC/POS encoder, one set of transports).
 */
// @ts-expect-error The bridge is plain JavaScript with no type declarations.
import { encodeEscPos as bridgeEncodeEscPos } from "../../local-print-bridge/escpos-encoder.mjs";
// @ts-expect-error The bridge is plain JavaScript with no type declarations.
import * as bridgeTransports from "../../local-print-bridge/transports.mjs";
// @ts-expect-error The bridge is plain JavaScript with no type declarations.
import { createRawSpooler as bridgeCreateRawSpooler } from "../../local-print-bridge/raw-spooler.mjs";

const bridgeSendTcp = bridgeTransports.sendTcp as unknown;
const bridgeSendWindowsRaw = bridgeTransports.sendWindowsRaw as unknown;

export type BridgeDeliveryOutcome = { stage: string; code: string; printerStatus?: string };

export type BridgeRenderProfile = {
  paperWidth: "58mm" | "80mm";
  encoding: "ascii";
  cutter: "none" | "partial" | "full";
  emphasis: boolean;
  ruleStyle?: "SOLID" | "ASCII";
};

export const encodeEscPos = bridgeEncodeEscPos as (
  content: string,
  profile: BridgeRenderProfile,
  documentType?: string,
) => Buffer;

export const sendTcp = bridgeSendTcp as (
  bytes: Buffer,
  target: { transport: "TCP"; host?: string; port?: number },
  options?: Record<string, unknown>,
) => Promise<BridgeDeliveryOutcome>;

export const sendWindowsRaw = bridgeSendWindowsRaw as (
  filePath: string,
  target: { transport: "WINDOWS"; osPrinterName?: string },
  options?: Record<string, unknown>,
) => Promise<BridgeDeliveryOutcome>;

/** Keeps one Windows helper running, so a slip doesn't wait for PowerShell to start. */
export const createRawSpooler = bridgeCreateRawSpooler as () => {
  warm: () => void;
  send: (
    filePath: string,
    target: { transport: "WINDOWS"; osPrinterName?: string },
  ) => Promise<BridgeDeliveryOutcome>;
  close: () => void;
};
