import { describe, expect, it } from "vitest";
import {
  clearEdgeLines,
  inkBounds,
  normalizeReceiptLogoOptions,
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

describe("logo print options", () => {
  it("preserves the original size for legacy logos and allows compact and large prints", () => {
    const logo = framedLogo();
    expect(prepareReceiptLogo(logo, "80mm")).toEqual(
      prepareReceiptLogo(logo, "80mm", { size: "standard", ink: "balanced" }),
    );
    expect(normalizeReceiptLogoOptions(undefined)).toEqual({
      size: "standard",
      ink: "balanced",
    });
    expect(normalizeReceiptLogoOptions({ size: "invalid", ink: "invalid" })).toEqual({
      size: "standard",
      ink: "balanced",
    });
    for (const paper of ["58mm", "80mm"] as const) {
      for (const [size, height] of [
        ["compact", 120],
        ["standard", 160],
        ["large", 180],
      ] as const) {
        const printed = prepareReceiptLogo(logo, paper, { size, ink: "balanced" })!;
        expect(printed.height).toBe(height);
        expect(() => validateLogo(printed)).not.toThrow();
      }
    }
    const wide = packLogo(new Uint8Array(384 * 20).fill(1), 384, 20);
    expect(prepareReceiptLogo(wide, "58mm", { size: "large", ink: "enhanced" })!.width).toBe(256);
    expect(prepareReceiptLogo(wide, "58mm", { size: "compact", ink: "balanced" })!.width).toBe(192);
    const tiny = packLogo(new Uint8Array(16 * 8).fill(1), 16, 8);
    expect(prepareReceiptLogo(tiny, "80mm", { size: "compact", ink: "balanced" })!.width).toBe(36);
    expect(prepareReceiptLogo(tiny, "80mm")!.width).toBe(48);
  });

  it("enhanced ink reconnects isolated gaps in fine strokes without growing the logo", () => {
    const width = 100;
    const height = 80;
    const dots = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      if (y !== 35 && (y < 45 || y > 48)) dots[y * width + 10] = 1;
      dots[y * width + 90] = 1;
    }
    const logo = packLogo(dots, width, height);
    const balanced = prepareReceiptLogo(logo, "80mm", { size: "standard", ink: "balanced" })!;
    const enhanced = prepareReceiptLogo(logo, "80mm", { size: "standard", ink: "enhanced" })!;
    expect(enhanced).toMatchObject({ width: balanced.width, height: balanced.height });
    const countInk = (image: typeof logo) => unpackLogo(image).reduce((sum, dot) => sum + dot, 0);
    expect(countInk(enhanced)).toBeGreaterThan(countInk(balanced));
    const rendered = unpackLogo(enhanced);
    // The separate vertical mark stays clear of the first, and the wider break stays open.
    expect(rendered[94 * enhanced.width + 1]).toBe(0);
    expect(rendered[70 * enhanced.width + 30]).toBe(0);
  });
});
