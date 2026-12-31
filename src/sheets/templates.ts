import { blankSheet, blankWorkbook, type WorkbookModel } from './model.js';

export function workbookFromTemplate(kind: 'blank' | 'budget' | 'pipeline' | 'timesheet' | undefined): WorkbookModel {
  if (kind === 'budget') return budget();
  if (kind === 'pipeline') return pipeline();
  if (kind === 'timesheet') return timesheet();
  return blankWorkbook();
}

function budget(): WorkbookModel {
  const sheet = blankSheet('Budget');
  const rows: [string, string | number][] = [
    ['Category', 'Amount'],
    ['Revenue', 0],
    ['Payroll', 0],
    ['Software', 0],
    ['Facilities', 0],
    ['Travel', 0],
    ['Other', 0],
    ['Total spend', ''],
    ['Net', ''],
  ];
  rows.forEach((row, r) => {
    sheet.cells[`A${r + 1}`] = { v: row[0], s: r === 0 ? { bold: true, fill: '#111827', color: '#FFFFFF' } : undefined };
    if (r === 0) sheet.cells[`B${r + 1}`] = { v: row[1], s: { bold: true, fill: '#111827', color: '#FFFFFF' } };
    else if (r === 8) sheet.cells.B9 = { f: '=SUM(B3:B8)', s: { bold: true, format: 'currency' } };
    else if (r === 9) sheet.cells.B10 = { f: '=B2-B9', s: { bold: true, format: 'currency' } };
    else sheet.cells[`B${r + 1}`] = { v: row[1], s: { format: 'currency' } };
  });
  sheet.cells.C1 = { v: 'Live', s: { bold: true } };
  sheet.cells.C2 = { v: 'Open deals' };
  sheet.cells.D2 = { f: '=HOLQEN("deals.amount")', s: { format: 'currency' } };
  sheet.frozenRows = 1;
  sheet.colWidths = { '0': 160, '1': 120, '2': 120, '3': 120 };
  return { sheets: [sheet], namedRanges: [{ name: 'Spend', sheet: 'Budget', range: 'B3:B8' }], activeSheetId: sheet.id };
}

function pipeline(): WorkbookModel {
  const sheet = blankSheet('Pipeline');
  sheet.cells.A1 = { v: 'Metric', s: { bold: true, fill: '#111827', color: '#FFFFFF' } };
  sheet.cells.B1 = { v: 'Value', s: { bold: true, fill: '#111827', color: '#FFFFFF' } };
  sheet.cells.A2 = { v: 'Open deals' };
  sheet.cells.B2 = { f: '=HOLQEN("deals.open")' };
  sheet.cells.A3 = { v: 'Pipeline amount' };
  sheet.cells.B3 = { f: '=HOLQEN("deals.amount")', s: { format: 'currency' } };
  sheet.cells.A4 = { v: 'Contacts' };
  sheet.cells.B4 = { f: '=HOLQEN("contacts")' };
  sheet.cells.A5 = { v: 'Open tasks' };
  sheet.cells.B5 = { f: '=HOLQEN("tasks.open")' };
  sheet.frozenRows = 1;
  return { sheets: [sheet], namedRanges: [], activeSheetId: sheet.id };
}

function timesheet(): WorkbookModel {
  const sheet = blankSheet('Timesheet');
  const headers = ['Person', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Total'];
  headers.forEach((header, c) => {
    sheet.cells[`${String.fromCharCode(65 + c)}1`] = { v: header, s: { bold: true, fill: '#111827', color: '#FFFFFF' } };
  });
  for (let r = 2; r <= 8; r += 1) {
    sheet.cells[`G${r}`] = { f: `=SUM(B${r}:F${r})` };
  }
  sheet.cells.A9 = { v: 'Total', s: { bold: true } };
  sheet.cells.G9 = { f: '=SUM(G2:G8)', s: { bold: true } };
  sheet.frozenRows = 1;
  sheet.frozenCols = 1;
  return { sheets: [sheet], namedRanges: [], activeSheetId: sheet.id };
}
