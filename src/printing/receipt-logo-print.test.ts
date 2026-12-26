import { describe, expect, it } from "vitest";
import {
  clearEdgeLines,
  inkBounds,
  packLogo,
  prepareReceiptLogo,
  unpackLogo,
} from "../../printing-core/receipt-logo.mjs";
import { validateLogo } from "../../printing-core/thermal-layout.mjs";

/**
 * The shape of a logo saved from a picture with a blended rim and inverted by
 * hand: a small mark in one-dot strokes inside a wide blank canvas, with solid
 * columns down both outer edges.
 */
function framedLogo(width = 218, height = 200) {
  const dots = new Uint8Array(width * height);
  const set = (x: number, y: number) => (dots[y * width + x] = 1);
  for (let y = 0; y < height; y++) {
    set(0, y);
    set(width - 1, y);
  }
  // A one-dot square outline, 60 x 60, around the middle.
  for (let i = 0; i < 60; i++) {
    set(80 + i, 40);
    set(80 + i, 99);
    set(80, 40 + i);
    set(139, 40 + i);
  }
  return packLogo(dots, width, height);
}

function columnShare(dots: Uint8Array, width: number, height: number, x: number) {
  let on = 0;
  for (let y = 0; y < height; y++) on += dots[y * width + x]!;
  return on / height;
}

describe("receipt logo as printed", () => {
  it("drops the edge lines and blank margins and prints the mark larger and bolder", () => {
    const stored = framedLogo();
    const printed = prepareReceiptLogo(stored, "80mm")!;
    expect(() => validateLogo(printed)).not.toThrow();
    // The 60-dot mark fills the printed logo, enlarged to the 160-dot height.
    expect(printed.height).toBe(160);
    expect(printed.width).toBe(160);
    const dots = unpackLogo(printed);
    // No lines are left down the sides: the outermost columns are the mark's own edges,
    // and the dots beside them are blank inside the square.
    expect(columnShare(dots, printed.width, printed.height, 0)).toBeGreaterThan(0.9);
    expect(columnShare(dots, printed.width, printed.height, 20)).toBeLessThan(0.1);
    // One-dot strokes now print at least three dots wide.
    const row = Array.from(dots.subarray(80 * printed.width, 81 * printed.width));
    expect(row.slice(0, 3)).toEqual([1, 1, 1]);
  });

  it("keeps a 58mm logo within the narrower paper", () => {
    const wide = packLogo(new Uint8Array(384 * 20).fill(1), 384, 20);
    const printed = prepareReceiptLogo(
      packLogo(
        unpackLogo(wide).map((dot, i) => (i % 384 === 0 || i % 384 === 383 ? 0 : dot)),
        384,
        20,
      ),
      "58mm",
    )!;
    expect(printed.width).toBeLessThanOrEqual(256);
    expect(() => validateLogo(printed)).not.toThrow();
  });

  it("leaves a reverse-colour block logo whole", () => {
    const block = packLogo(new Uint8Array(40 * 20).fill(1), 40, 20);
    const dots = unpackLogo(block);
    expect(clearEdgeLines(dots, 40, 20)).toEqual(dots);
    expect(inkBounds(dots, 40, 20)).toEqual({ left: 0, top: 0, width: 40, height: 20 });
  });

  it("prints no logo when nothing is left to print", () => {
    expect(prepareReceiptLogo(packLogo(new Uint8Array(16 * 4), 16, 4))).toBeUndefined();
  });

  it("does not enlarge thick artwork beyond three times or thicken bold strokes", () => {
    const dots = new Uint8Array(32 * 16);
    for (let y = 4; y < 12; y++) for (let x = 8; x < 24; x++) dots[y * 32 + x] = 1;
    const printed = prepareReceiptLogo(packLogo(dots, 32, 16), "80mm")!;
    expect(printed).toMatchObject({ width: 48, height: 24 });
    expect(unpackLogo(printed).every((dot) => dot === 1)).toBe(true);
  });
});
