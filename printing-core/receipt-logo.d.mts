import type { RichLogo, RichPaper } from "./rich-render.mjs";

export const PRINTED_LOGO_MAX_HEIGHT: number;
export type ReceiptLogoOptions = {
  size: "compact" | "standard" | "large";
  ink: "balanced" | "enhanced";
};
export type ReceiptLogoPreview = RichLogo & { printOptions?: ReceiptLogoOptions };
export const DEFAULT_RECEIPT_LOGO_OPTIONS: ReceiptLogoOptions;
export function normalizeReceiptLogoOptions(value: unknown): ReceiptLogoOptions;
export function unpackLogo(logo: RichLogo): Uint8Array;
export function packLogo(dots: Uint8Array, width: number, height: number): RichLogo;
export function clearEdgeLines(dots: Uint8Array, width: number, height: number): Uint8Array;
export function inkBounds(
  dots: Uint8Array,
  width: number,
  height: number,
): { left: number; top: number; width: number; height: number } | undefined;
export function prepareReceiptLogo(
  logo: RichLogo,
  paper?: RichPaper,
  options?: ReceiptLogoOptions,
): RichLogo | undefined;
