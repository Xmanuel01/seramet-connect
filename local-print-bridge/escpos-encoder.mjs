import { solidRuleLines } from "../printing-core/solid-rules.mjs";

const ESC = 0x1b;
const GS = 0x1d;
const FS = 0x1c;

// CP437 (ESC t 0, the ESC/POS default page) box-drawing bytes.
const CP437 = {
  "─": 0xc4,
  "│": 0xb3,
  "┌": 0xda,
  "┐": 0xbf,
  "└": 0xc0,
  "┘": 0xd9,
  "├": 0xc3,
  "┤": 0xb4,
  "┬": 0xc2,
  "┴": 0xc1,
  "┼": 0xc5,
  "═": 0xcd,
  "╒": 0xd5,
  "╕": 0xb8,
  "╘": 0xd4,
  "╛": 0xbe,
  "╞": 0xc6,
  "╡": 0xb5,
  "╤": 0xd1,
  "╧": 0xcf,
  "╪": 0xd8,
};

// ESC 3 0: the feed becomes the character height, so the box glyphs of one
// row meet the next. ESC 2 restores the printer's default spacing.
const NO_SPACING = [ESC, 0x33, 0];
const DEFAULT_SPACING = [ESC, 0x32];

// Headings of the approved KOT, BOT, invoice and receipt layouts. Text mode
// only: raster layouts keep printing-core's isStrongLine, which the server and
// every installed bridge must agree on for the document integrity check.
const APPROVED_HEADINGS =
  /^(INVOICE|BILL|GENERAL INSTRUCTIONS|END OF (KITCHEN|BAR) ORDER|PAYMENT DETAILS|PAY WITH M-PESA|SCAN TO PAY WITH M-PESA|SCU INFORMATION|eTIMS (VERIFY|PENDING)|eTIMS SANDBOX - NOT A VALID TAX RECEIPT|DO NOT PREPARE THESE ITEMS|THANK YOU FOR YOUR BUSINESS|RECEIPT(\s+\[ PAID \])?|(NEW ORDER|ADDED ITEMS|CANCELLED|REPRINT)\s+(KITCHEN|BAR))$/;

export function isStrongText(line, index) {
  const text = line.trim();
  return (
    index === 0 ||
    APPROVED_HEADINGS.test(text) ||
    /^(ORDER #|GRAND TOTAL\s|BALANCE DUE\s|(INV|RCPT) #)/.test(text) ||
    // How to pay and how much, printed under the grand total: the branch's
    // M-Pesa till, paybill or Pochi line, and the amount to pay or paid.
    /^(Buy Goods Till|M-Pesa Paybill|Paybill|Pochi la Biashara|Account|Amount|Amount Paid): /.test(
      text,
    ) ||
    /^Till No\. \S/.test(text) ||
    /^TABLE: /.test(text) ||
    /^\d+(\.\d+)? x \S/.test(line) ||
    // The item table's column headings.
    /^\|\s*QTY\s*\|/.test(line) ||
    /^(BILL|RECEIPT|TAX INVOICE|PAID|DUPLICATE COPY)$/.test(line.trim()) ||
    /^(KITCHEN ORDER|BAR ORDER|KDS ORDER|KOT #|BAR #)/.test(line.trim()) ||
    /^\|\s*TOTAL\s*\|/.test(line) ||
    /SPECIAL REQUEST|ALLERG(?:Y|EN|IC)|REPRINT/.test(line.toUpperCase())
  );
}

// Document titles printed at double width and height (GS ! 0x11), as the
// image layout prints them larger than the body.
const TITLES = /^(INVOICE|BILL|TAX INVOICE|RECEIPT|KITCHEN ORDER|BAR ORDER)$/;
const DOUBLE = [GS, 0x21, 0x11];
const DOUBLE_HEIGHT = [GS, 0x21, 0x01];
const SINGLE = [GS, 0x21, 0x00];

/**
 * A title line ("INVOICE" centred, or "RECEIPT ... [ PAID ]") laid out at
 * double size within the same paper width, or null for any other line.
 */
export function titleLine(line, columns, tallOnly = false) {
  const scale = tallOnly ? 1 : 2;
  const size = tallOnly ? DOUBLE_HEIGHT : undefined;
  const text = line.trim();
  const spread = /^(RECEIPT)(\s+)(\[ PAID \])$/.exec(line);
  if (spread) {
    const gap = columns - spread[1].length * scale - spread[3].length;
    return gap > 0
      ? {
          before: "",
          title: spread[1],
          after: " ".repeat(gap) + spread[3],
          ...(size ? { size } : {}),
        }
      : null;
  }
  if (!TITLES.test(text) || text.length * scale > columns) return null;
  const centred = line.startsWith(" ");
  const before = centred ? " ".repeat(Math.floor((columns - text.length * scale) / 2)) : "";
  return { before, title: text, after: "", ...(size ? { size } : {}) };
}

const FINANCIAL_DOCUMENTS = new Set(["INVOICE", "TAX_INVOICE", "BILL", "RECEIPT", "TEST"]);
const FINANCIAL_TITLE = /^(INVOICE|TAX INVOICE|BILL|RECEIPT(?:\s+\[ PAID \])?)$/;

/** Find the restaurant heading before an approved financial document's title, not its copy banner. */
function financialHeaderIndex(lines, documentType) {
  if (!FINANCIAL_DOCUMENTS.has(documentType)) return -1;
  const title = lines.findIndex((line) => FINANCIAL_TITLE.test(line.ascii.trim()));
  if (title <= 0) return -1;
  return lines.findIndex((line, index) => {
    const name = line.ascii.trim();
    return (
      index < title &&
      name &&
      !line.ruled &&
      !/^[+|=\-]/.test(name) &&
      !/^(DUPLICATE COPY|PRINTER TEST|TEST PRINT|REPRINTED BY:)/i.test(name)
    );
  });
}

/** Never wrap or clip a restaurant name just to make it larger. */
function businessTitleLine(line, columns, headingSize) {
  const title = line.trim();
  const doubleWidth = headingSize !== "TALL" && title.length * 2 <= columns;
  const width = title.length * (doubleWidth ? 2 : 1);
  return {
    before: " ".repeat(Math.max(0, Math.floor((columns - width) / 2))),
    title,
    after: "",
    size: doubleWidth ? DOUBLE : DOUBLE_HEIGHT,
  };
}

/** Upper-case field labels ("CUSTOMER:", "| DATE:") as separate runs, so they print bold. */
const LABEL = /(^ *|\| )([A-Z][A-Z .]{0,22}:)(?= |$)/g;
export function labelRuns(text) {
  const runs = [];
  let at = 0;
  for (const match of text.matchAll(LABEL)) {
    const start = match.index + match[1].length;
    if (start > at) runs.push({ text: text.slice(at, start), bold: false });
    runs.push({ text: match[2], bold: true });
    at = start + match[2].length;
  }
  if (at < text.length) runs.push({ text: text.slice(at), bold: false });
  return runs.length ? runs : [{ text, bold: false }];
}

/**
 * Feed to the cutter and cut (GS V 66/65 0), or, with no cutter, feed five
 * lines so the last printed line clears the tear bar.
 */
export function finishCommands(cutter) {
  if (cutter === "partial") return Buffer.from([GS, 0x56, 66, 0]);
  if (cutter === "full") return Buffer.from([GS, 0x56, 65, 0]);
  if (cutter === "none") return Buffer.from([ESC, 0x64, 5]);
  throw new Error("UNSUPPORTED_CUTTER");
}

/**
 * A validated 1-bit logo, centred (ESC a 1) as one GS v 0 image, then a line
 * feed and left alignment again (ESC a 0) for the document below it.
 */
export function logoCommands(logo) {
  const stride = Math.ceil(logo.width / 8);
  return Buffer.concat([
    Buffer.from([ESC, 0x61, 1, GS, 0x76, 0x30, 0]),
    Buffer.from([stride & 255, stride >> 8, logo.height & 255, logo.height >> 8]),
    Buffer.from(logo.data, "base64"),
    Buffer.from([0x0a, ESC, 0x61, 0]),
  ]);
}

export function encodeEscPos(content, profile, documentType) {
  if (!["58mm", "80mm"].includes(profile.paperWidth) || profile.encoding !== "ascii") {
    throw new Error("UNSUPPORTED_PRINTER_PROFILE");
  }
  if (![undefined, "SOLID", "ASCII"].includes(profile.ruleStyle))
    throw new Error("UNSUPPORTED_RULE_STYLE");
  if (
    profile.textColumns !== undefined &&
    (profile.paperWidth !== "80mm" ||
      !Number.isInteger(profile.textColumns) ||
      profile.textColumns < 42 ||
      profile.textColumns > 46)
  )
    throw new Error("UNSUPPORTED_TEXT_COLUMNS");
  if (![undefined, "STANDARD", "TALL", "LARGE"].includes(profile.headingSize))
    throw new Error("UNSUPPORTED_HEADING_SIZE");
  const headingSize = FINANCIAL_DOCUMENTS.has(documentType)
    ? (profile.headingSize ?? "LARGE")
    : "LARGE";
  const columns = profile.paperWidth === "58mm" ? 32 : (profile.textColumns ?? 42);
  // Font A fits 48 characters on standard 80mm paper. Use balanced safe
  // margins within the printable area; legacy 42-column jobs keep their indent.
  const indent = profile.paperWidth === "80mm" ? " ".repeat(Math.floor((48 - columns) / 2)) : "";
  const solid = profile.ruleStyle !== "ASCII";
  // User-controlled strings never become device commands. Unsupported glyphs
  // are visible replacement characters, not silently dropped control bytes.
  const safe = content.replace(/[^\x20-\x7e\n]/g, "?");
  const source = solid ? solidRuleLines(safe) : null;
  const lines = safe.split("\n").flatMap((line, index) => {
    // Ruled lines already fit the paper; only plain text is wrapped.
    if (source?.ruled[index] && line.length <= columns)
      return [{ text: source.lines[index], ascii: line, ruled: true }];
    const result = [];
    while (line.length > columns) {
      const space = line.lastIndexOf(" ", columns);
      const split = space > 0 ? space : columns;
      result.push(line.slice(0, split));
      line = line.slice(split).trimStart();
    }
    return [...result, line].map((text) => ({ text, ascii: text, ruled: false }));
  });
  // ESC @ resets; FS . leaves Chinese/Kanji double-byte mode, which some
  // clones default to, so CP437 bytes above 0x7F print as single glyphs.
  const buffers = [
    Buffer.from([ESC, 0x40, ...(solid ? [FS, 0x2e, ESC, 0x74, 0] : []), ESC, 0x61, 0]),
  ];
  let spacing = "default";
  const businessHeader = profile.emphasis ? financialHeaderIndex(lines, documentType) : -1;
  for (const [index, line] of lines.entries()) {
    const wanted = line.ruled && lines[index + 1]?.ruled ? "none" : "default";
    if (wanted !== spacing) {
      buffers.push(Buffer.from(wanted === "none" ? NO_SPACING : DEFAULT_SPACING));
      spacing = wanted;
    }
    // Emphasis is chosen from the sanitized ASCII, never from embedded control
    // codes, and covers text only so bold rows keep the same thin borders.
    const strong =
      profile.emphasis && (index === businessHeader || isStrongText(line.ascii, index));
    const title =
      index === businessHeader && headingSize !== "STANDARD"
        ? businessTitleLine(line.ascii, columns, headingSize)
        : profile.emphasis &&
            !line.ruled &&
            (!FINANCIAL_TITLE.test(line.ascii.trim()) || headingSize !== "STANDARD")
          ? titleLine(
              line.ascii,
              columns,
              FINANCIAL_TITLE.test(line.ascii.trim()) && headingSize === "TALL",
            )
          : null;
    if (title) {
      buffers.push(
        Buffer.from(indent + title.before, "ascii"),
        Buffer.from([...(title.size ?? DOUBLE), ESC, 0x45, 1]),
        Buffer.from(title.title, "ascii"),
        Buffer.from([ESC, 0x45, 0, ...SINGLE]),
      );
      if (title.after)
        buffers.push(
          Buffer.from([ESC, 0x45, 1]),
          Buffer.from(title.after, "ascii"),
          Buffer.from([ESC, 0x45, 0]),
        );
      buffers.push(Buffer.from("\n", "ascii"));
      continue;
    }
    const runs = line.text.match(/[─-╿]+|[^─-╿]+/g) ?? [""];
    // The indent joins the first text run, so it never splits a line in two.
    if (indent) {
      if (CP437[runs[0][0]] === undefined) runs[0] = indent + runs[0];
      else buffers.push(Buffer.from(indent, "ascii"));
    }
    for (const run of runs) {
      if (CP437[run[0]] !== undefined) {
        buffers.push(Buffer.from([...run].map((glyph) => CP437[glyph])));
      } else if (strong) {
        buffers.push(
          Buffer.from([ESC, 0x45, 1]),
          Buffer.from(run, "ascii"),
          Buffer.from([ESC, 0x45, 0]),
        );
      } else if (profile.emphasis && !line.ruled) {
        for (const part of labelRuns(run))
          buffers.push(
            ...(part.bold
              ? [
                  Buffer.from([ESC, 0x45, 1]),
                  Buffer.from(part.text, "ascii"),
                  Buffer.from([ESC, 0x45, 0]),
                ]
              : [Buffer.from(part.text, "ascii")]),
          );
      } else {
        buffers.push(Buffer.from(run, "ascii"));
      }
    }
    buffers.push(Buffer.from("\n", "ascii"));
  }
  if (spacing !== "default") buffers.push(Buffer.from(DEFAULT_SPACING));
  buffers.push(finishCommands(profile.cutter));
  return Buffer.concat(buffers);
}
