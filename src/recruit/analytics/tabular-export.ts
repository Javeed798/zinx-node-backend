import ExcelJS from 'exceljs';

import { toCsv } from '../../services/people/extended/extended-access.js';

export type Sheet = { name: string; headers: string[]; rows: unknown[][] };
export type TabularFile = { body: Buffer | string; contentType: string; fileName: string };

/**
 * Renders report tables as CSV (first sheet) or a styled workbook (every sheet): bold header
 * row, frozen pane, auto-filter, widths fitted to the first 200 rows.
 */
export async function renderTabular(format: 'csv' | 'xlsx', baseName: string, sheets: readonly Sheet[]): Promise<TabularFile> {
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    const first = sheets[0] ?? { headers: [], rows: [] };
    return { body: toCsv(first.headers, first.rows), contentType: 'text/csv; charset=utf-8', fileName: `${baseName}-${stamp}.csv` };
  }
  const book = new ExcelJS.Workbook();
  book.creator = 'Holqen Recruiting';
  book.created = new Date();
  for (const s of sheets) {
    const ws = book.addWorksheet(s.name.slice(0, 31));
    ws.addRow(s.headers);
    const header = ws.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
    for (const row of s.rows) ws.addRow(row);
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: s.headers.length } };
    ws.columns.forEach((col, i) => {
      const width = Math.max(s.headers[i]?.length ?? 10, ...s.rows.slice(0, 200).map((r) => String(r[i] ?? '').length));
      col.width = Math.min(Math.max(width + 2, 10), 50);
    });
  }
  const buffer = Buffer.from(await book.xlsx.writeBuffer());
  return { body: buffer, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileName: `${baseName}-${stamp}.xlsx` };
}
