import { describe, expect, it } from "vitest";
import {
  convertRgbaToMonochrome,
  cropToImage,
  findArtwork,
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
  it("sees a dark background through the light rim that scaling blends in", () => {
    const data = logo(25, 220, 32, 32);
    // The outermost dots blend with the white canvas when the picture is scaled.
    for (let i = 0; i < 32; i++)
      for (const at of [i, 31 * 32 + i, i * 32, i * 32 + 31])
        data.set([200, 200, 200, 255], at * 4);
    expect(hasDarkLogoBackground(data, 32, 32)).toBe(true);
    const result = convertRgbaToMonochrome(data, 32, 32);
    // Inverted, the rim would print as lines down every side; it stays white.
    for (let i = 0; i < 32; i++) {
      expect(result.pixels[i * 32]).toBe(0);
      expect(result.pixels[i * 32 + 31]).toBe(0);
      expect(result.pixels[i]).toBe(0);
    }
  });
  it("maps the artwork found on the working copy back to the picture, with a dot to spare", () => {
    expect(
      cropToImage({ left: 100, top: 50, width: 200, height: 100 }, 1200, 600, 2400, 1200),
    ).toEqual({ left: 198, top: 98, width: 404, height: 204 });
    expect(cropToImage({ left: 0, top: 0, width: 10, height: 10 }, 10, 10, 10, 10)).toEqual({
      left: 0,
      top: 0,
      width: 10,
      height: 10,
    });
  });
  it("keeps a solid mark black after cropping, using the whole picture's polarity", () => {
    // 32 x 16: black left half, white right half (the printing-admin browser test's logo).
    const data = new Uint8ClampedArray(32 * 16 * 4);
    for (let i = 0; i < 32 * 16; i++) {
      const v = i % 32 < 16 ? 0 : 255;
      data.set([v, v, v, 255], i * 4);
    }
    const found = findArtwork(data, 32, 16);
    expect(found).toEqual({ box: { left: 0, top: 0, width: 16, height: 16 }, polarity: "normal" });
    const crop = cropToImage(found.box!, 32, 16, 32, 16);
    const cropped = new Uint8ClampedArray(crop.width * crop.height * 4);
    for (let y = 0; y < crop.height; y++)
      cropped.set(data.subarray(y * 32 * 4, (y * 32 + crop.width) * 4), y * crop.width * 4);
    // Alone, the tight crop reads as a dark background and would print inverted.
    expect(hasDarkLogoBackground(cropped, crop.width, crop.height)).toBe(true);
    const mono = convertRgbaToMonochrome(cropped, crop.width, crop.height, 150, found.polarity);
    expect(mono.pixels.reduce((sum, ink) => sum + ink, 0)).toBe(16 * 16);
  });
});
