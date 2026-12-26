import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export type DocColumn = { key: string; label: string; width: number; align?: 'left' | 'right' | 'center' };

export type BusinessDocument = {
  title: string;
  number: string;
  organizationName: string;
  subtitle?: string | null;
  status?: string | null;
  parties?: { label: string; lines: (string | null | undefined)[] }[];
  meta?: [string, string | null | undefined][];
  columns: DocColumn[];
  rows: Record<string, string | number | null | undefined>[];
  totals?: [string, string][];
  sections?: { heading: string; body: string | null | undefined }[];
  qrPayload?: string | null;
  footer?: string | null;
};

/** Renders a printable A4 business document (PO, GRN, return note, report) to a PDF buffer. */
export async function renderDocument(doc: BusinessDocument): Promise<Buffer> {
  const pdf = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: `${doc.title} ${doc.number}` } });
  const chunks: Buffer[] = [];
  pdf.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);
  });

  const left = pdf.page.margins.left;
  const right = pdf.page.width - pdf.page.margins.right;
  const width = right - left;

  pdf.font('Helvetica-Bold').fontSize(16).fillColor('#111').text(doc.organizationName, left, 40, { width: width - 90 });
  pdf.font('Helvetica').fontSize(10).fillColor('#555').text(doc.title.toUpperCase(), { width: width - 90 });
  pdf.font('Helvetica-Bold').fontSize(12).fillColor('#111').text(doc.number, { width: width - 90 });
  if (doc.subtitle) pdf.font('Helvetica').fontSize(9).fillColor('#555').text(doc.subtitle, { width: width - 90 });
  if (doc.status) pdf.font('Helvetica').fontSize(9).fillColor('#555').text(`Status: ${doc.status.replace(/_/g, ' ')}`);

  if (doc.qrPayload) {
    const png = await QRCode.toBuffer(doc.qrPayload, { margin: 0, width: 160, errorCorrectionLevel: 'M' });
    pdf.image(png, right - 80, 36, { width: 80 });
  }

  let y = Math.max(pdf.y, 125) + 10;
  if (doc.parties && doc.parties.length > 0) {
    const colW = width / doc.parties.length;
    let maxY = y;
    doc.parties.forEach((party, i) => {
      const x = left + i * colW;
      pdf.font('Helvetica-Bold').fontSize(9).fillColor('#333').text(party.label, x, y, { width: colW - 10 });
      pdf.font('Helvetica').fontSize(9).fillColor('#111');
      for (const line of party.lines.filter((l): l is string => Boolean(l))) pdf.text(line, x, pdf.y, { width: colW - 10 });
      maxY = Math.max(maxY, pdf.y);
    });
    y = maxY + 12;
  }

  if (doc.meta && doc.meta.length > 0) {
    const entries = doc.meta.filter((m): m is [string, string] => Boolean(m[1]));
    const perRow = 3;
    const cell = width / perRow;
    for (let i = 0; i < entries.length; i += perRow) {
      entries.slice(i, i + perRow).forEach(([label, value], j) => {
        pdf.font('Helvetica').fontSize(8).fillColor('#666').text(label, left + j * cell, y, { width: cell - 8 });
        pdf.font('Helvetica-Bold').fontSize(9).fillColor('#111').text(value, left + j * cell, y + 10, { width: cell - 8 });
      });
      y += 28;
    }
    y += 4;
  }

  const totalUnits = doc.columns.reduce((s, c) => s + c.width, 0);
  const widths = doc.columns.map((c) => (c.width / totalUnits) * width);
  const drawHeader = () => {
    pdf.rect(left, y, width, 18).fill('#f1f3f5');
    let x = left;
    doc.columns.forEach((c, i) => {
      pdf.font('Helvetica-Bold').fontSize(8).fillColor('#333').text(c.label, x + 4, y + 5, { width: widths[i]! - 8, align: c.align ?? 'left' });
      x += widths[i]!;
    });
    y += 20;
  };
  drawHeader();
  for (const row of doc.rows) {
    pdf.font('Helvetica').fontSize(8);
    const heights = doc.columns.map((c, i) => pdf.heightOfString(String(row[c.key] ?? ''), { width: widths[i]! - 8 }));
    const h = Math.max(...heights, 10) + 6;
    if (y + h > pdf.page.height - 80) {
      pdf.addPage();
      y = 40;
      drawHeader();
    }
    let x = left;
    doc.columns.forEach((c, i) => {
      pdf.fillColor('#111').text(String(row[c.key] ?? ''), x + 4, y + 3, { width: widths[i]! - 8, align: c.align ?? 'left' });
      x += widths[i]!;
    });
    y += h;
    pdf.moveTo(left, y).lineTo(right, y).lineWidth(0.5).strokeColor('#e5e7eb').stroke();
  }

  if (doc.totals && doc.totals.length > 0) {
    y += 8;
    for (const [label, value] of doc.totals) {
      if (y > pdf.page.height - 60) {
        pdf.addPage();
        y = 40;
      }
      const bold = label.toLowerCase().includes('total') && !label.toLowerCase().includes('sub');
      pdf.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor('#111');
      pdf.text(label, right - 240, y, { width: 130, align: 'right' });
      pdf.text(value, right - 105, y, { width: 105, align: 'right' });
      y += 14;
    }
  }

  for (const section of doc.sections ?? []) {
    if (!section.body) continue;
    y += 10;
    if (y > pdf.page.height - 100) {
      pdf.addPage();
      y = 40;
    }
    pdf.font('Helvetica-Bold').fontSize(9).fillColor('#333').text(section.heading, left, y, { width });
    pdf.font('Helvetica').fontSize(8.5).fillColor('#111').text(section.body, left, pdf.y + 2, { width });
    y = pdf.y;
  }

  const range = pdf.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    pdf.switchToPage(i);
    const footer = `${doc.footer ?? `${doc.title} ${doc.number}`} · Page ${i + 1} of ${range.count}`;
    pdf.font('Helvetica').fontSize(7).fillColor('#888').text(footer, left, pdf.page.height - 30, { width, align: 'center', lineBreak: false });
  }
  pdf.end();
  return done;
}

export function fmtMoney(value: number | null | undefined, currency: string | null | undefined): string {
  const n = Number(value ?? 0);
  return `${currency ?? ''} ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();
}

export function fmtQty(value: number | null | undefined): string {
  return Number(value ?? 0).toLocaleString('en-US', { maximumFractionDigits: 4 });
}
