import { describe, expect, it } from 'vitest';

import { adjustFormulaStructure, shiftFormula } from '../../src/sheets/address.js';
import { evaluateFormula, evaluateWorkbook } from '../../src/sheets/formula.js';
import { blankSheet, blankWorkbook } from '../../src/sheets/model.js';

function bookWith(cells: Record<string, { v?: string | number | boolean | null; f?: string }>) {
  const book = blankWorkbook();
  book.sheets[0]!.cells = cells;
  return book;
}

describe('sheet formulas', () => {
  it('adds, multiplies and respects precedence', () => {
    const book = bookWith({});
    expect(evaluateFormula(book, 'Sheet1', '=1+2*3')).toBe(7);
    expect(evaluateFormula(book, 'Sheet1', '=(1+2)*3')).toBe(9);
  });

  it('reads cells and ranges', () => {
    const book = bookWith({
      A1: { v: 10 },
      A2: { v: 5 },
      A3: { f: '=SUM(A1:A2)' },
      A4: { f: '=AVERAGE(A1:A2)' },
      A5: { f: '=A3*2' },
    });
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!A3')).toBe(15);
    expect(computed.get('Sheet1!A4')).toBe(7.5);
    expect(computed.get('Sheet1!A5')).toBe(30);
  });

  it('handles IF, text, and lookups', () => {
    const book = bookWith({
      A1: { v: 'Acme' },
      B1: { v: 40 },
      A2: { v: 'Holqen' },
      B2: { v: 90 },
      C1: { f: '=IF(B2>50,"yes","no")' },
      C2: { f: '=VLOOKUP("Holqen",A1:B2,2,FALSE)' },
      C3: { f: '=CONCAT(A1," ",A2)' },
      C4: { f: '=SUMIF(A1:A2,"Holqen",B1:B2)' },
    });
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!C1')).toBe('yes');
    expect(computed.get('Sheet1!C2')).toBe(90);
    expect(computed.get('Sheet1!C3')).toBe('Acme Holqen');
    expect(computed.get('Sheet1!C4')).toBe(90);
  });

  it('reads live Holqen metrics', () => {
    const book = bookWith({ A1: { f: '=HOLQEN("tasks.open")+HOLQEN("deals.open")' } });
    expect(evaluateWorkbook(book, { 'tasks.open': 4, 'deals.open': 2 }).get('Sheet1!A1')).toBe(6);
  });

  it('detects circular references and missing names', () => {
    const book = bookWith({ A1: { f: '=A2' }, A2: { f: '=A1' }, A3: { f: '=NOPE(1)' } });
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!A1')).toBe('#CIRC!');
    expect(computed.get('Sheet1!A3')).toBe('#NAME?');
  });

  it('evaluates across sheets and named ranges', () => {
    const book = blankWorkbook();
    const second = blankSheet('Rates');
    second.cells.A1 = { v: 2 };
    book.sheets.push(second);
    book.sheets[0]!.cells.A1 = { v: 10 };
    book.sheets[0]!.cells.A2 = { f: '=A1*Rates!A1' };
    book.namedRanges = [{ name: 'Qty', sheet: 'Sheet1', range: 'A1' }];
    book.sheets[0]!.cells.A3 = { f: '=Qty*3' };
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!A2')).toBe(20);
    expect(computed.get('Sheet1!A3')).toBe(30);
  });

  it('shifts relative references when filling', () => {
    expect(shiftFormula('=A1+$B$1', 1, 1)).toBe('=B2+$B$1');
  });

  it('handles percent, text join, and date math', () => {
    const book = bookWith({
      A1: { v: 0.25 },
      A2: { f: '=A1*50%' },
      A3: { f: '=TEXTJOIN("-",TRUE,"A","B")' },
      A4: { f: '=DAYS(DATE(2026,1,10),DATE(2026,1,1))' },
      A5: { f: '=INDIRECT("A1")+SUMPRODUCT(A1,2)' },
    });
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!A2')).toBe(0.125);
    expect(computed.get('Sheet1!A3')).toBe('A-B');
    expect(computed.get('Sheet1!A4')).toBe(9);
    expect(computed.get('Sheet1!A5')).toBe(0.75);
  });

  it('spills UNIQUE and SEQUENCE into neighboring cells', () => {
    const book = bookWith({
      A1: { v: 'b' },
      A2: { v: 'a' },
      A3: { v: 'b' },
      C1: { f: '=UNIQUE(A1:A3)' },
      E1: { f: '=SEQUENCE(2,2,1,1)' },
    });
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!C1')).toBe('b');
    expect(computed.get('Sheet1!C2')).toBe('a');
    expect(computed.get('Sheet1!E1')).toBe(1);
    expect(computed.get('Sheet1!F1')).toBe(2);
    expect(computed.get('Sheet1!E2')).toBe(3);
    expect(computed.get('Sheet1!F2')).toBe(4);
  });

  it('sums a spill range and evaluates LET and TEXTBEFORE', () => {
    const book = bookWith({
      E1: { f: '=SEQUENCE(2,2,1,1)' },
      A1: { f: '=SUM(E1#)' },
      A2: { f: '=LET(total,SUM(E1#),total*2)' },
      A3: { f: '=TEXTBEFORE("Holqen Sheets"," ")' },
      A4: { f: '=FORECAST(3,A10:A12,B10:B12)' },
      A10: { v: 2 },
      A11: { v: 4 },
      A12: { v: 6 },
      B10: { v: 1 },
      B11: { v: 2 },
      B12: { v: 3 },
    });
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!A1')).toBe(10);
    expect(computed.get('Sheet1!A2')).toBe(20);
    expect(computed.get('Sheet1!A3')).toBe('Holqen');
    expect(computed.get('Sheet1!A4')).toBe(6);
  });

  it('indexes one-dimensional ranges and filters with array conditions', () => {
    const book = bookWith({
      C1: { v: 1 },
      C2: { v: 2 },
      C3: { v: 3 },
      A1: { f: '=INDEX(C1:C3,2)' },
      B1: { f: '=TAKE(C1:C3,2)' },
      D1: { f: '=FILTER(C1:C3,C1:C3>1)' },
    });
    const computed = evaluateWorkbook(book);
    expect(computed.get('Sheet1!A1')).toBe(2);
    expect(computed.get('Sheet1!B1')).toBe(1);
    expect(computed.get('Sheet1!B2')).toBe(2);
    expect(computed.get('Sheet1!D1')).toBe(2);
    expect(computed.get('Sheet1!D2')).toBe(3);
  });

  it('rewrites formula references when rows or columns are inserted or deleted', () => {
    expect(adjustFormulaStructure('=SUM(A1:A3)+B2', 'Sheet1', 'Sheet1', 'row', 1, 1)).toBe('=SUM(A1:A4)+B3');
    expect(adjustFormulaStructure('=A2+$A$2', 'Sheet1', 'Sheet1', 'row', 1, 1)).toBe('=A3+$A$3');
    expect(adjustFormulaStructure('=A2', 'Sheet1', 'Sheet1', 'row', 1, -1)).toBe('=#REF!');
    expect(adjustFormulaStructure('=SUM(A1:A3)', 'Sheet1', 'Sheet1', 'row', 1, -1)).toBe('=SUM(A1:A2)');
    expect(adjustFormulaStructure('=Sheet1!A2', 'Sheet2', 'Sheet1', 'row', 1, 1)).toBe('=Sheet1!A3');
    expect(adjustFormulaStructure('=A2', 'Sheet2', 'Sheet1', 'row', 1, 1)).toBe('=A2');
    expect(adjustFormulaStructure('=SUM(B1:B3)', 'Sheet1', 'Sheet1', 'col', 1, 1)).toBe('=SUM(C1:C3)');
  });
});
