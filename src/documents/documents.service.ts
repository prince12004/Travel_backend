import { HttpStatus, Injectable, NotFoundException } from "@nestjs/common";
import type { PriceBreakdown } from "@travel/types";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import PDFDocument from "pdfkit";
import { AppError } from "../common/http";
import { PrismaService } from "../prisma/prisma.service";

/** Resolved at runtime (the server bundle keeps node_modules external). */
const fontDir = (() => {
  const require = createRequire(join(process.cwd(), "package.json"));
  return join(require.resolve("dejavu-fonts-ttf/package.json"), "..", "ttf");
})();
const FONT = join(fontDir, "DejaVuSans.ttf");
const BOLD = join(fontDir, "DejaVuSans-Bold.ttf");

const INK = "#1b2a30";
const MUTED = "#5b6b70";
const LINE = "#d9e0e2";
const BRAND = "#0f4c5c";

const inr = (amount: number) => `₹${Math.round(amount).toLocaleString("en-IN")}`;
const date = (value: Date | string | null | undefined) => (value ? new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—");

interface Site { name: string; suffix: string; address: string; phone: string; email: string }
interface Issuer { name: string; lines: string[]; logoPath?: string | null }

/** Renders a document to a Buffer. */
function render(draw: (doc: PDFKit.PDFDocument) => void, layout: "portrait" | "landscape" = "portrait") {
  return new Promise<Buffer>((done, fail) => {
    const doc = new PDFDocument({ size: "A4", layout, margin: layout === "landscape" ? 32 : 48, info: { Producer: "Travel platform", Creator: "Travel platform" } });
    // Ligatures (fi, fl) would make copied or searched text lose letters; keep kerning only.
    const text = doc.text.bind(doc) as (...args: unknown[]) => PDFKit.PDFDocument;
    (doc as unknown as { text: (...args: unknown[]) => PDFKit.PDFDocument }).text = (...args: unknown[]) => {
      const last = args[args.length - 1];
      const features = { liga: false, clig: false, kern: true };
      if (last && typeof last === "object") (last as { features?: unknown }).features ??= features;
      else args.push({ features });
      return text(...args);
    };
    doc.registerFont("body", FONT);
    doc.registerFont("bold", BOLD);
    doc.font("body").fillColor(INK);
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => done(Buffer.concat(chunks)));
    doc.on("error", fail);
    try {
      draw(doc);
      doc.end();
    } catch (error) {
      fail(error);
    }
  });
}

const width = (doc: PDFKit.PDFDocument) => doc.page.width - doc.page.margins.left - doc.page.margins.right;

/**
 * A report as a printable PDF table (A4 landscape). Columns share the width in
 * proportion to their longest value; long cells wrap; the header row repeats
 * on every page.
 */
export function tablePdf(title: string, subtitle: string, columns: { key: string; label: string }[], rows: Record<string, unknown>[]) {
  const cell = (value: unknown) => (value === null || value === undefined ? "" : value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === "number" ? value.toLocaleString("en-IN") : String(value));
  return render((doc) => {
    const total = width(doc);
    const weights = columns.map((column) => Math.min(40, Math.max(6, column.label.length, ...rows.slice(0, 200).map((row) => cell(row[column.key]).length))));
    const sum = weights.reduce((a, b) => a + b, 0);
    const widths = weights.map((weight) => (weight / sum) * total);
    const left = doc.page.margins.left;
    const size = columns.length > 8 ? 7 : 8;
    const drawRow = (values: string[], bold: boolean) => {
      doc.font(bold ? "bold" : "body").fontSize(size);
      const height = Math.max(...values.map((value, index) => doc.heightOfString(value || " ", { width: widths[index] - 6 }))) + 6;
      if (doc.y + height > doc.page.height - doc.page.margins.bottom) { doc.addPage(); if (!bold) drawRow(columns.map((column) => column.label), true); }
      const top = doc.y;
      if (bold) doc.rect(left, top, total, height).fill("#eef3f4").fillColor(INK);
      let x = left;
      values.forEach((value, index) => { doc.fillColor(bold ? BRAND : INK).text(value, x + 3, top + 3, { width: widths[index] - 6 }); x += widths[index]; });
      doc.moveTo(left, top + height).lineTo(left + total, top + height).strokeColor(LINE).lineWidth(0.5).stroke();
      doc.x = left; doc.y = top + height;
    };
    doc.font("bold").fontSize(16).fillColor(INK).text(title);
    doc.font("body").fontSize(9).fillColor(MUTED).text(subtitle).moveDown(0.8);
    drawRow(columns.map((column) => column.label), true);
    if (!rows.length) doc.font("body").fontSize(9).fillColor(MUTED).text("No rows for this period.", left, doc.y + 6);
    for (const row of rows) drawRow(columns.map((column) => cell(row[column.key])), false);
  }, "landscape");
}

function header(doc: PDFKit.PDFDocument, issuer: Issuer, title: string, meta: [string, string][]) {
  const left = doc.page.margins.left;
  const top = doc.y;
  let textLeft = left;
  if (issuer.logoPath && existsSync(issuer.logoPath)) {
    try {
      doc.image(issuer.logoPath, left, top, { fit: [90, 48] });
      textLeft = left + 100;
    } catch {
      // An unreadable logo shouldn't stop the document.
    }
  }
  doc.font("bold").fontSize(15).fillColor(BRAND).text(issuer.name, textLeft, top, { width: 260 });
  doc.font("body").fontSize(8.5).fillColor(MUTED);
  for (const line of issuer.lines.filter(Boolean)) doc.text(line, textLeft, undefined, { width: 260 });
  const leftBottom = doc.y;

  doc.font("bold").fontSize(18).fillColor(INK).text(title, left, top, { width: width(doc), align: "right" });
  doc.font("body").fontSize(9);
  for (const [label, value] of meta) doc.fillColor(INK).text(`${label}: ${value}`, left, undefined, { width: width(doc), align: "right" });
  doc.y = Math.max(leftBottom, doc.y) + 14;
  rule(doc);
}

function rule(doc: PDFKit.PDFDocument, gap = 12) {
  doc.moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).lineWidth(0.7).strokeColor(LINE).stroke();
  doc.y += gap;
}

function heading(doc: PDFKit.PDFDocument, text: string) {
  doc.moveDown(0.4).font("bold").fontSize(10).fillColor(INK).text(text.toUpperCase(), doc.page.margins.left, undefined, { characterSpacing: 0.6 });
  doc.moveDown(0.3).font("body").fontSize(9.5);
}

/** Two-column rows: label on the left, amount right-aligned. */
function amountRow(doc: PDFKit.PDFDocument, label: string, amount: string, options: { bold?: boolean; detail?: string } = {}) {
  const left = doc.page.margins.left;
  const y = doc.y;
  doc.font(options.bold ? "bold" : "body").fontSize(options.bold ? 11 : 9.5).fillColor(INK).text(label, left, y, { width: width(doc) - 120 });
  const after = doc.y;
  doc.text(amount, left + width(doc) - 120, y, { width: 120, align: "right" });
  doc.y = after;
  if (options.detail) doc.font("body").fontSize(8.5).fillColor(MUTED).text(options.detail, left, undefined, { width: width(doc) - 120 });
  doc.moveDown(0.25);
}

function keyValues(doc: PDFKit.PDFDocument, rows: [string, string][]) {
  const left = doc.page.margins.left;
  for (const [label, value] of rows) {
    const y = doc.y;
    doc.font("body").fontSize(9).fillColor(MUTED).text(label, left, y, { width: 120 });
    doc.fillColor(INK).text(value || "—", left + 125, y, { width: width(doc) - 125 });
    doc.moveDown(0.2);
  }
}

function footer(doc: PDFKit.PDFDocument, text: string) {
  doc.moveDown(1.2);
  rule(doc, 8);
  doc.font("body").fontSize(8).fillColor(MUTED).text(text, doc.page.margins.left, undefined, { width: width(doc) });
}

@Injectable()
export class DocumentsService {
  constructor(private readonly prisma: PrismaService) {}

  private async company(): Promise<Issuer> {
    const site = (await this.prisma.systemSetting.findUnique({ where: { key: "site" } }))?.value as Site | undefined;
    return { name: site ? `${site.name} ${site.suffix}`.trim() : "Travel", lines: site ? [site.address, `${site.phone} · ${site.email}`] : [] };
  }

  /** Maps an uploaded public image URL back to its file, so it can be embedded. */
  private uploadPath(url: string | null | undefined) {
    if (!url) return null;
    const match = url.match(/\/uploads\/(.+)$/);
    return match && !match[1].includes("..") ? resolve(process.cwd(), "uploads", "public", match[1]) : null;
  }

  private async booking(where: { reference: string; userId?: string; email?: string; agentId?: string }) {
    const booking = await this.prisma.booking.findFirst({
      where: { reference: where.reference, ...(where.agentId ? { agentId: where.agentId } : {}), ...(where.userId ? { OR: [{ userId: where.userId }, { contactEmail: where.email }] } : {}) },
      include: { items: true, travellers: true, invoices: { orderBy: { issuedAt: "desc" } } },
    });
    if (!booking) throw new NotFoundException({ message: "Booking not found", code: "NOT_FOUND" });
    return booking;
  }

  /** Tax invoice once paid, otherwise the proforma, if one has been issued. */
  async invoice(scope: { reference: string; userId?: string; email?: string; agentId?: string }, number?: string) {
    const booking = await this.booking(scope);
    const invoice = (number ? booking.invoices.find((item) => item.number === number) : null) ?? booking.invoices.find((item) => item.kind === "TAX") ?? booking.invoices[0];
    if (!invoice) throw new AppError("No invoice has been issued for this booking yet.", HttpStatus.NOT_FOUND, "NO_INVOICE");
    const price = booking.priceSnapshot as unknown as PriceBreakdown;
    const issuer = await this.company();
    const title = invoice.kind === "TAX" ? "Tax invoice" : "Proforma invoice";
    const buffer = await render((doc) => {
      header(doc, issuer, title, [["Invoice no.", invoice.number], ["Date", date(invoice.issuedAt)], ["Booking", booking.reference]]);
      heading(doc, "Billed to");
      doc.text(booking.contactName).fillColor(MUTED).text(`${booking.contactEmail} · ${booking.contactMobile}`).fillColor(INK);
      heading(doc, "Booking");
      doc.font("bold").text(booking.title).font("body").fillColor(MUTED).text(booking.subtitle).fillColor(INK);
      if (booking.travelStart) doc.text(`Travel: ${date(booking.travelStart)}${booking.travelEnd ? ` – ${date(booking.travelEnd)}` : ""}`);
      heading(doc, "Charges");
      for (const line of price.lines ?? []) amountRow(doc, line.label, `${line.kind === "discount" ? "− " : ""}${inr(line.amount)}`, { detail: line.detail });
      rule(doc, 6);
      amountRow(doc, "Total", inr(price.total ?? booking.totalAmount), { bold: true });
      if (invoice.kind === "PROFORMA") doc.moveDown(0.5).font("body").fontSize(9).fillColor(MUTED).text("This proforma invoice is a request for payment, not a tax invoice. A tax invoice is issued once payment is received.");
      footer(doc, `${issuer.name}. Tax amounts follow the rates configured for the business; consult your accountant for GST treatment. Generated ${date(new Date())}.`);
    });
    return { buffer, filename: `${invoice.number}.pdf` };
  }

  /** Travel voucher, only for confirmed bookings. */
  async voucher(scope: { reference: string; userId?: string; email?: string; agentId?: string }) {
    const booking = await this.booking(scope);
    if (booking.status !== "CONFIRMED") throw new AppError("Vouchers are issued once a booking is confirmed.", HttpStatus.CONFLICT, "NOT_CONFIRMED");
    const issuer = await this.company();
    const buffer = await render((doc) => {
      header(doc, issuer, "Travel voucher", [["Booking", booking.reference], ["Status", "Confirmed"], ["Issued", date(new Date())]]);
      heading(doc, "Trip");
      doc.font("bold").fontSize(12).text(booking.title).font("body").fontSize(9.5).fillColor(MUTED).text(booking.subtitle).fillColor(INK);
      doc.moveDown(0.4);
      keyValues(doc, [["Travel dates", booking.travelStart ? `${date(booking.travelStart)}${booking.travelEnd ? ` – ${date(booking.travelEnd)}` : ""}` : "—"], ["Lead guest", booking.contactName], ["Contact", `${booking.contactMobile} · ${booking.contactEmail}`]]);
      heading(doc, "Included");
      for (const item of booking.items) doc.font("bold").text(item.label).font("body").fillColor(MUTED).text(item.detail ?? "").fillColor(INK).moveDown(0.3);
      heading(doc, "Travellers");
      for (const traveller of booking.travellers) doc.text(`${traveller.title} ${traveller.firstName} ${traveller.lastName}  (${traveller.type})`);
      footer(doc, `Show this voucher (printed or on your phone) with a government photo ID at check-in. Questions: ${issuer.lines[1] ?? issuer.name}.`);
    });
    return { buffer, filename: `voucher-${booking.reference}.pdf` };
  }

  /** The agent's branded quotation: agency details and selling prices only. */
  async quotation(agentId: string, id: string) {
    const quotation = await this.prisma.agentQuotation.findFirst({ where: { id, agentId }, include: { customer: true, items: true, agent: { include: { user: { select: { email: true, mobile: true } } } } } });
    if (!quotation) throw new NotFoundException({ message: "Quotation not found", code: "NOT_FOUND" });
    const agent = quotation.agent;
    const issuer: Issuer = { name: agent.agencyName, lines: [agent.address, [agent.user.mobile, agent.user.email].filter(Boolean).join(" · "), agent.gstin ? `GSTIN ${agent.gstin}` : ""], logoPath: this.uploadPath(agent.logoUrl) };
    const buffer = await render((doc) => {
      header(doc, issuer, "Quotation", [["Reference", quotation.reference], ["Issued", date(quotation.createdAt)], ["Valid until", date(quotation.validUntil)]]);
      heading(doc, "Prepared for");
      doc.text(quotation.customer.name).fillColor(MUTED).text([quotation.customer.mobile, quotation.customer.email].filter(Boolean).join(" · ")).fillColor(INK);
      heading(doc, "Itinerary and price");
      for (const item of quotation.items) amountRow(doc, item.label, inr(item.sellAmount), { detail: item.detail ?? undefined });
      rule(doc, 6);
      amountRow(doc, "Total (taxes and fees included)", inr(quotation.sellAmount), { bold: true });
      if (quotation.notes) { heading(doc, "Notes"); doc.text(quotation.notes); }
      footer(doc, "Prices and availability are confirmed at the time of booking. This quotation is valid until the date shown.");
    });
    return { buffer, filename: `${quotation.reference}.pdf` };
  }
}

/** Shared by controllers: sends a generated PDF inline. */
export function sendPdf(response: import("express").Response, file: { buffer: Buffer; filename: string }, download = false) {
  response.setHeader("Content-Type", "application/pdf");
  response.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${file.filename}"`);
  response.setHeader("Cache-Control", "private, no-store");
  response.send(file.buffer);
}

