export type FeedTxn = {
  externalId: string;
  txnDate: string;
  description: string;
  reference: string | null;
  amount: number;
  pending: boolean;
};

function tag(block: string, name: string): string | null {
  const xml = block.match(new RegExp(`<${name}>([^<]*)</${name}>`, 'i'));
  if (xml?.[1]) return xml[1].trim();
  const sgml = block.match(new RegExp(`<${name}>([^\\r\\n<]+)`, 'i'));
  return sgml?.[1]?.trim() || null;
}

function ofxDate(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length < 8) return null;
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

/** Parses OFX / QFX statement transactions (SGML or XML). */
export function parseOfx(text: string): { accountMask: string | null; currency: string | null; balance: number | null; txns: FeedTxn[] } {
  const body = text.replace(/\r/g, '');
  const chunks = body.split(/<STMTTRN>/i).slice(1);
  const txns: FeedTxn[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const block = chunk.split(/<\/STMTTRN>/i)[0] ?? chunk;
    const amount = Number(tag(block, 'TRNAMT'));
    const txnDate = ofxDate(tag(block, 'DTPOSTED') ?? tag(block, 'DTUSER'));
    if (!txnDate || !Number.isFinite(amount) || amount === 0) continue;
    const name = tag(block, 'NAME') ?? tag(block, 'PAYEE') ?? tag(block, 'MEMO') ?? 'Bank transaction';
    const memo = tag(block, 'MEMO');
    const fitid = tag(block, 'FITID') ?? `ofx-${txnDate}-${amount}-${index}`;
    txns.push({
      externalId: fitid.slice(0, 120),
      txnDate,
      description: (memo && memo !== name ? `${name} ${memo}` : name).slice(0, 500),
      reference: tag(block, 'CHECKNUM') ?? tag(block, 'REFNUM'),
      amount,
      pending: false,
    });
  }
  const bal = tag(body, 'BALAMT');
  return {
    accountMask: tag(body, 'ACCTID')?.slice(-8) ?? null,
    currency: tag(body, 'CURDEF'),
    balance: bal && Number.isFinite(Number(bal)) ? Number(bal) : null,
    txns,
  };
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === ';' || ch === '\t') {
      out.push(field);
      field = '';
    } else field += ch;
  }
  out.push(field);
  return out.map((v) => v.trim());
}

function isoDate(raw: string): string | null {
  const v = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const parts = v.split(/[/.\-]/);
  if (parts.length < 3) return null;
  const [a, b, c] = parts;
  if (!a || !b || !c) return null;
  if (a.length === 4) return `${a}-${b.padStart(2, '0')}-${c.padStart(2, '0')}`;
  const year = c.length === 2 ? `20${c}` : c;
  return `${year}-${b.padStart(2, '0')}-${a.padStart(2, '0')}`;
}

function num(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw.replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/** Maps a bank CSV export onto feed transactions. */
export function parseFeedCsv(text: string): FeedTxn[] {
  const rows = text.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean).map(splitCsvLine);
  if (rows.length < 2) return [];
  const head = rows[0]!.map((h) => h.toLowerCase());
  const idx = (...names: string[]) => head.findIndex((h) => names.some((n) => h.includes(n)));
  const dateI = idx('date', 'posted');
  const descI = idx('desc', 'narrat', 'memo', 'payee', 'name');
  const amtI = idx('amount', 'value');
  const debitI = idx('debit', 'withdraw');
  const creditI = idx('credit', 'deposit');
  const refI = idx('ref', 'cheque', 'check', 'fitid');
  const txns: FeedTxn[] = [];
  for (const [index, row] of rows.slice(1).entries()) {
    const txnDate = isoDate(row[dateI] ?? '');
    let amount = amtI >= 0 ? num(row[amtI]) : 0;
    if (!amount && (debitI >= 0 || creditI >= 0)) amount = num(row[creditI]) - num(row[debitI]);
    if (!txnDate || !amount) continue;
    const description = (row[descI] ?? 'Bank transaction').slice(0, 500) || 'Bank transaction';
    const reference = refI >= 0 ? row[refI] || null : null;
    txns.push({
      externalId: (reference || `csv-${txnDate}-${amount}-${index}`).slice(0, 120),
      txnDate,
      description,
      reference,
      amount,
      pending: false,
    });
  }
  return txns;
}
