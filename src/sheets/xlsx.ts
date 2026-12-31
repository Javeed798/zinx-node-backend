import ExcelJS from 'exceljs';

import { cellKey, colToLetter, parseKey } from './address.js';
import { blankSheet, blankWorkbook, type SheetCell, type SheetStyle, type SheetTab, type WorkbookModel } from './model.js';
import { evaluateWorkbook } from './formula.js';

export async function workbookToXlsx(book: WorkbookModel, title: string, live: Record<string, number> = {}): Promise<Buffer> {
  const computed = evaluateWorkbook(book, live);
  const file = new ExcelJS.Workbook();
  file.creator = 'Holqen Sheets';
  file.title = title;
  file.created = new Date();
  for (const sheet of book.sheets) {
    const ws = file.addWorksheet(sheet.name.slice(0, 31) || 'Sheet');
    if (sheet.frozenRows || sheet.frozenCols) {
      ws.views = [{ state: 'frozen', xSplit: sheet.frozenCols, ySplit: sheet.frozenRows }];
    }
    for (const [key, width] of Object.entries(sheet.colWidths)) {
      const col = Number(key);
      if (Number.isInteger(col)) ws.getColumn(col + 1).width = Math.max(4, width / 8);
    }
    for (const [key, cell] of Object.entries(sheet.cells)) {
      const addr = parseKey(key);
      if (!addr) continue;
      const target = ws.getCell(addr.row + 1, addr.col + 1);
      if (cell.f) {
        const formula = cell.f.startsWith('=') ? cell.f.slice(1) : cell.f;
        const result = computed.get(`${sheet.name}!${key}`);
        target.value = { formula, result: result === undefined || result === null ? undefined : result };
      } else if (cell.v !== undefined) {
        target.value = cell.v;
      }
      applyStyle(target, cell.s);
    }
    for (const merge of sheet.merges) {
      ws.mergeCells(merge.r1 + 1, merge.c1 + 1, merge.r2 + 1, merge.c2 + 1);
    }
  }
  return Buffer.from(await file.xlsx.writeBuffer());
}

export function workbookToCsv(book: WorkbookModel, sheetName?: string, live: Record<string, number> = {}): string {
  const sheet = book.sheets.find((item) => item.name === sheetName) ?? book.sheets[0];
  if (!sheet) return '';
  const computed = evaluateWorkbook(book, live);
  const lines: string[] = [];
  for (let r = 0; r < sheet.rowCount; r += 1) {
    const row: string[] = [];
    let used = false;
    for (let c = 0; c < sheet.colCount; c += 1) {
      const key = cellKey(c, r);
      const value = computed.get(`${sheet.name}!${key}`);
      const text = value === undefined || value === null ? '' : String(value);
      if (text) used = true;
      row.push(csvCell(text));
    }
    if (used || r === 0) lines.push(row.join(','));
  }
  return lines.join('\n');
}

export async function workbookFromUpload(buffer: Buffer, mime: string, filename: string): Promise<WorkbookModel> {
  const lower = filename.toLowerCase();
  if (mime.includes('csv') || lower.endsWith('.csv') || mime === 'text/plain') {
    return workbookFromCsv(buffer.toString('utf8'));
  }
  const file = new ExcelJS.Workbook();
  await file.xlsx.load(buffer as unknown as ArrayBuffer);
  const book = blankWorkbook();
  book.sheets = [];
  file.eachSheet((ws) => {
    const sheet = blankSheet(ws.name || `Sheet${book.sheets.length + 1}`, Math.max(100, ws.rowCount), Math.max(26, ws.columnCount));
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        const key = cellKey(colNumber - 1, rowNumber - 1);
        sheet.cells[key] = readCell(cell);
      });
    });
    if (ws.views?.[0]?.state === 'frozen') {
      sheet.frozenRows = Number(ws.views[0].ySplit ?? 0);
      sheet.frozenCols = Number(ws.views[0].xSplit ?? 0);
    }
    const merges = (ws as unknown as { _merges?: Record<string, { top: number; left: number; bottom: number; right: number }> })._merges;
    if (merges) {
      for (const merge of Object.values(merges)) {
        sheet.merges.push({ c1: merge.left - 1, r1: merge.top - 1, c2: merge.right - 1, r2: merge.bottom - 1 });
      }
    }
    book.sheets.push(sheet);
  });
  if (book.sheets.length === 0) return blankWorkbook();
  book.activeSheetId = book.sheets[0]!.id;
  return book;
}

export function workbookFromCsv(text: string): WorkbookModel {
  const sheet = blankSheet('Sheet1');
  const rows = parseCsv(text);
  sheet.rowCount = Math.max(100, rows.length + 10);
  sheet.colCount = Math.max(26, ...rows.map((row) => row.length), 1);
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      if (value === '') return;
      sheet.cells[cellKey(c, r)] = literal(value);
    });
  });
  return { sheets: [sheet], namedRanges: [], activeSheetId: sheet.id };
}

function readCell(cell: ExcelJS.Cell): SheetCell {
  const next: SheetCell = {};
  const value = cell.value;
  if (value && typeof value === 'object' && 'formula' in value && typeof value.formula === 'string') {
    next.f = `=${value.formula}`;
  } else if (value && typeof value === 'object' && 'richText' in value) {
    next.v = value.richText.map((part) => part.text).join('');
  } else if (value && typeof value === 'object' && 'text' in value) {
    next.v = String(value.text);
  } else if (value instanceof Date) {
    next.v = value.toISOString().slice(0, 10);
    next.s = { format: 'date' };
  } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    next.v = value;
  } else if (value && typeof value === 'object' && 'result' in value) {
    next.v = (value.result as string | number | boolean | null) ?? null;
  }
  const style = readStyle(cell);
  if (style) next.s = { ...next.s, ...style };
  return next;
}

function readStyle(cell: ExcelJS.Cell): SheetStyle | undefined {
  const style: SheetStyle = {};
  if (cell.font?.bold) style.bold = true;
  if (cell.font?.italic) style.italic = true;
  if (cell.font?.underline) style.underline = true;
  if (cell.font?.strike) style.strike = true;
  if (cell.font?.color?.argb) style.color = `#${cell.font.color.argb.slice(-6)}`;
  if (cell.font?.size) style.fontSize = cell.font.size;
  const fill = cell.fill;
  if (fill && fill.type === 'pattern' && fill.fgColor?.argb) style.fill = `#${fill.fgColor.argb.slice(-6)}`;
  if (cell.alignment?.horizontal === 'left' || cell.alignment?.horizontal === 'center' || cell.alignment?.horizontal === 'right') {
    style.align = cell.alignment.horizontal;
  }
  if (cell.alignment?.wrapText) style.wrap = true;
  if (cell.numFmt?.includes('%')) style.format = 'percent';
  else if (cell.numFmt?.includes('$') || cell.numFmt?.includes('¤')) style.format = 'currency';
  else if (cell.numFmt && /d|m|y/i.test(cell.numFmt)) style.format = 'date';
  return Object.keys(style).length ? style : undefined;
}

function applyStyle(cell: ExcelJS.Cell, style?: SheetStyle): void {
  if (!style) return;
  cell.font = {
    bold: style.bold,
    italic: style.italic,
    underline: style.underline,
    strike: style.strike,
    size: style.fontSize,
    color: style.color ? { argb: `FF${style.color.replace('#', '')}` } : undefined,
  };
  if (style.fill) {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${style.fill.replace('#', '')}` } };
  }
  cell.alignment = {
    horizontal: style.align,
    vertical: style.valign,
    wrapText: style.wrap,
  };
  if (style.format === 'percent') cell.numFmt = '0.00%';
  if (style.format === 'currency') cell.numFmt = '"$"#,##0.00';
  if (style.format === 'number') cell.numFmt = '#,##0.00';
  if (style.format === 'date') cell.numFmt = 'yyyy-mm-dd';
  if (style.border) {
    const edge = { style: 'thin' as const, color: { argb: 'FFCBD5E1' } };
    cell.border = { top: edge, left: edge, bottom: edge, right: edge };
  }
}

function literal(value: string): SheetCell {
  if (value.startsWith('=')) return { f: value };
  if (/^-?\d+(\.\d+)?$/.test(value)) return { v: Number(value) };
  if (/^(true|false)$/i.test(value)) return { v: value.toLowerCase() === 'true' };
  return { v: value };
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function usedBounds(sheet: SheetTab): { rows: number; cols: number } {
  let rows = 1;
  let cols = 1;
  for (const key of Object.keys(sheet.cells)) {
    const addr = parseKey(key);
    if (!addr) continue;
    rows = Math.max(rows, addr.row + 1);
    cols = Math.max(cols, addr.col + 1);
  }
  return { rows, cols };
}

export { colToLetter };
