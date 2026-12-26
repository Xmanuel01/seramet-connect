// Prepares a stored receipt logo for paper. Uploaded logos are often a small
// mark in a wide blank canvas, drawn in one-dot strokes, and can carry a solid
// line down an edge (the blended rim of a scaled picture, which turns black
// when the colours are inverted). On a thermal printer that prints as a faint
// logo between two vertical lines. This trims those edge lines and the blank
// margins, scales the mark to a readable size for the paper, and thickens
// one-dot strokes so they print solid. The server applies it to every logo it
// sends, so installed bridges need no update, and previews draw the same dots.

import { IMAGE_MAX_HEIGHT, LOGO_PAPER_MAX_WIDTH } from "./rich-render.mjs";

/** The printed logo's largest size, in dots at 203 dpi (about 20mm tall). */
export const PRINTED_LOGO_MAX_HEIGHT = 160;
/** Never enlarge more than this, so a tiny upload doesn't print as blocks. */
const MAX_ENLARGE = 3;
/** An edge line this dense (share of its dots) is a frame, not artwork. */
const EDGE_LINE_DENSITY = 0.85;
/** Lines this close to the picture's border count as its edge. */
const EDGE_DEPTH = 2;
/**
 * Printed strokes whose typical run is shorter than this (about half a
 * millimetre) get one dot thicker: one to three dot lines print faint.
 */
const THIN_STROKE = 4;

function decode(value) {
  const bin =
    typeof atob === "function" ? atob(value) : Buffer.from(value, "base64").toString("latin1");
  const data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  return data;
}

function encode(bytes) {
  if (typeof btoa !== "function") return Buffer.from(bytes).toString("base64");
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Packed 1-bit rows (MSB first, padded to whole bytes) to one byte per dot. */
export function unpackLogo(logo) {
  const bytes = decode(logo.data);
  const stride = (logo.width + 7) >> 3;
  const dots = new Uint8Array(logo.width * logo.height);
  for (let y = 0; y < logo.height; y++)
    for (let x = 0; x < logo.width; x++)
      dots[y * logo.width + x] = (bytes[y * stride + (x >> 3)] ?? 0) & (0x80 >> (x & 7)) ? 1 : 0;
  return dots;
}

/** One byte per dot back to a stored logo. Padding dots stay white. */
export function packLogo(dots, width, height) {
  const stride = (width + 7) >> 3;
  const bytes = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (dots[y * width + x]) bytes[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
  return { width, height, data: encode(bytes) };
}

function columnShare(dots, width, height, x) {
  let on = 0;
  for (let y = 0; y < height; y++) on += dots[y * width + x];
  return on / height;
}

function rowShare(dots, width, y) {
  let on = 0;
  for (let x = 0; x < width; x++) on += dots[y * width + x];
  return on / width;
}

/**
 * Clears solid lines that run along the picture's own border: a dense column
 * or row within EDGE_DEPTH dots of the edge, with lighter dots inside it. A
 * logo that is mostly black (a reverse-colour block) is left as it is.
 */
export function clearEdgeLines(dots, width, height) {
  const out = dots.slice();
  const clearColumn = (x) => {
    for (let y = 0; y < height; y++) out[y * width + x] = 0;
  };
  const clearRow = (y) => out.fill(0, y * width, y * width + width);
  const sides = [
    { size: width, share: (i) => columnShare(dots, width, height, i), clear: clearColumn },
    { size: height, share: (i) => rowShare(dots, width, i), clear: clearRow },
  ];
  for (const side of sides) {
    if (side.size < EDGE_DEPTH * 2 + 4) continue;
    for (const from of ["start", "end"]) {
      const at = (i) => (from === "start" ? i : side.size - 1 - i);
      const dense = [];
      for (let i = 0; i < EDGE_DEPTH; i++)
        if (side.share(at(i)) >= EDGE_LINE_DENSITY) dense.push(at(i));
      if (!dense.length) continue;
      // The line must stand apart from the artwork beside it.
      if (side.share(at(EDGE_DEPTH)) >= 0.5) continue;
      for (const line of dense) side.clear(line);
    }
  }
  return out;
}

/** The smallest box holding every black dot, or undefined for a blank picture. */
export function inkBounds(dots, width, height) {
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (dots[y * width + x]) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
  return right < 0 ? undefined : { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** The typical length of a black run across rows and down columns. */
function typicalStroke(dots, width, height) {
  const runs = [];
  const scan = (length, count, at) => {
    for (let line = 0; line < count; line++) {
      let run = 0;
      for (let i = 0; i <= length; i++) {
        if (i < length && dots[at(line, i)]) run++;
        else if (run) {
          runs.push(run);
          run = 0;
        }
      }
    }
  };
  scan(width, height, (y, x) => y * width + x);
  scan(height, width, (x, y) => y * width + x);
  if (!runs.length) return 0;
  runs.sort((a, b) => a - b);
  return runs[runs.length >> 1];
}

/**
 * Resamples the box to size. Enlarging repeats dots; shrinking keeps a dot
 * black when any dot it covers is black, so thin strokes survive.
 */
function resample(dots, width, box, outWidth, outHeight) {
  const out = new Uint8Array(outWidth * outHeight);
  for (let y = 0; y < outHeight; y++) {
    const y0 = Math.floor((y * box.height) / outHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * box.height) / outHeight));
    for (let x = 0; x < outWidth; x++) {
      const x0 = Math.floor((x * box.width) / outWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * box.width) / outWidth));
      let on = 0;
      for (let sy = y0; sy < y1 && !on; sy++)
        for (let sx = x0; sx < x1 && !on; sx++) on = dots[(box.top + sy) * width + box.left + sx];
      out[y * outWidth + x] = on;
    }
  }
  return out;
}

/** Each black dot also blackens the dot to its right and the one below. */
function thicken(dots, width, height) {
  const out = dots.slice();
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (dots[y * width + x]) {
        if (x + 1 < width) out[y * width + x + 1] = 1;
        if (y + 1 < height) out[(y + 1) * width + x] = 1;
        if (x + 1 < width && y + 1 < height) out[(y + 1) * width + x + 1] = 1;
      }
  return out;
}

/**
 * The stored logo as it should print on this paper: edge lines cleared,
 * blank margins trimmed, scaled to fit within the paper's logo width and
 * PRINTED_LOGO_MAX_HEIGHT, and one-dot strokes thickened. A blank logo
 * returns undefined, so the document prints without one.
 */
export function prepareReceiptLogo(logo, paper = "80mm") {
  const maxWidth = LOGO_PAPER_MAX_WIDTH[paper] ?? LOGO_PAPER_MAX_WIDTH["80mm"];
  const cleared = clearEdgeLines(unpackLogo(logo), logo.width, logo.height);
  const box = inkBounds(cleared, logo.width, logo.height);
  if (!box) return undefined;
  const scale = Math.min(
    MAX_ENLARGE,
    maxWidth / box.width,
    Math.min(PRINTED_LOGO_MAX_HEIGHT, IMAGE_MAX_HEIGHT) / box.height,
  );
  // A one-byte-wide image is the narrowest a printer takes.
  const width = Math.min(maxWidth, Math.max(8, Math.round(box.width * scale)));
  const height = Math.max(1, Math.min(IMAGE_MAX_HEIGHT, Math.round(box.height * scale)));
  let dots = resample(cleared, logo.width, box, width, height);
  if (typicalStroke(dots, width, height) < THIN_STROKE) dots = thicken(dots, width, height);
  return packLogo(dots, width, height);
}
