// Development and test PNG helpers; browser previews use the same core.
import { deflateSync } from "node:zlib";
export { emulateEscPos } from "../printing-core/escpos-preview.mjs";

/** Paper length in millimetres at 203 dpi (8 dots per mm). */
export function paperMillimetres(result) {
  return Math.round((result.heightDots / 8) * 10) / 10;
}

/** 8-bit greyscale PNG with a one-dot frame, for previews. */
export function emulatorPng(result, scale = 1) {
  const width = result.widthDots * scale + 2;
  const height = result.heightDots * scale + 2;
  const raw = Buffer.alloc((width + 1) * height, 255);
  for (let py = 0; py < height; py++) {
    raw[py * (width + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const frame = x === 0 || py === 0 || x === width - 1 || py === height - 1;
      const sx = Math.floor((x - 1) / scale);
      const sy = Math.floor((py - 1) / scale);
      const ink = !frame && result.rows[sy]?.[sx];
      raw[py * (width + 1) + 1 + x] = frame ? 200 : ink ? 0 : 255;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
