/** A1 addresses, ranges, and sheet-qualified references. Columns are 0-based internally. */

const LETTERS = /^[A-Z]{1,3}$/;
const MAX_COL = 701; // ZZ
const MAX_ROW = 20_000;

export type CellAddr = {
  sheet: string | null;
  col: number;
  row: number;
  absCol: boolean;
  absRow: boolean;
};

export type RangeAddr = {
  sheet: string | null;
  c1: number;
  r1: number;
  c2: number;
  r2: number;
};

export function colToLetter(col: number): string {
  if (!Number.isInteger(col) || col < 0 || col > MAX_COL) return '';
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function letterToCol(letters: string): number | null {
  const text = letters.toUpperCase();
  if (!LETTERS.test(text)) return null;
  let n = 0;
  for (const ch of text) n = n * 26 + (ch.charCodeAt(0) - 64);
  const col = n - 1;
  return col > MAX_COL ? null : col;
}

export function cellKey(col: number, row: number): string {
  return `${colToLetter(col)}${row + 1}`;
}

export function parseKey(key: string): { col: number; row: number } | null {
  const match = /^([A-Za-z]{1,3})([1-9][0-9]{0,4})$/.exec(key.trim());
  if (!match) return null;
  const col = letterToCol(match[1] ?? '');
  const row = Number(match[2]) - 1;
  if (col === null || row < 0 || row >= MAX_ROW) return null;
  return { col, row };
}

export function parseRef(raw: string, defaultSheet: string | null = null): CellAddr | null {
  const text = raw.trim();
  const bang = splitSheet(text);
  const body = bang.rest;
  const match = /^(\$)?([A-Za-z]{1,3})(\$)?([1-9][0-9]{0,4})$/.exec(body);
  if (!match) return null;
  const col = letterToCol(match[2] ?? '');
  const row = Number(match[4]) - 1;
  if (col === null || row < 0 || row >= MAX_ROW) return null;
  return {
    sheet: bang.sheet ?? defaultSheet,
    col,
    row,
    absCol: match[1] === '$',
    absRow: match[3] === '$',
  };
}

export function parseRange(raw: string, defaultSheet: string | null = null): RangeAddr | null {
  const text = raw.trim();
  const bang = splitSheet(text);
  const parts = bang.rest.split(':');
  if (parts.length === 1) {
    const cell = parseRef(parts[0] ?? '', bang.sheet ?? defaultSheet);
    if (!cell) return null;
    return { sheet: cell.sheet, c1: cell.col, r1: cell.row, c2: cell.col, r2: cell.row };
  }
  if (parts.length !== 2) return null;
  const a = parseRef(parts[0] ?? '', bang.sheet ?? defaultSheet);
  const b = parseRef(parts[1] ?? '', bang.sheet ?? defaultSheet);
  if (!a || !b) return null;
  return {
    sheet: a.sheet ?? b.sheet,
    c1: Math.min(a.col, b.col),
    r1: Math.min(a.row, b.row),
    c2: Math.max(a.col, b.col),
    r2: Math.max(a.row, b.row),
  };
}

export function formatRef(addr: CellAddr): string {
  const sheet = addr.sheet ? `${quoteSheet(addr.sheet)}!` : '';
  return `${sheet}${addr.absCol ? '$' : ''}${colToLetter(addr.col)}${addr.absRow ? '$' : ''}${addr.row + 1}`;
}

export function shiftFormula(formula: string, dCol: number, dRow: number): string {
  if (!formula.startsWith('=')) return formula;
  return formula.replace(
    /((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$)?([A-Za-z]{1,3})(\$)?([1-9][0-9]{0,4})/g,
    (full, sheet: string | undefined, absCol: string | undefined, letters: string, absRow: string | undefined, rowText: string) => {
      const col = letterToCol(letters);
      const row = Number(rowText) - 1;
      if (col === null) return full;
      const nextCol = absCol ? col : col + dCol;
      const nextRow = absRow ? row : row + dRow;
      if (nextCol < 0 || nextRow < 0 || nextCol > MAX_COL || nextRow >= MAX_ROW) return `${sheet ?? ''}#REF!`;
      return `${sheet ?? ''}${absCol ?? ''}${colToLetter(nextCol)}${absRow ?? ''}${nextRow + 1}`;
    },
  );
}

const SHEET_PREFIX = String.raw`((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?`;
const RANGE_REF = new RegExp(`${SHEET_PREFIX}(\\$)?([A-Za-z]{1,3})(\\$)?([1-9][0-9]{0,4}):${SHEET_PREFIX}(\\$)?([A-Za-z]{1,3})(\\$)?([1-9][0-9]{0,4})`, 'g');
const CELL_REF = new RegExp(`(?<![A-Za-z0-9_])${SHEET_PREFIX}(\\$)?([A-Za-z]{1,3})(\\$)?([1-9][0-9]{0,4})(?![A-Za-z0-9_(])`, 'g');

function sheetNameOf(prefix: string | undefined): string | null {
  if (!prefix) return null;
  const raw = prefix.slice(0, -1);
  return raw.startsWith("'") ? raw.slice(1, -1).replaceAll("''", "'") : raw;
}

function appliesTo(prefix: string | undefined, formulaSheet: string, editedSheet: string): boolean {
  const named = sheetNameOf(prefix);
  return (named ?? formulaSheet).toLowerCase() === editedSheet.toLowerCase();
}

function shiftAxisValue(value: number, at: number, delta: number): number | null {
  if (delta >= 0) return value >= at ? value + delta : value;
  const count = -delta;
  if (value >= at && value < at + count) return null;
  if (value >= at + count) return value + delta;
  return value;
}

function formatCell(prefix: string | undefined, absCol: string | undefined, col: number, absRow: string | undefined, row: number): string {
  return `${prefix ?? ''}${absCol ?? ''}${colToLetter(col)}${absRow ?? ''}${row + 1}`;
}

export function adjustFormulaStructure(
  formula: string,
  formulaSheet: string,
  editedSheet: string,
  axis: 'row' | 'col',
  at: number,
  delta: number,
): string {
  if (!formula.startsWith('=') || delta === 0) return formula;
  RANGE_REF.lastIndex = 0;
  CELL_REF.lastIndex = 0;
  const tokens: string[] = [];
  const withRanges = formula.replace(
    RANGE_REF,
    (full, p1: string | undefined, absC1: string | undefined, l1: string, absR1: string | undefined, r1: string, p2: string | undefined, absC2: string | undefined, l2: string, absR2: string | undefined, r2: string) => {
      let rewritten = full;
      if (appliesTo(p1 ?? p2, formulaSheet, editedSheet)) {
        const c1 = letterToCol(l1);
        const c2 = letterToCol(l2);
        if (c1 !== null && c2 !== null) {
          let start = axis === 'row' ? Number(r1) - 1 : c1;
          let end = axis === 'row' ? Number(r2) - 1 : c2;
          if (delta > 0) {
            if (start >= at) start += delta;
            if (end >= at) end += delta;
            rewritten = axis === 'row'
              ? `${formatCell(p1, absC1, c1, absR1, start)}:${formatCell(p2, absC2, c2, absR2, end)}`
              : `${formatCell(p1, absC1, start, absR1, Number(r1) - 1)}:${formatCell(p2, absC2, end, absR2, Number(r2) - 1)}`;
          } else {
            const count = -delta;
            if (start >= at && end < at + count) rewritten = '#REF!';
            else {
              const nextStart = shiftAxisValue(start, at, delta);
              const nextEnd = shiftAxisValue(end, at, delta);
              start = nextStart ?? at;
              end = nextEnd ?? at - 1;
              rewritten = start > end
                ? '#REF!'
                : axis === 'row'
                  ? `${formatCell(p1, absC1, c1, absR1, start)}:${formatCell(p2, absC2, c2, absR2, end)}`
                  : `${formatCell(p1, absC1, start, absR1, Number(r1) - 1)}:${formatCell(p2, absC2, end, absR2, Number(r2) - 1)}`;
            }
          }
        }
      }
      tokens.push(rewritten);
      return `__R${tokens.length - 1}__`;
    },
  );
  const withCells = withRanges.replace(
    CELL_REF,
    (full, prefix: string | undefined, absCol: string | undefined, letters: string, absRow: string | undefined, rowText: string) => {
      if (!appliesTo(prefix, formulaSheet, editedSheet)) return full;
      const col = letterToCol(letters);
      if (col === null) return full;
      const row = Number(rowText) - 1;
      const current = axis === 'row' ? row : col;
      const next = shiftAxisValue(current, at, delta);
      if (next === null) return '#REF!';
      return axis === 'row' ? formatCell(prefix, absCol, col, absRow, next) : formatCell(prefix, absCol, next, absRow, row);
    },
  );
  return withCells.replace(/__R(\d+)__/g, (_, index: string) => tokens[Number(index)] ?? '');
}

export function adjustRangeStructure(range: string, axis: 'row' | 'col', at: number, delta: number): string | null {
  const rewritten = adjustFormulaStructure(`=${range.includes(':') ? range : `${range}:${range}`}`, '', '', axis, at, delta).slice(1);
  if (!rewritten || rewritten.includes('#REF!')) return null;
  if (!range.includes(':')) return rewritten.split(':')[0] ?? null;
  return rewritten;
}

export function quoteSheet(name: string): string {
  return /^[A-Za-z_][\w.]*$/.test(name) ? name : `'${name.replaceAll("'", "''")}'`;
}

function splitSheet(text: string): { sheet: string | null; rest: string } {
  if (text.startsWith("'")) {
    const end = text.indexOf("'!", 1);
    if (end === -1) return { sheet: null, rest: text };
    return { sheet: text.slice(1, end).replaceAll("''", "'"), rest: text.slice(end + 2) };
  }
  const bang = text.indexOf('!');
  if (bang === -1) return { sheet: null, rest: text };
  return { sheet: text.slice(0, bang), rest: text.slice(bang + 1) };
}

export const SHEET_LIMITS = { maxCol: MAX_COL, maxRow: MAX_ROW, maxSheets: 40, maxCells: 80_000 } as const;
