import { randomUUID } from 'node:crypto';

import { cellKey, parseKey, SHEET_LIMITS } from './address.js';

export type SheetAlign = 'left' | 'center' | 'right';
export type SheetValign = 'top' | 'middle' | 'bottom';
export type SheetFormat =
  | 'general'
  | 'number'
  | 'currency'
  | 'accounting'
  | 'percent'
  | 'date'
  | 'time'
  | 'datetime'
  | 'text'
  | 'scientific'
  | 'thousands';

export type SheetStyle = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  fill?: string;
  align?: SheetAlign;
  valign?: SheetValign;
  wrap?: boolean;
  format?: SheetFormat;
  decimals?: number;
  fontSize?: number;
  fontFamily?: string;
  indent?: number;
  border?: boolean;
  borderColor?: string;
  customFormat?: string;
  rotate?: number;
};

export type SheetCell = {
  v?: string | number | boolean | null;
  f?: string;
  s?: SheetStyle;
  href?: string;
  note?: string;
  check?: boolean;
};

export type SheetMerge = { c1: number; r1: number; c2: number; r2: number };

export type SheetChart = {
  id: string;
  type: 'bar' | 'line' | 'pie' | 'area' | 'doughnut' | 'scatter';
  title: string;
  range: string;
};

export type SheetSparkline = {
  id: string;
  range: string;
  dest: string;
  type: 'line' | 'bar';
};

export type SheetRule = {
  id: string;
  range: string;
  op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | 'contains' | 'blank' | 'notblank' | 'between' | 'duplicate' | 'unique' | 'top' | 'bottom' | 'databar' | 'colorscale';
  value: string;
  value2?: string;
  fill?: string;
  color?: string;
};

export type SheetValidation = {
  id: string;
  range: string;
  values: string[];
  sourceRange?: string;
  kind?: 'list' | 'number' | 'date';
};

export type SheetGroup = { start: number; end: number; collapsed: boolean };

export type SheetTab = {
  id: string;
  name: string;
  rowCount: number;
  colCount: number;
  frozenRows: number;
  frozenCols: number;
  colWidths: Record<string, number>;
  rowHeights: Record<string, number>;
  hiddenRows: number[];
  hiddenCols: number[];
  cells: Record<string, SheetCell>;
  merges: SheetMerge[];
  charts: SheetChart[];
  sparklines: SheetSparkline[];
  rules: SheetRule[];
  validations: SheetValidation[];
  filter: { col: number; values: string[]; excluded?: string[] } | null;
  filters: { col: number; values: string[]; excluded?: string[] }[];
  tabColor: string | null;
  hidden: boolean;
  protected: boolean;
  showGridlines: boolean;
  printArea: string | null;
  groups: SheetGroup[];
};

export type NamedRange = { name: string; sheet: string; range: string };

export type WorkbookModel = {
  sheets: SheetTab[];
  namedRanges: NamedRange[];
  activeSheetId: string;
};

export type LiveSnapshot = Record<string, number>;

export function blankSheet(name: string, rows = 100, cols = 26): SheetTab {
  return {
    id: randomUUID(),
    name,
    rowCount: rows,
    colCount: cols,
    frozenRows: 0,
    frozenCols: 0,
    colWidths: {},
    rowHeights: {},
    hiddenRows: [],
    hiddenCols: [],
    cells: {},
    merges: [],
    charts: [],
    sparklines: [],
    rules: [],
    validations: [],
    filter: null,
    filters: [],
    tabColor: null,
    hidden: false,
    protected: false,
    showGridlines: true,
    printArea: null,
    groups: [],
  };
}

export function blankWorkbook(): WorkbookModel {
  const sheet = blankSheet('Sheet1');
  return { sheets: [sheet], namedRanges: [], activeSheetId: sheet.id };
}

export function sanitizeWorkbook(input: unknown): WorkbookModel {
  if (!input || typeof input !== 'object') return blankWorkbook();
  const raw = input as Partial<WorkbookModel>;
  const sheets = Array.isArray(raw.sheets) ? raw.sheets.slice(0, SHEET_LIMITS.maxSheets).map(sanitizeSheet) : [];
  if (sheets.length === 0) return blankWorkbook();
  const names = new Set<string>();
  for (const sheet of sheets) {
    let name = sheet.name;
    let n = 2;
    while (names.has(name.toLowerCase())) {
      name = `${sheet.name} ${n}`;
      n += 1;
    }
    sheet.name = name;
    names.add(name.toLowerCase());
  }
  const active = sheets.some((sheet) => sheet.id === raw.activeSheetId) ? String(raw.activeSheetId) : sheets[0]!.id;
  const namedRanges = Array.isArray(raw.namedRanges)
    ? raw.namedRanges
        .filter((item) => item && typeof item.name === 'string' && typeof item.range === 'string')
        .slice(0, 200)
        .map((item) => ({
          name: item.name.trim().slice(0, 40),
          sheet: String(item.sheet ?? sheets[0]!.name).slice(0, 40),
          range: item.range.trim().slice(0, 40),
        }))
        .filter((item) => item.name.length > 0)
    : [];
  return { sheets, namedRanges, activeSheetId: active };
}

export function countCells(book: WorkbookModel): number {
  return book.sheets.reduce((sum, sheet) => sum + Object.keys(sheet.cells).length, 0);
}

function sanitizeSheet(input: unknown, index: number): SheetTab {
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<SheetTab>;
  const base = blankSheet(typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 40) : `Sheet${index + 1}`);
  const cells: Record<string, SheetCell> = {};
  if (raw.cells && typeof raw.cells === 'object') {
    for (const [key, cell] of Object.entries(raw.cells)) {
      const addr = parseKey(key);
      if (!addr || !cell || typeof cell !== 'object') continue;
      const next: SheetCell = {};
      if (typeof cell.f === 'string' && cell.f.trim()) next.f = cell.f.trim().slice(0, 2000);
      if (cell.v === null || typeof cell.v === 'string' || typeof cell.v === 'number' || typeof cell.v === 'boolean') {
        next.v = typeof cell.v === 'string' ? cell.v.slice(0, 8000) : cell.v;
      }
      if (cell.s && typeof cell.s === 'object') next.s = sanitizeStyle(cell.s);
      if (typeof cell.href === 'string' && cell.href.trim()) next.href = cell.href.trim().slice(0, 500);
      if (typeof cell.note === 'string' && cell.note.trim()) next.note = cell.note.trim().slice(0, 2000);
      if (cell.check === true) next.check = true;
      if (next.f || next.v !== undefined || next.s || next.href || next.note || next.check) cells[cellKey(addr.col, addr.row)] = next;
    }
  }
  return {
    ...base,
    id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id.slice(0, 40) : base.id,
    rowCount: clamp(raw.rowCount, 20, SHEET_LIMITS.maxRow, 100),
    colCount: clamp(raw.colCount, 8, SHEET_LIMITS.maxCol + 1, 26),
    frozenRows: clamp(raw.frozenRows, 0, 20, 0),
    frozenCols: clamp(raw.frozenCols, 0, 10, 0),
    colWidths: numberMap(raw.colWidths, 40, 480),
    rowHeights: numberMap(raw.rowHeights, 18, 240),
    hiddenRows: intList(raw.hiddenRows),
    hiddenCols: intList(raw.hiddenCols),
    cells,
    merges: Array.isArray(raw.merges) ? raw.merges.filter(isMerge).slice(0, 500) : [],
    charts: Array.isArray(raw.charts) ? raw.charts.filter(isChart).slice(0, 20) : [],
    sparklines: Array.isArray(raw.sparklines) ? raw.sparklines.filter(isSparkline).slice(0, 40) : [],
    rules: Array.isArray(raw.rules) ? raw.rules.filter(isRule).slice(0, 50) : [],
    validations: Array.isArray(raw.validations)
      ? raw.validations.filter(isValidation).slice(0, 50).map((item) => ({ ...item, values: Array.isArray(item.values) ? item.values.map(String).slice(0, 200) : [] }))
      : [],
    filter: raw.filter && typeof raw.filter.col === 'number' ? { col: raw.filter.col, values: (raw.filter.values ?? []).map(String).slice(0, 200), excluded: (raw.filter.excluded ?? []).map(String).slice(0, 200) } : null,
    filters: Array.isArray(raw.filters)
      ? raw.filters
          .filter((item) => item && typeof item.col === 'number')
          .slice(0, 40)
          .map((item) => ({ col: item.col, values: (item.values ?? []).map(String).slice(0, 400), excluded: (item.excluded ?? []).map(String).slice(0, 400) }))
      : raw.filter && typeof raw.filter.col === 'number'
        ? [{ col: raw.filter.col, values: (raw.filter.values ?? []).map(String).slice(0, 400), excluded: (raw.filter.excluded ?? []).map(String).slice(0, 400) }]
        : [],
    tabColor: typeof raw.tabColor === 'string' ? raw.tabColor.slice(0, 16) : null,
    hidden: raw.hidden === true,
    protected: raw.protected === true,
    showGridlines: raw.showGridlines !== false,
    printArea: typeof raw.printArea === 'string' ? raw.printArea.slice(0, 40) : null,
    groups: Array.isArray(raw.groups)
      ? raw.groups
          .filter((item) => item && typeof item.start === 'number' && typeof item.end === 'number')
          .slice(0, 40)
          .map((item) => ({ start: item.start, end: item.end, collapsed: item.collapsed === true }))
      : [],
  };
}

function sanitizeStyle(style: SheetStyle): SheetStyle {
  const next: SheetStyle = {};
  if (style.bold) next.bold = true;
  if (style.italic) next.italic = true;
  if (style.underline) next.underline = true;
  if (style.strike) next.strike = true;
  if (typeof style.color === 'string') next.color = style.color.slice(0, 16);
  if (typeof style.fill === 'string') next.fill = style.fill.slice(0, 16);
  if (style.align === 'left' || style.align === 'center' || style.align === 'right') next.align = style.align;
  if (style.valign === 'top' || style.valign === 'middle' || style.valign === 'bottom') next.valign = style.valign;
  if (style.wrap) next.wrap = true;
  if (style.format) next.format = style.format;
  if (typeof style.decimals === 'number') next.decimals = Math.max(0, Math.min(8, Math.floor(style.decimals)));
  if (typeof style.fontSize === 'number') next.fontSize = Math.max(8, Math.min(36, Math.floor(style.fontSize)));
  if (typeof style.fontFamily === 'string' && style.fontFamily.trim()) next.fontFamily = style.fontFamily.trim().slice(0, 40);
  if (typeof style.indent === 'number') next.indent = Math.max(0, Math.min(8, Math.floor(style.indent)));
  if (style.border) next.border = true;
  if (typeof style.borderColor === 'string') next.borderColor = style.borderColor.slice(0, 16);
  if (typeof style.customFormat === 'string' && style.customFormat.trim()) next.customFormat = style.customFormat.trim().slice(0, 40);
  if (typeof style.rotate === 'number') next.rotate = Math.max(-90, Math.min(90, Math.floor(style.rotate)));
  if (
    style.format === 'general' ||
    style.format === 'number' ||
    style.format === 'currency' ||
    style.format === 'accounting' ||
    style.format === 'percent' ||
    style.format === 'date' ||
    style.format === 'time' ||
    style.format === 'datetime' ||
    style.format === 'text' ||
    style.format === 'scientific' ||
    style.format === 'thousands'
  ) {
    next.format = style.format;
  }
  return next;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function numberMap(input: unknown, min: number, max: number): Record<string, number> {
  if (!input || typeof input !== 'object') return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const n = Number(value);
    if (Number.isFinite(n)) out[key] = Math.max(min, Math.min(max, n));
  }
  return out;
}

function intList(input: unknown): number[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map(Number).filter((n) => Number.isInteger(n) && n >= 0))].slice(0, 2000);
}

function isMerge(value: unknown): value is SheetMerge {
  const m = value as SheetMerge;
  return !!m && [m.c1, m.r1, m.c2, m.r2].every((n) => Number.isInteger(n) && n >= 0);
}

function isSparkline(value: unknown): value is SheetSparkline {
  const s = value as SheetSparkline;
  return !!s && typeof s.id === 'string' && typeof s.range === 'string' && typeof s.dest === 'string' && (s.type === 'line' || s.type === 'bar');
}

function isChart(value: unknown): value is SheetChart {
  const c = value as SheetChart;
  return (
    !!c &&
    typeof c.id === 'string' &&
    (c.type === 'bar' || c.type === 'line' || c.type === 'pie' || c.type === 'area' || c.type === 'doughnut' || c.type === 'scatter') &&
    typeof c.range === 'string'
  );
}

function isRule(value: unknown): value is SheetRule {
  const r = value as SheetRule;
  return !!r && typeof r.id === 'string' && typeof r.range === 'string' && typeof r.op === 'string';
}

function isValidation(value: unknown): value is SheetValidation {
  const v = value as SheetValidation;
  return !!v && typeof v.id === 'string' && typeof v.range === 'string' && (Array.isArray(v.values) || typeof v.sourceRange === 'string');
}
