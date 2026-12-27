import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export type ExtractedDocument = {
  merchant: string | null;
  vendorName: string | null;
  invoiceNo: string | null;
  date: string | null;
  dueDate: string | null;
  amount: number | null;
  tax: number | null;
  currency: string | null;
  category: string | null;
  gstin: string | null;
  confidence: number;
};

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12',
};

const CATEGORY_HINTS: { category: string; re: RegExp }[] = [
  { category: 'Meals', re: /\b(restaurant|cafe|coffee|meal|lunch|dinner|swiggy|zomato|uber eats)\b/i },
  { category: 'Travel', re: /\b(hotel|flight|airline|air india|indigo|makemytrip|booking\.com)\b/i },
  { category: 'Transport', re: /\b(uber|ola|taxi|fuel|petrol|metro|irctc|parking)\b/i },
  { category: 'Software', re: /\b(aws|google|microsoft|adobe|github|slack|notion|saas)\b/i },
  { category: 'Supplies', re: /\b(stationery|office|amazon|flipkart|supplies)\b/i },
];

function moneyValue(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function findDate(text: string): string | null {
  const iso = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = text.match(/\b(\d{1,2})[/. -](\d{1,2})[/. -](20\d{2})\b/);
  if (dmy) return `${dmy[3]}-${dmy[2]!.padStart(2, '0')}-${dmy[1]!.padStart(2, '0')}`;
  const named = text.match(/\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(20\d{2})\b/i);
  if (named) return `${named[3]}-${MONTHS[named[2]!.toLowerCase()]}-${named[1]!.padStart(2, '0')}`;
  return null;
}

function labeledAmount(text: string, labels: RegExp): number | null {
  const match = text.match(labels);
  return moneyValue(match?.[1]);
}

function firstAmount(text: string): number | null {
  const labeled =
    labeledAmount(text, /(?:grand\s*total|amount\s*due|invoice\s*total|total\s*amount|total)\s*[:\-]?\s*(?:INR|Rs\.?|₹|USD|\$)?\s*([0-9][0-9,]*\.?\d{0,2})/i) ??
    labeledAmount(text, /(?:INR|Rs\.?|₹)\s*([0-9][0-9,]*\.\d{2})/i);
  if (labeled) return labeled;
  const amounts = [...text.matchAll(/\b([0-9]{1,3}(?:,[0-9]{3})*(?:\.\d{2})|[0-9]+\.\d{2})\b/g)].map((m) => moneyValue(m[1])).filter((n): n is number => n !== null && n > 0);
  return amounts.length ? Math.max(...amounts) : null;
}

function merchantFrom(text: string): string | null {
  const lines = text.split(/\n+/).map((l) => l.trim()).filter((l) => l.length >= 3 && !/^(tax invoice|invoice|receipt|gstin|date|total)\b/i.test(l));
  return lines[0]?.slice(0, 120) ?? null;
}

export function parseDocumentText(text: string): ExtractedDocument {
  const clean = text.replace(/\u0000/g, ' ').replace(/[ \t]+/g, ' ');
  const amount = firstAmount(clean);
  const tax =
    labeledAmount(clean, /(?:gst|igst|cgst|sgst|vat|tax)\s*(?:amount)?\s*[:\-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9][0-9,]*\.?\d{0,2})/i) ??
    null;
  const invoiceNo =
    clean.match(/(?:invoice|inv|bill|receipt)\s*(?:no\.?|number|#)\s*[:\-]?\s*([A-Z0-9][A-Z0-9\-\/]{2,40})/i)?.[1] ??
    clean.match(/\b(INV[-/][A-Z0-9\-\/]{3,30})\b/i)?.[1] ??
    null;
  const merchant = merchantFrom(clean);
  const category = CATEGORY_HINTS.find((h) => h.re.test(clean))?.category ?? null;
  const currency = /\bINR\b|₹|\bRs\.?\b/i.test(clean) ? 'INR' : /\bUSD\b|\$/.test(clean) ? 'USD' : null;
  const gstin = clean.match(/\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\b/)?.[0] ?? null;
  const date = findDate(clean);
  let confidence = 0.2;
  if (amount) confidence += 0.35;
  if (date) confidence += 0.2;
  if (merchant) confidence += 0.15;
  if (invoiceNo) confidence += 0.1;
  return {
    merchant,
    vendorName: merchant,
    invoiceNo,
    date,
    dueDate: clean.match(/due\s*(?:date)?\s*[:\-]?\s*(\d{1,2}[/. -]\d{1,2}[/. -]20\d{2}|20\d{2}-\d{2}-\d{2})/i)?.[1]
      ? findDate(clean.match(/due\s*(?:date)?\s*[:\-]?\s*([^\n]+)/i)?.[1] ?? '')
      : null,
    amount,
    tax,
    currency,
    category,
    gstin,
    confidence: Math.min(0.99, Math.round(confidence * 100) / 100),
  };
}

async function pdfText(buffer: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await extractText(pdf, { mergePages: true });
  return Array.isArray(text) ? text.join('\n') : text;
}

async function tesseractText(buffer: Buffer, ext: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'zinx-ocr-'));
  const file = path.join(dir, `receipt${ext}`);
  try {
    await writeFile(file, buffer);
    const text = await new Promise<string>((resolve, reject) => {
      const child = spawn('tesseract', [file, 'stdout', '-l', 'eng', '--psm', '6'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        err += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(err || `tesseract exited ${code}`));
      });
    });
    return text;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function extractDocumentText(buffer: Buffer, mimeType: string): Promise<{ text: string; engine: string }> {
  if (mimeType === 'application/pdf') {
    const text = (await pdfText(buffer)).trim();
    if (text.length >= 8) return { text, engine: 'pdf' };
    try {
      return { text: (await tesseractText(buffer, '.pdf')).trim(), engine: 'tesseract' };
    } catch {
      return { text, engine: 'pdf' };
    }
  }
  if (mimeType.startsWith('text/') || mimeType === 'application/json') {
    return { text: buffer.toString('utf8'), engine: 'text' };
  }
  if (mimeType.startsWith('image/')) {
    const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
    try {
      return { text: (await tesseractText(buffer, ext)).trim(), engine: 'tesseract' };
    } catch {
      return { text: '', engine: 'none' };
    }
  }
  return { text: buffer.toString('utf8'), engine: 'text' };
}
