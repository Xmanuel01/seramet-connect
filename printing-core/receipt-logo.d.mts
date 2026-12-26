import type { RichLogo, RichPaper } from "./rich-render.mjs";

export const PRINTED_LOGO_MAX_HEIGHT: number;
export function unpackLogo(logo: RichLogo): Uint8Array;
export function packLogo(dots: Uint8Array, width: number, height: number): RichLogo;
export function clearEdgeLines(dots: Uint8Array, width: number, height: number): Uint8Array;
export function inkBounds(
  dots: Uint8Array,
  width: number,
  height: number,
): { left: number; top: number; width: number; height: number } | undefined;
export function prepareReceiptLogo(logo: RichLogo, paper?: RichPaper): RichLogo | undefined;
