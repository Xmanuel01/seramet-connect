import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { encodePrintDocument } from "./raster-renderer.mjs";
import { verifyPrintAuthorization } from "./authorization.mjs";
import { parseRasterWire } from "../scripts/raster-wire-parser.mjs";
import {
  fitLogoForPaper,
  renderRichForProfile,
  validateRichDocument,
  withLogo,
} from "../printing-core/rich-render.mjs";

// A typeset approved KOT, as the server sends it in a v3 envelope.
const rich = {
  v: 1,
  paper: "80mm",
  blocks: [
    { t: "text", runs: [{ s: "title", text: "KITCHEN ORDER" }], align: "center" },
    {
      t: "spread",
      left: [{ s: "status", text: "NEW ORDER" }],
      right: [{ s: "status", text: "KITCHEN" }],
    },
    { t: "rule", style: "solid" },
    { t: "text", runs: [{ s: "orderNo", text: "ORDER #06551" }] },
    {
      t: "text",
      runs: [
        { s: "label", text: "DATE: " },
        { s: "value", text: "22 Nov 2026" },
      ],
    },
    { t: "rule", style: "dashed" },
    { t: "text", runs: [{ s: "item", text: "2 x  Mbuzi Stew + Rice" }] },
    {
      t: "text",
      runs: [{ s: "note", text: "Item instructions: Extra soup on the side" }],
      indent: 40,
    },
    { t: "box", runs: [{ s: "box", text: "Pack items separately" }] },
    {
      t: "table",
      cols: [
        { w: 10, align: "center" },
        { w: 40 },
        { w: 24, align: "right" },
        { w: 26, align: "right" },
      ],
      head: ["QTY", "ITEM", "UNIT (KES)", "TOTAL (KES)"],
      rows: [["2", "Mbuzi Stew + Rice", "1,150.00", "2,300.00"]],
    },
    { t: "text", runs: [{ s: "section", text: "END OF KITCHEN ORDER" }], align: "center" },
  ],
};

function job(
  profileOverrides = {},
  target = { id: "printer", transport: "TCP", host: "127.0.0.1", port: 9100 },
) {
  return {
    v: 3,
    id: "disposable-rich",
    bridgeId: "bridge",
    tenantId: "tenant",
    branchId: "branch",
    documentType: "FOOD_KOT",
    expiresAt: Date.now() + 60000,
    content: "KITCHEN ORDER\nNEW ORDER  KITCHEN",
    rich,
    target,
    profile: {
      paperWidth: "80mm",
      encoding: "ascii",
      cutter: "partial",
      emphasis: true,
      renderingMode: "RASTER_ESC_POS",
      raster: {
        command: "GS_V_0",
        printableWidthDots: 576,
        dpi: 203,
        maxBandHeight: 128,
        maxHeightDots: 8192,
        maxBytes: 524288,
      },
      ...profileOverrides,
    },
  };
}

test("v3 printer bytes decode back to exactly the typeset bitmap the preview shows", () => {
  const j = job();
  const bytes = encodePrintDocument(j);
  const wire = parseRasterWire(bytes);
  const expected = renderRichForProfile(rich, j.profile.raster);
  assert.equal(wire.width, 576);
  assert.equal(wire.height, expected.height);
  assert.ok(wire.bands.every((band) => band.height <= 128));
  assert.ok(Buffer.from(expected.data).equals(wire.data), "printed pixels differ from preview");
  // Ends by feeding to the cutter and cutting.
  assert.deepEqual([...bytes.subarray(-4)], [29, 86, 66, 0]);
});

test("v3 prints over the Windows RAW spooler and at 300 dpi", () => {
  const windows = job({}, { id: "printer", transport: "WINDOWS", osPrinterName: "EPSON TM-T20" });
  assert.equal(parseRasterWire(encodePrintDocument(windows)).width, 576);
  const hi = job({ raster: { ...job().profile.raster, printableWidthDots: 832, dpi: 300 } });
  const wire = parseRasterWire(encodePrintDocument(hi));
  assert.equal(wire.width, 832);
  // Physical size is kept: laid out at the 203 dpi equivalent width (560 dots),
  // then 300/203 times as many rows.
  const base = renderRichForProfile(rich, { printableWidthDots: 560, dpi: 203 }).height;
  assert.ok(Math.abs(wire.height - Math.round((base * 300) / 203)) <= 2);
});

test("a text-mode fallback printer prints the ruled text, not the bitmap", () => {
  const j = job();
  const text = encodePrintDocument(j, {
    paperWidth: "80mm",
    encoding: "ascii",
    cutter: "partial",
  });
  assert.ok(text.includes(Buffer.from("KITCHEN ORDER")));
  assert.ok(!text.includes(Buffer.from([29, 118, 48, 0])));
});

test("v3 authorizations verify, and altered or downgraded envelopes are refused", () => {
  const config = {
    signingKey: "k".repeat(40),
    bridgeId: "bridge",
    tenantId: "tenant",
    branchId: "branch",
  };
  const sign = (value) => {
    const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    return {
      payload,
      signature: createHmac("sha256", config.signingKey).update(payload).digest("hex"),
    };
  };
  assert.equal(verifyPrintAuthorization(sign(job()), config).v, 3);
  for (const mutate of [
    (j) => (j.v = 2),
    (j) => delete j.rich,
    (j) => (j.rich.blocks[0].runs[0].s = "unknown"),
    (j) => (j.rich.paper = "58mm"),
    // A v3 logo must be a well-formed 1-bit image: wrong length, then too narrow.
    (j) => (j.logo = { width: 8, height: 1, data: "AAAAAAAA" }),
    (j) => (j.logo = { width: 7, height: 1, data: "AA==" }),
    (j) => (j.profile.raster.maxHeightDots = 256),
  ]) {
    const j = structuredClone(job());
    mutate(j);
    assert.throws(() => verifyPrintAuthorization(sign(j), config));
  }
  // A signed payload that was changed afterwards fails the HMAC.
  const proof = sign(job());
  const tampered = JSON.parse(Buffer.from(proof.payload, "base64url").toString());
  tampered.rich.blocks[3].runs[0].text = "ORDER #99999";
  assert.throws(
    () =>
      verifyPrintAuthorization(
        { ...proof, payload: Buffer.from(JSON.stringify(tampered)).toString("base64url") },
        config,
      ),
    /INVALID_AUTHORIZATION/,
  );
});

// 40 x 4 dots: a solid bar with a one-dot hole, so position and scale are checkable.
const logoBytes = Buffer.alloc(5 * 4, 0xff);
logoBytes[5] = 0x7f; // row 1, first dot white
const logo = { width: 40, height: 4, data: logoBytes.toString("base64") };

function dotsOf(bitmap) {
  const stride = bitmap.width >> 3;
  const on = (x, y) => (bitmap.data[y * stride + (x >> 3)] & (0x80 >> (x & 7))) !== 0;
  return on;
}

test("v3 receipts print the logo inside the typeset bitmap, centred above the header", () => {
  const j = { ...job(), documentType: "RECEIPT", logo };
  const bytes = encodePrintDocument(j);
  const wire = parseRasterWire(bytes);
  const expected = renderRichForProfile(withLogo(rich, logo), j.profile.raster);
  assert.ok(Buffer.from(expected.data).equals(wire.data), "printed pixels differ from preview");
  // Exactly the logo's height more than the document without it (+ pad and gap).
  const plain = renderRichForProfile(rich, j.profile.raster);
  assert.equal(wire.height, plain.height + 4 + 2 * 2 + 6);
  // Centred: the 40-dot bar sits in the middle of the 560 content dots.
  const on = dotsOf(wire);
  const left = 8 + Math.floor((560 - 40) / 2);
  const top = 4 + 2;
  assert.ok(on(left, top) && on(left + 39, top) && !on(left - 1, top) && !on(left + 40, top));
  assert.ok(!on(left, top + 1) && on(left + 1, top + 1), "the hole is where the image has it");
  // No separate GS v 0 logo image ahead of the bands: one bitmap, one width.
  assert.equal(wire.width, 576);
});

test("v3 logos are scaled to the paper and the composed document is size-checked", () => {
  const wide = { width: 384, height: 100, data: Buffer.alloc(48 * 100, 0xff).toString("base64") };
  const doc = withLogo({ ...rich, paper: "58mm" }, wide);
  validateRichDocument(doc);
  const bitmap = renderRichForProfile(doc, { printableWidthDots: 384, dpi: 203 });
  const on = dotsOf(bitmap);
  // 58mm caps the logo at 256 dots wide, keeping its aspect ratio (100 -> 66 rows).
  const row = 4 + 2 + 10;
  const black = Array.from({ length: 384 }, (_, x) => on(x, row)).filter(Boolean).length;
  assert.equal(black, 256);
  assert.equal(fitLogoForPaper(wide, "58mm").width, 256);
  assert.equal(fitLogoForPaper(wide, "58mm").height, 66);
  assert.equal(fitLogoForPaper(wide, "80mm"), wide);
  // A printer whose byte budget fits the document but not the logo is refused, so
  // the server can drop the logo and still print.
  const tight = job({ raster: { ...job().profile.raster, maxBytes: 4096 } });
  assert.throws(
    () => encodePrintDocument({ ...tight, documentType: "RECEIPT", logo: wide }),
    /RASTER_SIZE_LIMIT/,
  );
});

test("a text-mode printer on 58mm gets the logo as its own image, scaled to the paper", () => {
  const wide = { width: 384, height: 2, data: Buffer.alloc(96, 0xff).toString("base64") };
  const text = encodePrintDocument(
    { ...job(), documentType: "RECEIPT", logo: wide },
    {
      paperWidth: "58mm",
      encoding: "ascii",
      cutter: "partial",
    },
  );
  // ESC @, ESC a 1, GS v 0 0 with a 32-byte (256-dot) stride and 1 row.
  assert.deepEqual([...text.subarray(0, 13)], [27, 64, 27, 97, 1, 29, 118, 48, 0, 32, 0, 1, 0]);
});

test("image blocks are validated like every other block", () => {
  const block = { t: "image", w: 40, h: 4, data: logo.data };
  validateRichDocument({ ...rich, blocks: [block] });
  for (const bad of [
    { ...block, data: "AAAA" },
    { ...block, w: 400 },
    { ...block, h: 0 },
    { ...block, data: "<svg/>" + "A".repeat(21) },
    { ...block, align: "middle" },
    { ...block, maxWidth: 2 },
  ])
    assert.throws(() => validateRichDocument({ ...rich, blocks: [bad] }), /INVALID_RICH_DOCUMENT/);
});
