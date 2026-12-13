import { describe, expect, it } from "vitest";
import {
  convertRgbaToMonochrome,
  hasDarkLogoBackground,
  invertPrintableLogo,
} from "./receipt-logo";

function logo(background: number, foreground: number, width = 16, height = 16) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const value = x >= 4 && x < 12 && y >= 4 && y < 12 ? foreground : background;
      data.set([value, value, value, 255], (y * width + x) * 4);
    }
  return data;
}

describe("receipt logo ink polarity", () => {
  it("prints light artwork on a dark background as black artwork on white paper", () => {
    const data = logo(25, 220);
    expect(hasDarkLogoBackground(data, 16, 16)).toBe(true);
    const result = convertRgbaToMonochrome(data, 16, 16);
    expect(result.pixels[0]).toBe(0);
    expect(result.pixels[5 * 16 + 5]).toBe(1);
    expect(result.pixels.reduce((sum, value) => sum + value, 0)).toBe(64);
  });
  it("preserves a conventional dark logo on white", () => {
    const result = convertRgbaToMonochrome(logo(255, 0), 16, 16);
    expect(result.pixels[0]).toBe(0);
    expect(result.pixels[85]).toBe(1);
  });
  it("retains fine gold artwork while removing an opaque dark background", () => {
    const width = 32;
    const data = new Uint8ClampedArray(width * width * 4);
    for (let i = 0; i < width * width; i++) data.set([28, 24, 20, 255], i * 4);
    const artwork = [
      8 * width + 16,
      9 * width + 15,
      9 * width + 17,
      10 * width + 16,
      11 * width + 16,
      12 * width + 16,
      24 * width + 8,
      24 * width + 10,
      24 * width + 12,
    ];
    for (const i of artwork) data.set([212, 175, 55, 255], i * 4);
    const result = convertRgbaToMonochrome(data, width, width);
    expect([...result.pixels.entries()].filter(([, ink]) => ink).map(([i]) => i)).toEqual(artwork);
    expect(result.pixels[0]).toBe(0);
  });
  it("requires every edge to be predominantly dark, not just a dark centre", () => {
    const data = logo(255, 0);
    for (let x = 0; x < 16; x++) data.set([0, 0, 0, 255], x * 4);
    expect(hasDarkLogoBackground(data, 16, 16)).toBe(false);
  });
  it("composites transparent and translucent pixels onto white paper", () => {
    const data = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 80, 0, 0, 0, 255]);
    expect([...convertRgbaToMonochrome(data, 3, 1).pixels]).toEqual([0, 0, 1]);
    const transparent = logo(0, 0);
    for (let i = 3; i < transparent.length; i += 4) transparent[i] = 0;
    expect(hasDarkLogoBackground(transparent, 16, 16)).toBe(false);
  });
  it("allows preserving the original polarity explicitly", () => {
    expect(convertRgbaToMonochrome(logo(0, 255), 16, 16, 150, "normal").pixels[0]).toBe(1);
  });
  it("inverts saved logos without mutating the original", () => {
    const saved = { width: 16, height: 1, data: btoa(String.fromCharCode(255, 0)) };
    const fixed = invertPrintableLogo(saved);
    expect(atob(fixed.data)).toBe(String.fromCharCode(0, 255));
    expect(invertPrintableLogo(fixed)).toEqual(saved);
    expect(atob(saved.data)).toBe(String.fromCharCode(255, 0));
  });
  it("keeps unused bits white on each row of a non-byte-aligned image", () => {
    const fixed = invertPrintableLogo({ width: 9, height: 2, data: btoa("\0\0\0\0") });
    expect([...atob(fixed.data)].map((value) => value.charCodeAt(0))).toEqual([255, 128, 255, 128]);
  });
});
