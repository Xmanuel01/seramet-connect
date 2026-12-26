import { clearEdgeLines, inkBounds } from "../../printing-core/receipt-logo.mjs";

export type LogoScope = "Company" | "Branch";

/** Matches MAX_LOGO_WIDTH and MAX_LOGO_HEIGHT in printing-core/thermal-layout.mjs. */
export const RECEIPT_LOGO_MAX_WIDTH = 384;
export const RECEIPT_LOGO_MAX_HEIGHT = 200;

/** The printable form saved on the server: packed 1-bit rows, base64. */
export type PrintableReceiptLogo = { width: number; height: number; data: string };

export type ReceiptLogoAsset = {
  id: string;
  scope: LogoScope;
  branch?: string;
  fileName: string;
  originalDataUrl: string;
  monochromeDataUrl: string;
  escposHex: string;
  width: number;
  height: number;
  threshold: number;
  fallbackText: string;
};

export type MonochromeBitmap = {
  pixels: Uint8Array;
  packedHex: string;
  width: number;
  height: number;
};

function paperLuminance(data: Uint8ClampedArray, index: number) {
  const source = index * 4;
  const alpha = (data[source + 3] ?? 255) / 255;
  const ink =
    (data[source] ?? 0) * 0.299 + (data[source + 1] ?? 0) * 0.587 + (data[source + 2] ?? 0) * 0.114;
  return ink * alpha + 255 * (1 - alpha);
}

/**
 * Only a consistently dark perimeter is evidence of a reverse-colour logo.
 * The outermost two dots are skipped on larger pictures: scaling blends them
 * with the white canvas, which hid dark backgrounds and, once the colours
 * were inverted by hand, printed as black lines down both sides.
 */
export function hasDarkLogoBackground(data: Uint8ClampedArray, width: number, height: number) {
  if (width < 8 || height < 8) return false;
  const inset = width >= 16 && height >= 16 ? 2 : 0;
  const sides: number[][] = [[], [], [], []];
  for (let x = inset; x < width - inset; x++) {
    sides[0].push(paperLuminance(data, inset * width + x));
    sides[1].push(paperLuminance(data, (height - 1 - inset) * width + x));
  }
  for (let y = inset; y < height - inset; y++) {
    sides[2].push(paperLuminance(data, y * width + inset));
    sides[3].push(paperLuminance(data, y * width + width - 1 - inset));
  }
  return sides.every((side) => side.filter((value) => value < 100).length / side.length >= 0.9);
}

export function convertRgbaToMonochrome(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 150,
  polarity: "auto" | "normal" | "inverted" = "auto",
): MonochromeBitmap {
  const pixels = new Uint8Array(width * height);
  const rowBytes = Math.ceil(width / 8);
  const packed = new Uint8Array(rowBytes * height);
  const invert =
    polarity === "inverted" || (polarity === "auto" && hasDarkLogoBackground(data, width, height));
  for (let index = 0; index < width * height; index += 1) {
    const value = paperLuminance(data, index);
    const luminance = invert ? 255 - value : value;
    pixels[index] = luminance < threshold ? 1 : 0;
  }
  // A solid line along the picture's own border is a scaling rim, not artwork.
  pixels.set(clearEdgeLines(pixels, width, height));
  for (let index = 0; index < width * height; index += 1) {
    if (pixels[index]) {
      const x = index % width;
      const y = Math.floor(index / width);
      const packedIndex = y * rowBytes + Math.floor(x / 8);
      packed[packedIndex] = (packed[packedIndex] ?? 0) | (0x80 >> (x % 8));
    }
  }
  return {
    pixels,
    packedHex: Array.from(packed)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(""),
    width,
    height,
  };
}

export async function processReceiptLogoFile(
  file: File,
  scope: LogoScope,
  branch?: string,
  threshold = 150,
  businessName = "Business logo",
): Promise<ReceiptLogoAsset> {
  const originalDataUrl = await fileToDataUrl(file);
  const image = await createImageBitmap(file);
  // Find the artwork first, at a working size, so blank margins around it don't
  // shrink the mark itself when it is scaled down to printer dots.
  const { crop, polarity } = artworkBox(image, threshold);
  // Fits 58mm paper and every 80mm printer, and about 25mm tall at 203 dpi.
  const scale = Math.min(
    1,
    RECEIPT_LOGO_MAX_WIDTH / crop.width,
    RECEIPT_LOGO_MAX_HEIGHT / crop.height,
  );
  const width = Math.max(8, Math.round(crop.width * scale));
  const height = Math.max(1, Math.round(crop.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not process receipt logo");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.drawImage(image, crop.left, crop.top, crop.width, crop.height, 0, 0, width, height);
  image.close();
  const imageData = context.getImageData(0, 0, width, height);
  // Polarity comes from the whole picture: a tight crop of a solid mark would
  // otherwise look like a dark background and print inverted.
  const mono = convertRgbaToMonochrome(imageData.data, width, height, threshold, polarity);
  for (let index = 0; index < mono.pixels.length; index += 1) {
    const value = mono.pixels[index] ? 0 : 255;
    const source = index * 4;
    imageData.data[source] = value;
    imageData.data[source + 1] = value;
    imageData.data[source + 2] = value;
    imageData.data[source + 3] = 255;
  }
  context.putImageData(imageData, 0, 0);
  const asset: ReceiptLogoAsset = {
    id: `LOGO-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`.toUpperCase(),
    scope,
    fileName: file.name,
    originalDataUrl,
    monochromeDataUrl: canvas.toDataURL("image/png"),
    escposHex: mono.packedHex,
    width,
    height,
    threshold,
    fallbackText: scope === "Branch" && branch ? `${branch} Branch` : businessName,
  };
  if (branch) asset.branch = branch;
  return asset;
}

/** Largest side of the working copy used to find the artwork. */
const ARTWORK_SCAN_SIZE = 1200;

/**
 * The part of the picture that holds the artwork, in the picture's own pixels,
 * with a small border (the whole picture when nothing prints), and whether the
 * whole picture is a light mark on a dark background.
 */
function artworkBox(
  image: ImageBitmap,
  threshold: number,
): { crop: ReturnType<typeof cropToImage>; polarity: "normal" | "inverted" } {
  const whole = {
    crop: { left: 0, top: 0, width: image.width, height: image.height },
    polarity: "normal" as const,
  };
  const scale = Math.min(1, ARTWORK_SCAN_SIZE / Math.max(image.width, image.height));
  const width = Math.max(8, Math.round(image.width * scale));
  const height = Math.max(8, Math.round(image.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return whole;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);
  const { box, polarity } = findArtwork(
    context.getImageData(0, 0, width, height).data,
    width,
    height,
    threshold,
  );
  if (!box) return { ...whole, polarity };
  return { crop: cropToImage(box, width, height, image.width, image.height), polarity };
}

/** Where the artwork is in a picture, and whether it is light on a dark background. */
export function findArtwork(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 150,
) {
  const polarity: "normal" | "inverted" = hasDarkLogoBackground(data, width, height)
    ? "inverted"
    : "normal";
  const { pixels } = convertRgbaToMonochrome(data, width, height, threshold, polarity);
  return { box: inkBounds(pixels, width, height), polarity };
}

/** A box found on the working copy, padded by a dot and mapped back to the picture. */
export function cropToImage(
  box: { left: number; top: number; width: number; height: number },
  scanWidth: number,
  scanHeight: number,
  imageWidth: number,
  imageHeight: number,
) {
  const left = Math.max(0, box.left - 1);
  const top = Math.max(0, box.top - 1);
  const right = Math.min(scanWidth, box.left + box.width + 1);
  const bottom = Math.min(scanHeight, box.top + box.height + 1);
  const sx = imageWidth / scanWidth;
  const sy = imageHeight / scanHeight;
  const x0 = Math.floor(left * sx);
  const y0 = Math.floor(top * sy);
  return {
    left: x0,
    top: y0,
    width: Math.max(1, Math.min(imageWidth, Math.ceil(right * sx)) - x0),
    height: Math.max(1, Math.min(imageHeight, Math.ceil(bottom * sy)) - y0),
  };
}

function fileToDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function toPrintableLogo(asset: ReceiptLogoAsset): PrintableReceiptLogo {
  const bytes = asset.escposHex.match(/../g)?.map((pair) => parseInt(pair, 16)) ?? [];
  return {
    width: asset.width,
    height: asset.height,
    data: btoa(String.fromCharCode(...bytes)),
  };
}

/** Repairs an existing packed logo without the original file or a bridge update. */
export function invertPrintableLogo(logo: PrintableReceiptLogo): PrintableReceiptLogo {
  const bytes = Uint8Array.from(atob(logo.data), (character) => character.charCodeAt(0) ^ 255);
  const stride = Math.ceil(logo.width / 8);
  // Padding outside the declared image must stay white on the physical printer.
  if (logo.width % 8) {
    const mask = (255 << (8 - (logo.width % 8))) & 255;
    for (let y = 0; y < logo.height; y++) bytes[y * stride + stride - 1] &= mask;
  }
  return { width: logo.width, height: logo.height, data: btoa(String.fromCharCode(...bytes)) };
}

/** Draws a saved logo as black on white, the way the printer will. */
export function printableLogoToDataUrl(logo: PrintableReceiptLogo) {
  const bytes = Uint8Array.from(atob(logo.data), (character) => character.charCodeAt(0));
  const stride = Math.ceil(logo.width / 8);
  const canvas = document.createElement("canvas");
  canvas.width = logo.width;
  canvas.height = logo.height;
  const context = canvas.getContext("2d");
  if (!context) return "";
  const image = context.createImageData(logo.width, logo.height);
  for (let y = 0; y < logo.height; y += 1)
    for (let x = 0; x < logo.width; x += 1) {
      const black = (bytes[y * stride + (x >> 3)] ?? 0) & (0x80 >> (x & 7));
      const index = (y * logo.width + x) * 4;
      const value = black ? 0 : 255;
      image.data[index] = value;
      image.data[index + 1] = value;
      image.data[index + 2] = value;
      image.data[index + 3] = 255;
    }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png");
}
