// Browser-safe ESC/POS preview of device geometry; Font A glyphs are approximated.
//
// Replays the ESC/POS subset the bridge emits onto a bitmap, the way a 203 dpi
// thermal printer with a 12x24 Font A lays it out: line spacing, emphasis,
// character size (GS !),
// CP437 box-drawing glyphs, GS v 0 raster bands and cuts. Unknown commands
// throw, so a stray byte in the encoder fails tests instead of printing junk.
import { FONT } from "../local-print-bridge/font-5x8.mjs";

const CELL_W = 12;
const CELL_H = 24;
const DEFAULT_SPACING = 30; // ESC 2: 1/6 inch

// Arms of each CP437 box glyph: up, down, left, right, and a doubled horizontal.
const BOX = {
  0xc4: "lr",
  0xb3: "ud",
  0xda: "dr",
  0xbf: "dl",
  0xc0: "ur",
  0xd9: "ul",
  0xc3: "udr",
  0xb4: "udl",
  0xc2: "dlr",
  0xc1: "ulr",
  0xc5: "udlr",
  0xcd: "lr=",
  0xd5: "dr=",
  0xb8: "dl=",
  0xd4: "ur=",
  0xbe: "ul=",
  0xc6: "udr=",
  0xb5: "udl=",
  0xd1: "dlr=",
  0xcf: "ulr=",
  0xd8: "udlr=",
};

export function emulateEscPos(bytes, { widthDots = 576, maxHeightDots = Infinity } = {}) {
  const rows = [];
  const commands = [];
  let y = 0;
  let spacing = DEFAULT_SPACING;
  let bold = false;
  let size = { w: 1, h: 1 };
  let align = 0;
  let line = [];
  const cuts = [];
  const pixel = (x, py) => {
    if (py >= maxHeightDots) throw new Error("PREVIEW_TOO_TALL");
    if (x < 0 || x >= widthDots || py < 0) return;
    (rows[py] ??= new Uint8Array(widthDots))[x] = 1;
  };
  // The tallest character on the line sets its height; smaller ones sit on its baseline.
  const lineHeight = () => Math.max(CELL_H, ...line.map((cell) => cell.h * CELL_H));
  const flush = () => {
    const width = line.reduce((sum, cell) => sum + cell.w * CELL_W, 0);
    const left = align === 1 ? (widthDots - width) >> 1 : align === 2 ? widthDots - width : 0;
    const height = lineHeight();
    let x = left;
    for (const cell of line) {
      const x0 = x;
      x += cell.w * CELL_W;
      const arms = BOX[cell.code];
      if (arms && (cell.w > 1 || cell.h > 1)) throw new Error("SCALED_BOX_GLYPH");
      if (arms) {
        const cx = x0 + CELL_W / 2 - 1;
        const cy = y + CELL_H / 2 - 1;
        const doubled = arms.includes("=");
        const horizontal = (yy) => {
          const from = arms.includes("l") ? x0 : cx;
          const to = arms.includes("r") ? x0 + CELL_W - 1 : cx + 1;
          for (let x = from; x <= to; x++) for (let d = 0; d < 2; d++) pixel(x, yy + d);
        };
        if (doubled) [cy - 3, cy + 3].forEach(horizontal);
        else if (arms.includes("l") || arms.includes("r")) horizontal(cy);
        // A single vertical meets the nearer line of a doubled horizontal.
        const top = arms.includes("u") ? y : doubled ? cy + 3 : cy;
        const bottom = arms.includes("d") ? y + CELL_H - 1 : doubled ? cy - 2 : cy + 1;
        if (arms.includes("u") || arms.includes("d"))
          for (let py = top; py <= bottom; py++) for (let d = 0; d < 2; d++) pixel(cx + d, py);
        continue;
      }
      const code = cell.code >= 32 && cell.code <= 126 ? cell.code - 32 : 31; // '?'
      for (let gx = 0; gx < 5; gx++)
        for (let gy = 0; gy < 8; gy++) {
          if (!(FONT[code * 5 + gx] & (1 << gy))) continue;
          const sx = 2 * cell.w;
          const sy = 2 * cell.h;
          const top = y + height - cell.h * CELL_H + 4 * cell.h;
          for (let dx = 0; dx < sx + (cell.bold ? cell.w : 0); dx++)
            for (let dy = 0; dy < sy; dy++) pixel(x0 + cell.w + gx * sx + dx, top + gy * sy + dy);
        }
    }
    line = [];
  };
  const feed = (dots) => {
    flush();
    y += dots;
    if (y > maxHeightDots) throw new Error("PREVIEW_TOO_TALL");
  };
  let i = 0;
  const next = () => {
    if (i >= bytes.length) throw new Error("TRUNCATED_COMMAND");
    return bytes[i++];
  };
  while (i < bytes.length) {
    const b = next();
    if (b === 0x0a) {
      feed(Math.max(spacing, lineHeight()));
    } else if (b === 0x1b) {
      const c = next();
      if (c === 0x40) {
        spacing = DEFAULT_SPACING;
        bold = false;
        size = { w: 1, h: 1 };
        align = 0;
        commands.push("ESC @");
      } else if (c === 0x61) align = next() % 48;
      else if (c === 0x45) bold = (next() & 1) === 1;
      else if (c === 0x32) spacing = DEFAULT_SPACING;
      else if (c === 0x33) spacing = next();
      else if (c === 0x74) {
        const page = next();
        if (page !== 0) throw new Error(`UNSUPPORTED_CODE_PAGE ${page}`);
      } else if (c === 0x64) feed(next() * Math.max(spacing, CELL_H));
      else throw new Error(`UNKNOWN_ESC 0x${c.toString(16)}`);
    } else if (b === 0x1c) {
      if (next() !== 0x2e) throw new Error("UNKNOWN_FS");
    } else if (b === 0x1d) {
      const c = next();
      if (c === 0x56) {
        const m = next();
        if (m === 65 || m === 66) next();
        else if (m > 1) throw new Error(`UNKNOWN_CUT ${m}`);
        flush();
        cuts.push({ y, feedsToCutter: m === 65 || m === 66, partial: m === 1 || m === 66 });
      } else if (c === 0x21) {
        const n = next();
        size = { w: ((n >> 4) & 7) + 1, h: (n & 7) + 1 };
        if (size.w > 2 || size.h > 2) throw new Error(`UNSUPPORTED_SIZE 0x${n.toString(16)}`);
      } else if (c === 0x76) {
        if (next() !== 0x30) throw new Error("UNKNOWN_RASTER");
        next();
        const stride = next() | (next() << 8);
        const height = next() | (next() << 8);
        flush();
        if (y + height > maxHeightDots || i + stride * height > bytes.length)
          throw new Error("INVALID_PREVIEW_RASTER");
        for (let py = 0; py < height; py++)
          for (let x = 0; x < stride * 8; x++)
            if (bytes[i + py * stride + (x >> 3)] & (0x80 >> (x & 7))) pixel(x, y + py);
        i += stride * height;
        y += height;
      } else throw new Error(`UNKNOWN_GS 0x${c.toString(16)}`);
    } else if (b < 0x20) {
      throw new Error(`CONTROL_BYTE_IN_TEXT 0x${b.toString(16)}`);
    } else {
      line.push({ code: b, bold, ...size });
    }
  }
  flush();
  return { widthDots, heightDots: Math.max(y, rows.length), rows, cuts, commands };
}
