export interface EscPosPreview {
  widthDots: number;
  heightDots: number;
  rows: Uint8Array[];
  cuts: Array<{ y: number; feedsToCutter: boolean; partial: boolean }>;
  commands: string[];
}
export function emulateEscPos(
  bytes: Uint8Array,
  options?: { widthDots?: number; maxHeightDots?: number },
): EscPosPreview;
