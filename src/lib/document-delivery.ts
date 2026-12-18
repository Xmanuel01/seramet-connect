import { formatDateTime, formatMoney } from "@/lib/currency";
import { SerametPrintService } from "@/lib/seramet-print-service";

export type InvoiceLine = {
  description: string;
  quantity: number;
  unitPrice: number;
};

export type InvoiceDeliveryRecord = {
  id: string;
  customer: string;
  branch: string;
  issued: string;
  due: string;
  amount: number;
  paid: number;
  status: string;
  email?: string;
  phone?: string;
  lines?: InvoiceLine[];
};

export type DeliveryChannel = "PDF" | "Email" | "WhatsApp";

export type DeliveryLogEntry = {
  id: string;
  invoiceId: string;
  channel: DeliveryChannel;
  destination: string;
  createdAt: string;
  status: "Prepared" | "Opened";
};

export function createInvoicePdfBlob(invoice: InvoiceDeliveryRecord) {
  return new Blob([createInvoicePdfBytes(invoice)], { type: "application/pdf" });
}

export function createInvoicePdfBytes(invoice: InvoiceDeliveryRecord) {
  const lines = invoice.lines ?? [];
  const identity = SerametPrintService.getBranchHardwareProfile(invoice.branch).printIdentity;
  const outstanding = invoice.amount - invoice.paid;
  const contact = identity.receiptContact;
  const payTo = identity.payTo ?? [];
  const instructions = identity.paymentInstructions.filter(
    (line) =>
      !payTo.some((detail) => {
        const number = detail.split(": ").at(-1)?.trim();
        return number && line.includes(number);
      }),
  );
  const header = [
    identity.branchName,
    contact?.location || identity.address,
    (contact?.phone || identity.phone) && `Tel: ${contact?.phone || identity.phone}`,
    identity.email,
    ...(contact?.socials ?? []),
    identity.pin && `PIN: ${identity.pin}`,
  ]
    .filter((value) => value && value !== "-")
    .flatMap((value) => value.match(/.{1,42}(?:\s|$)|.{1,42}/g) ?? []);
  const pages: string[] = [];
  const content: string[] = [];
  const write = (x: number, y: number, value: string, size = 10, bold = false) =>
    content.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x} ${y} Td (${pdfText(value)}) Tj ET`);
  write(50, 790, identity.businessName, 16, true);
  write(405, 790, "TAX INVOICE", 16, true);
  header.forEach((line, index) => write(50, 768 - index * 14, line));
  write(405, 768, invoice.id);
  write(405, 754, `Date: ${invoice.issued}`);
  write(405, 740, `Due Date: ${invoice.due}`);
  let y = 768 - Math.max(3, header.length) * 14 - 12;
  write(50, y, "BILL TO", 10, true);
  write(300, y, "SERVICE INFO", 10, true);
  write(50, y - 15, invoice.customer);
  write(300, y - 15, `Branch: ${invoice.branch}`);
  y -= 45;
  const nextPage = () => {
    pages.push(content.join("\n"));
    content.length = 0;
    write(50, 790, identity.businessName, 16, true);
    write(405, 790, invoice.id, 11, true);
    y = 750;
  };
  const headings = () => {
    write(50, y, "QTY", 10, true);
    write(95, y, "DESCRIPTION", 10, true);
    write(330, y, "UNIT PRICE", 10, true);
    write(448, y, "AMOUNT", 10, true);
  };
  headings();
  if (!lines.length) write(50, (y -= 16), "No line items recorded on this invoice");
  for (const line of lines) {
    const parts = line.description.match(/.{1,30}(?:\s|$)|.{1,30}/g) ?? [""];
    parts.forEach((part, index) => {
      if (y < 65) {
        nextPage();
        headings();
      }
      y -= 16;
      if (!index) {
        write(50, y, String(line.quantity));
        write(330, y, formatMoney(line.unitPrice));
        write(448, y, formatMoney(line.quantity * line.unitPrice));
      }
      write(95, y, part);
    });
  }
  if (y < 210 + payTo.length * 16) nextPage();
  y -= 26;
  write(50, y, "GRAND TOTAL", 12, true);
  write(405, y, formatMoney(invoice.amount), 12, true);
  content.push(`0.6 w 50 ${y - 6} m 545 ${y - 6} l S`);
  y -= 6;
  for (const line of payTo) write(50, (y -= 16), line, 11, true);
  y -= 6;
  for (const [label, value] of [
    ["PAID", formatMoney(invoice.paid)],
    ["OUTSTANDING", formatMoney(outstanding)],
    ["STATUS", invoice.status],
  ] as const) {
    write(50, (y -= 16), label);
    write(405, y, value);
  }
  if (instructions.length) write(50, (y -= 24), "PAYMENT INFORMATION", 10, true);
  for (const line of instructions) {
    if (y < 115) nextPage();
    write(50, (y -= 15), line);
  }
  write(390, y - 25, "THANK YOU", 10, true);
  write(390, y - 55, "Authorised Signatory");
  return buildPdf([...pages, content.join("\n")]);
}

export function invoiceEmailLink(invoice: InvoiceDeliveryRecord) {
  const identity = SerametPrintService.getBranchHardwareProfile(invoice.branch).printIdentity;
  const subject = encodeURIComponent(`Invoice ${invoice.id} from ${identity.businessName}`);
  const body = encodeURIComponent(invoiceDeliveryMessage(invoice, "email"));
  return `mailto:${invoice.email ?? ""}?subject=${subject}&body=${body}`;
}

export function invoiceWhatsAppLink(invoice: InvoiceDeliveryRecord) {
  const phone = (invoice.phone ?? "").replace(/\D/g, "");
  const text = encodeURIComponent(invoiceDeliveryMessage(invoice, "whatsapp"));
  return `https://wa.me/${phone}?text=${text}`;
}

export function invoiceDeliveryMessage(
  invoice: InvoiceDeliveryRecord,
  channel: "email" | "whatsapp",
) {
  const outstanding = invoice.amount - invoice.paid;
  const action =
    channel === "email" ? "Please find your invoice details below." : "Invoice details:";
  return [
    action,
    `Invoice: ${invoice.id}`,
    `Customer: ${invoice.customer}`,
    `Branch: ${invoice.branch}`,
    `Amount: ${formatMoney(invoice.amount)}`,
    `Outstanding: ${formatMoney(outstanding)}`,
    `Due: ${invoice.due}`,
    "PDF copy can be downloaded from Seramet.",
  ].join("\n");
}

export function createDeliveryLog(
  invoice: InvoiceDeliveryRecord,
  channel: DeliveryChannel,
  destination: string,
): DeliveryLogEntry {
  return {
    id: `DLV-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`.toUpperCase(),
    invoiceId: invoice.id,
    channel,
    destination,
    createdAt: formatDateTime(new Date(), { hour12: false }),
    status: "Opened",
  };
}

function buildPdf(pages: string[]) {
  const encoder = new TextEncoder();
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    ...pages.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`,
      `<< /Length ${encoder.encode(content).length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(encoder.encode(pdf).length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = encoder.encode(pdf).length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return encoder.encode(pdf);
}

function pdfText(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
