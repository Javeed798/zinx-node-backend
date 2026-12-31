import { cellKey, parseKey, parseRange, parseRef, type RangeAddr } from './address.js';
import type { LiveSnapshot, SheetTab, WorkbookModel } from './model.js';

export type FormulaError = '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#N/A' | '#NUM!' | '#CIRC!' | '#NULL!' | '#SPILL!';
export type Scalar = number | string | boolean | null;
export type Matrix = Scalar[][];
export type Value = Scalar | FormulaError | Matrix;

const ERRORS = new Set<string>(['#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#N/A', '#NUM!', '#CIRC!', '#NULL!', '#SPILL!']);
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

export function isError(value: unknown): value is FormulaError {
  return typeof value === 'string' && ERRORS.has(value);
}

export function isMatrix(value: Value): value is Matrix {
  return Array.isArray(value);
}

export function flatten(value: Value): Scalar[] {
  if (isMatrix(value)) return value.flat();
  if (isError(value)) return [];
  return [value];
}

export function evaluateWorkbook(book: WorkbookModel, live: LiveSnapshot = {}): Map<string, Scalar | FormulaError> {
  const engine = new Engine(book, live);
  for (const sheet of book.sheets) {
    for (const key of Object.keys(sheet.cells)) engine.cell(sheet.name, key);
  }
  return engine.snapshot();
}

export function evaluateFormula(book: WorkbookModel, sheetName: string, formula: string, live: LiveSnapshot = {}): Scalar | FormulaError {
  const engine = new Engine(book, live);
  return asScalar(engine.evalSource(sheetName, formula.startsWith('=') ? formula.slice(1) : formula));
}

class Engine {
  private readonly sheets = new Map<string, SheetTab>();
  private readonly cache = new Map<string, Value>();
  private readonly visiting = new Set<string>();
  private readonly spills = new Map<string, { rows: number; cols: number }>();
  private readonly locals = new Map<string, Value>();
  private primed = false;

  constructor(
    private readonly book: WorkbookModel,
    private readonly live: LiveSnapshot,
  ) {
    for (const sheet of book.sheets) this.sheets.set(sheet.name.toLowerCase(), sheet);
  }

  cell(sheetName: string, key: string): Value {
    const id = `${sheetName.toLowerCase()}!${key.toUpperCase()}`;
    if (this.cache.has(id)) return this.cache.get(id)!;
    if (!this.primed) {
      this.primed = true;
      for (const sheet of this.book.sheets) {
        for (const [cellKeyName, cell] of Object.entries(sheet.cells)) {
          if (cell.f) this.cell(sheet.name, cellKeyName);
        }
      }
      if (this.cache.has(id)) return this.cache.get(id)!;
    }
    if (this.visiting.has(id)) return '#CIRC!';
    const sheet = this.sheets.get(sheetName.toLowerCase());
    if (!sheet) return '#REF!';
    const cell = sheet.cells[key] ?? sheet.cells[key.toUpperCase()];
    const addr = parseKey(key);
    if (!cell?.f && addr) {
      const spilled = this.lookupSpill(sheet.name, addr.col, addr.row);
      if (spilled !== undefined) {
        this.cache.set(id, spilled);
        return spilled;
      }
    }
    this.visiting.add(id);
    let value: Value = null;
    if (cell?.f) value = this.evalSource(sheet.name, cell.f.startsWith('=') ? cell.f.slice(1) : cell.f, addr ?? undefined);
    else value = coerceLiteral(cell?.v ?? null);
    this.visiting.delete(id);
    if (isMatrix(value) && addr) {
      const spilled = this.spill(sheet, addr, value);
      this.cache.set(id, spilled);
      return spilled;
    }
    const stored = isMatrix(value) ? (value[0]?.[0] ?? null) : value;
    this.cache.set(id, stored);
    return stored;
  }

  snapshot(): Map<string, Scalar | FormulaError> {
    const out = new Map<string, Scalar | FormulaError>();
    for (const sheet of this.book.sheets) {
      for (const [id, value] of this.cache) {
        const prefix = `${sheet.name.toLowerCase()}!`;
        if (!id.startsWith(prefix)) continue;
        out.set(`${sheet.name}!${id.slice(prefix.length)}`, asScalar(value));
      }
    }
    return out;
  }

  private spill(sheet: SheetTab, origin: { col: number; row: number }, matrix: Matrix): Scalar | FormulaError {
    for (let r = 0; r < matrix.length; r += 1) {
      for (let c = 0; c < (matrix[r]?.length ?? 0); c += 1) {
        if (r === 0 && c === 0) continue;
        const key = cellKey(origin.col + c, origin.row + r);
        const occupied = sheet.cells[key];
        if (occupied && (occupied.f || occupied.v !== undefined)) return '#SPILL!';
      }
    }
    for (let r = 0; r < matrix.length; r += 1) {
      for (let c = 0; c < (matrix[r]?.length ?? 0); c += 1) {
        if (r === 0 && c === 0) continue;
        const key = cellKey(origin.col + c, origin.row + r);
        this.cache.set(`${sheet.name.toLowerCase()}!${key}`, matrix[r]![c] ?? null);
      }
    }
    this.spills.set(`${sheet.name.toLowerCase()}!${cellKey(origin.col, origin.row)}`, {
      rows: matrix.length,
      cols: matrix[0]?.length ?? 0,
    });
    return matrix[0]?.[0] ?? null;
  }

  spillRange(sheetName: string, key: string): Value {
    const sheet = this.sheets.get(sheetName.toLowerCase());
    if (!sheet) return '#REF!';
    const origin = parseKey(key);
    if (!origin) return '#REF!';
    this.cell(sheet.name, cellKey(origin.col, origin.row));
    const size = this.spills.get(`${sheet.name.toLowerCase()}!${cellKey(origin.col, origin.row)}`);
    if (!size) {
      const value = this.cell(sheet.name, cellKey(origin.col, origin.row));
      return [[asScalar(value)]];
    }
    const matrix: Matrix = [];
    for (let r = 0; r < size.rows; r += 1) {
      const row: Scalar[] = [];
      for (let c = 0; c < size.cols; c += 1) {
        row.push(asScalar(this.cell(sheet.name, cellKey(origin.col + c, origin.row + r))));
      }
      matrix.push(row);
    }
    return matrix;
  }

  private lookupSpill(sheetName: string, col: number, row: number): Scalar | FormulaError | undefined {
    for (const [id, size] of this.spills) {
      const prefix = `${sheetName.toLowerCase()}!`;
      if (!id.startsWith(prefix)) continue;
      const origin = parseKey(id.slice(prefix.length));
      if (!origin) continue;
      if (col < origin.col || row < origin.row || col >= origin.col + size.cols || row >= origin.row + size.rows) continue;
      const value = this.cache.get(`${sheetName.toLowerCase()}!${cellKey(col, row)}`);
      return asScalar(value ?? null);
    }
    return undefined;
  }

  range(addr: RangeAddr): Matrix {
    const sheet = this.sheetName(addr.sheet);
    if (!sheet) return [['#REF!']];
    const rows: Scalar[][] = [];
    for (let r = addr.r1; r <= addr.r2; r += 1) {
      const row: Scalar[] = [];
      for (let c = addr.c1; c <= addr.c2; c += 1) {
        const value = this.cell(sheet, cellKey(c, r));
        row.push(asScalar(value));
      }
      rows.push(row);
    }
    return rows;
  }

  evalSource(sheetName: string, source: string, current?: { col: number; row: number }): Value {
    try {
      const tokens = tokenize(source);
      const parser = new Parser(tokens);
      const ast = parser.parse();
      if (!parser.done()) return '#VALUE!';
      return this.eval(sheetName, ast, current);
    } catch (error) {
      return error instanceof FormulaFail ? error.code : '#VALUE!';
    }
  }

  private eval(sheetName: string, node: Node, current?: { col: number; row: number }): Value {
    switch (node.kind) {
      case 'num':
        return node.value;
      case 'str':
        return node.value;
      case 'bool':
        return node.value;
      case 'err':
        return node.value;
      case 'ref': {
        if (this.locals.has(node.raw.toUpperCase())) return this.locals.get(node.raw.toUpperCase())!;
        const spill = node.raw.endsWith('#');
        const raw = spill ? node.raw.slice(0, -1) : node.raw;
        const named = this.named(sheetName, raw);
        if (named && !spill) return named;
        const ref = parseRef(raw, sheetName);
        if (!ref?.sheet) return '#REF!';
        if (spill) return this.spillRange(ref.sheet, cellKey(ref.col, ref.row));
        return this.cell(ref.sheet, cellKey(ref.col, ref.row));
      }
      case 'range': {
        const addr = parseRange(node.raw, sheetName);
        if (!addr) return '#REF!';
        return this.range(addr);
      }
      case 'unary': {
        const value = scalarOf(this.eval(sheetName, node.expr, current));
        if (isError(value)) return value;
        const n = toNumber(value);
        if (n === null) return '#VALUE!';
        if (node.op === '%') return n / 100;
        return node.op === '-' ? -n : n;
      }
      case 'binary':
        return this.binary(sheetName, node, current);
      case 'call':
        return this.call(sheetName, node, current);
    }
  }

  private binary(sheetName: string, node: Extract<Node, { kind: 'binary' }>, current?: { col: number; row: number }): Value {
    const left = this.eval(sheetName, node.left, current);
    const right = this.eval(sheetName, node.right, current);
    if (isMatrix(left) || isMatrix(right)) return broadcastBinary(left, right, node.op);
    return applyBinary(left, right, node.op);
  }

  private call(sheetName: string, node: Extract<Node, { kind: 'call' }>, current?: { col: number; row: number }): Value {
    const name = node.name.toUpperCase();
    if (name === 'IF') {
      const cond = scalarOf(this.eval(sheetName, node.args[0] ?? { kind: 'bool', value: false }, current));
      if (isError(cond)) return cond;
      return truthy(cond)
        ? this.eval(sheetName, node.args[1] ?? { kind: 'num', value: 0 }, current)
        : this.eval(sheetName, node.args[2] ?? { kind: 'bool', value: false }, current);
    }
    if (name === 'IFERROR') {
      const value = this.eval(sheetName, node.args[0] ?? { kind: 'err', value: '#N/A' }, current);
      return isError(scalarOf(value)) || (isMatrix(value) && value.flat().some(isError))
        ? this.eval(sheetName, node.args[1] ?? { kind: 'num', value: 0 }, current)
        : value;
    }
    if (name === 'IFNA') {
      const value = this.eval(sheetName, node.args[0] ?? { kind: 'err', value: '#N/A' }, current);
      return scalarOf(value) === '#N/A' ? this.eval(sheetName, node.args[1] ?? { kind: 'num', value: 0 }, current) : value;
    }
    if (name === 'IFS') {
      for (let i = 0; i + 1 < node.args.length; i += 2) {
        const cond = scalarOf(this.eval(sheetName, node.args[i]!, current));
        if (isError(cond)) return cond;
        if (truthy(cond)) return this.eval(sheetName, node.args[i + 1]!, current);
      }
      return '#N/A';
    }
    if (name === 'AND' || name === 'OR' || name === 'XOR') {
      const flags = node.args.flatMap((arg) => flatten(this.eval(sheetName, arg, current))).map(truthy);
      if (name === 'AND') return flags.every(Boolean);
      if (name === 'OR') return flags.some(Boolean);
      return flags.filter(Boolean).length % 2 === 1;
    }
    if (name === 'NOT') return !truthy(scalarOf(this.eval(sheetName, node.args[0] ?? { kind: 'bool', value: false }, current)));
    if (name === 'TRUE') return true;
    if (name === 'FALSE') return false;
    if (name === 'HOLQEN') {
      const key = textOf(scalarOf(this.eval(sheetName, node.args[0] ?? { kind: 'str', value: '' }, current))).toLowerCase();
      return key in this.live ? this.live[key]! : '#N/A';
    }
    if (name === 'LET') {
      if (node.args.length < 3) return '#VALUE!';
      const saved = new Map(this.locals);
      for (let i = 0; i + 1 < node.args.length - 1; i += 2) {
        const nameNode = node.args[i];
        if (!nameNode || nameNode.kind !== 'ref') {
          this.locals.clear();
          for (const [key, value] of saved) this.locals.set(key, value);
          return '#NAME?';
        }
        this.locals.set(nameNode.raw.toUpperCase(), this.eval(sheetName, node.args[i + 1]!, current));
      }
      const result = this.eval(sheetName, node.args[node.args.length - 1]!, current);
      this.locals.clear();
      for (const [key, value] of saved) this.locals.set(key, value);
      return result;
    }
    if (name === 'INDIRECT') {
      const raw = textOf(scalarOf(this.eval(sheetName, node.args[0] ?? { kind: 'str', value: '' }, current)));
      const range = parseRange(raw, sheetName);
      if (range && (range.c1 !== range.c2 || range.r1 !== range.r2)) return this.range(range);
      const ref = parseRef(raw, sheetName);
      if (!ref?.sheet) return '#REF!';
      return this.cell(ref.sheet, cellKey(ref.col, ref.row));
    }
    if (name === 'OFFSET') {
      const origin = node.args[0];
      if (!origin || origin.kind !== 'ref') return '#VALUE!';
      const ref = parseRef(origin.raw, sheetName);
      if (!ref?.sheet) return '#REF!';
      const rows = numArg(this.eval(sheetName, node.args[1] ?? { kind: 'num', value: 0 }, current)) ?? 0;
      const cols = numArg(this.eval(sheetName, node.args[2] ?? { kind: 'num', value: 0 }, current)) ?? 0;
      const height = Math.max(1, numArg(this.eval(sheetName, node.args[3] ?? { kind: 'num', value: 1 }, current)) ?? 1);
      const width = Math.max(1, numArg(this.eval(sheetName, node.args[4] ?? { kind: 'num', value: 1 }, current)) ?? 1);
      const r1 = ref.row + rows;
      const c1 = ref.col + cols;
      if (r1 < 0 || c1 < 0) return '#REF!';
      if (height === 1 && width === 1) return this.cell(ref.sheet, cellKey(c1, r1));
      return this.range({ sheet: ref.sheet, c1, r1, c2: c1 + width - 1, r2: r1 + height - 1 });
    }

    const args = node.args.map((arg) => this.eval(sheetName, arg, current));
    const flat = args.flatMap(flatten);
    const firstError = args.map(scalarOf).find(isError) ?? flat.find(isError);
    const numbers = flat.map(toNumber).filter((n): n is number => n !== null);

    switch (name) {
      case 'SUM':
        return firstError && args.some((arg) => isError(scalarOf(arg))) ? firstError : numbers.reduce((a, b) => a + b, 0);
      case 'AVERAGE':
        return numbers.length === 0 ? '#DIV/0!' : numbers.reduce((a, b) => a + b, 0) / numbers.length;
      case 'MIN':
        return numbers.length === 0 ? 0 : Math.min(...numbers);
      case 'MAX':
        return numbers.length === 0 ? 0 : Math.max(...numbers);
      case 'COUNT':
        return numbers.length;
      case 'COUNTA':
        return flat.filter((item) => item !== null && item !== '').length;
      case 'COUNTBLANK':
        return flat.filter((item) => item === null || item === '').length;
      case 'PRODUCT':
        return numbers.reduce((a, b) => a * b, 1);
      case 'MEDIAN': {
        if (numbers.length === 0) return '#NUM!';
        const sorted = [...numbers].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
      }
      case 'ROUND':
        return roundTo(numArg(args[0]), numArg(args[1]) ?? 0, 'round');
      case 'ROUNDUP':
        return roundTo(numArg(args[0]), numArg(args[1]) ?? 0, 'up');
      case 'ROUNDDOWN':
        return roundTo(numArg(args[0]), numArg(args[1]) ?? 0, 'down');
      case 'ABS':
        return mapNum(args[0], Math.abs);
      case 'INT':
        return mapNum(args[0], Math.floor);
      case 'SQRT': {
        const n = numArg(args[0]);
        return n === null ? '#VALUE!' : n < 0 ? '#NUM!' : Math.sqrt(n);
      }
      case 'POWER': {
        const a = numArg(args[0]);
        const b = numArg(args[1]);
        if (a === null || b === null) return '#VALUE!';
        const result = a ** b;
        return Number.isFinite(result) ? result : '#NUM!';
      }
      case 'MOD': {
        const a = numArg(args[0]);
        const b = numArg(args[1]);
        if (a === null || b === null) return '#VALUE!';
        return b === 0 ? '#DIV/0!' : a % b;
      }
      case 'CONCAT':
      case 'CONCATENATE':
        return flat.map(textOf).join('');
      case 'LEFT':
        return textOf(scalarOf(args[0] ?? null)).slice(0, Math.max(0, numArg(args[1]) ?? 1));
      case 'RIGHT': {
        const text = textOf(scalarOf(args[0] ?? null));
        const n = Math.max(0, numArg(args[1]) ?? 1);
        return text.slice(Math.max(0, text.length - n));
      }
      case 'MID': {
        const text = textOf(scalarOf(args[0] ?? null));
        const start = Math.max(1, numArg(args[1]) ?? 1);
        const len = Math.max(0, numArg(args[2]) ?? 0);
        return text.slice(start - 1, start - 1 + len);
      }
      case 'LEN':
        return textOf(scalarOf(args[0] ?? null)).length;
      case 'TRIM':
        return textOf(scalarOf(args[0] ?? null)).trim().replace(/\s+/g, ' ');
      case 'UPPER':
        return textOf(scalarOf(args[0] ?? null)).toUpperCase();
      case 'LOWER':
        return textOf(scalarOf(args[0] ?? null)).toLowerCase();
      case 'PROPER':
        return textOf(scalarOf(args[0] ?? null)).replace(/\w\S*/g, (word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase());
      case 'SUBSTITUTE':
        return textOf(scalarOf(args[0] ?? null)).split(textOf(scalarOf(args[1] ?? null))).join(textOf(scalarOf(args[2] ?? null)));
      case 'FIND': {
        const at = textOf(scalarOf(args[1] ?? null)).indexOf(textOf(scalarOf(args[0] ?? null)), Math.max(0, (numArg(args[2]) ?? 1) - 1));
        return at < 0 ? '#VALUE!' : at + 1;
      }
      case 'SEARCH': {
        const at = textOf(scalarOf(args[1] ?? null)).toLowerCase().indexOf(textOf(scalarOf(args[0] ?? null)).toLowerCase(), Math.max(0, (numArg(args[2]) ?? 1) - 1));
        return at < 0 ? '#VALUE!' : at + 1;
      }
      case 'VALUE': {
        const n = toNumber(scalarOf(args[0] ?? null));
        return n === null ? '#VALUE!' : n;
      }
      case 'N':
        return toNumber(scalarOf(args[0] ?? null)) ?? 0;
      case 'T':
        return typeof scalarOf(args[0] ?? null) === 'string' ? scalarOf(args[0] ?? null) : '';
      case 'ISBLANK':
        return scalarOf(args[0] ?? null) === null || scalarOf(args[0] ?? null) === '';
      case 'ISNUMBER':
        return typeof scalarOf(args[0] ?? null) === 'number';
      case 'ISTEXT':
        return typeof scalarOf(args[0] ?? null) === 'string' && !isError(scalarOf(args[0] ?? null));
      case 'ISERROR':
        return isError(scalarOf(args[0] ?? null));
      case 'ISNA':
        return scalarOf(args[0] ?? null) === '#N/A';
      case 'TODAY':
        return dateSerial(new Date());
      case 'NOW':
        return dateSerial(new Date(), true);
      case 'DATE': {
        const y = numArg(args[0]);
        const m = numArg(args[1]);
        const d = numArg(args[2]);
        if (y === null || m === null || d === null) return '#VALUE!';
        return dateSerial(new Date(Date.UTC(y, m - 1, d)));
      }
      case 'YEAR':
      case 'MONTH':
      case 'DAY': {
        const serial = numArg(args[0]);
        if (serial === null) return '#VALUE!';
        const date = serialToDate(serial);
        if (name === 'YEAR') return date.getUTCFullYear();
        if (name === 'MONTH') return date.getUTCMonth() + 1;
        return date.getUTCDate();
      }
      case 'WEEKDAY': {
        const serial = numArg(args[0]);
        if (serial === null) return '#VALUE!';
        return serialToDate(serial).getUTCDay() + 1;
      }
      case 'TEXT':
        return formatText(scalarOf(args[0] ?? null), textOf(scalarOf(args[1] ?? null)));
      case 'SUMIF':
        return this.sumIf(args, false);
      case 'COUNTIF':
        return this.sumIf(args, true);
      case 'AVERAGEIF': {
        const sum = this.sumIf(args, false);
        const count = this.sumIf([args[0]!, args[1]!, args[0]!], true);
        if (isError(sum) || isError(count)) return isError(sum) ? sum : count;
        return count === 0 ? '#DIV/0!' : Number(sum) / Number(count);
      }
      case 'SUMIFS':
        return this.sumIfs(args, false);
      case 'COUNTIFS':
        return this.sumIfs(args, true);
      case 'VLOOKUP':
        return lookup(args, true);
      case 'HLOOKUP':
        return lookup(args, false);
      case 'INDEX':
        return indexFn(args);
      case 'MATCH':
        return matchFn(args);
      case 'XLOOKUP':
        return xlookup(args);
      case 'CHOOSE': {
        const index = numArg(args[0]);
        if (index === null || index < 1 || index >= args.length) return '#VALUE!';
        return args[index] ?? '#VALUE!';
      }
      case 'SWITCH': {
        const needle = scalarOf(args[0] ?? null);
        for (let i = 1; i + 1 < args.length; i += 2) {
          if (same(needle, scalarOf(args[i]!))) return args[i + 1]!;
        }
        return args.length % 2 === 0 ? args[args.length - 1]! : '#N/A';
      }
      case 'ROW': {
        if (!node.args[0]) return current ? current.row + 1 : '#VALUE!';
        if (node.args[0]?.kind === 'ref') {
          const ref = parseRef(node.args[0].raw, sheetName);
          return ref ? ref.row + 1 : '#REF!';
        }
        return '#VALUE!';
      }
      case 'COLUMN': {
        if (!node.args[0]) return current ? current.col + 1 : '#VALUE!';
        if (node.args[0]?.kind === 'ref') {
          const ref = parseRef(node.args[0].raw, sheetName);
          return ref ? ref.col + 1 : '#REF!';
        }
        return '#VALUE!';
      }
      case 'ROWS': {
        const matrix = matrixOf(args[0] ?? null);
        return matrix.length;
      }
      case 'COLUMNS': {
        const matrix = matrixOf(args[0] ?? null);
        return matrix[0]?.length ?? 0;
      }
      case 'PI':
        return Math.PI;
      case 'LN':
        return mapNum(args[0], Math.log);
      case 'LOG10':
        return mapNum(args[0], Math.log10);
      case 'LOG': {
        const n = numArg(args[0]);
        const base = numArg(args[1]) ?? 10;
        if (n === null || n <= 0 || base <= 0 || base === 1) return '#NUM!';
        return Math.log(n) / Math.log(base);
      }
      case 'EXP':
        return mapNum(args[0], Math.exp);
      case 'SIGN': {
        const n = numArg(args[0]);
        return n === null ? '#VALUE!' : Math.sign(n);
      }
      case 'TRUNC': {
        const n = numArg(args[0]);
        return n === null ? '#VALUE!' : Math.trunc(n);
      }
      case 'CEILING':
      case 'CEILING.MATH': {
        const n = numArg(args[0]);
        const sig = numArg(args[1]) ?? 1;
        if (n === null || sig === 0) return '#VALUE!';
        return Math.ceil(n / sig) * sig;
      }
      case 'FLOOR':
      case 'FLOOR.MATH': {
        const n = numArg(args[0]);
        const sig = numArg(args[1]) ?? 1;
        if (n === null || sig === 0) return '#VALUE!';
        return Math.floor(n / sig) * sig;
      }
      case 'EVEN': {
        const n = numArg(args[0]);
        if (n === null) return '#VALUE!';
        const rounded = Math.ceil(Math.abs(n));
        return Math.sign(n || 1) * (rounded % 2 === 0 ? rounded : rounded + 1);
      }
      case 'ODD': {
        const n = numArg(args[0]);
        if (n === null) return '#VALUE!';
        const rounded = Math.ceil(Math.abs(n));
        return Math.sign(n || 1) * (rounded % 2 === 1 ? rounded : rounded + 1);
      }
      case 'FACT': {
        const n = numArg(args[0]);
        if (n === null || n < 0 || n > 170) return '#NUM!';
        let out = 1;
        for (let i = 2; i <= Math.floor(n); i += 1) out *= i;
        return out;
      }
      case 'RAND':
        return Math.random();
      case 'RANDBETWEEN': {
        const a = numArg(args[0]);
        const b = numArg(args[1]);
        if (a === null || b === null) return '#VALUE!';
        const min = Math.ceil(Math.min(a, b));
        const max = Math.floor(Math.max(a, b));
        return min + Math.floor(Math.random() * (max - min + 1));
      }
      case 'SIN':
        return mapNum(args[0], Math.sin);
      case 'COS':
        return mapNum(args[0], Math.cos);
      case 'TAN':
        return mapNum(args[0], Math.tan);
      case 'RADIANS':
        return mapNum(args[0], (n) => (n * Math.PI) / 180);
      case 'DEGREES':
        return mapNum(args[0], (n) => (n * 180) / Math.PI);
      case 'STDEV':
      case 'STDEV.S':
        return stdev(numbers, true);
      case 'STDEVP':
      case 'STDEV.P':
        return stdev(numbers, false);
      case 'VAR':
      case 'VAR.S':
        return variance(numbers, true);
      case 'VARP':
      case 'VAR.P':
        return variance(numbers, false);
      case 'LARGE': {
        const k = numArg(args[args.length - 1]);
        const list = flatten(args[0] ?? null).map(toNumber).filter((n): n is number => n !== null).sort((a, b) => b - a);
        if (k === null || k < 1 || k > list.length) return '#NUM!';
        return list[k - 1]!;
      }
      case 'SMALL': {
        const k = numArg(args[args.length - 1]);
        const list = flatten(args[0] ?? null).map(toNumber).filter((n): n is number => n !== null).sort((a, b) => a - b);
        if (k === null || k < 1 || k > list.length) return '#NUM!';
        return list[k - 1]!;
      }
      case 'RANK':
      case 'RANK.EQ': {
        const n = numArg(args[0]);
        const list = flatten(args[1] ?? null).map(toNumber).filter((item): item is number => item !== null);
        const order = numArg(args[2]) ?? 0;
        if (n === null) return '#VALUE!';
        const sorted = [...list].sort((a, b) => (order === 0 ? b - a : a - b));
        const at = sorted.findIndex((item) => item === n);
        return at < 0 ? '#N/A' : at + 1;
      }
      case 'MODE':
      case 'MODE.SNGL': {
        if (numbers.length === 0) return '#N/A';
        const counts = new Map<number, number>();
        for (const n of numbers) counts.set(n, (counts.get(n) ?? 0) + 1);
        let best = numbers[0]!;
        let hits = 0;
        for (const [n, count] of counts) {
          if (count > hits) {
            best = n;
            hits = count;
          }
        }
        return hits < 2 ? '#N/A' : best;
      }
      case 'PERCENTILE':
      case 'PERCENTILE.INC': {
        const k = numArg(args[1]);
        const list = [...numbers].sort((a, b) => a - b);
        if (k === null || k < 0 || k > 1 || list.length === 0) return '#NUM!';
        const idx = (list.length - 1) * k;
        const lo = Math.floor(idx);
        const hi = Math.ceil(idx);
        return list[lo]! + (list[hi]! - list[lo]!) * (idx - lo);
      }
      case 'SUMPRODUCT': {
        const matrices = args.map(matrixOf);
        const rows = matrices[0]?.length ?? 0;
        const cols = matrices[0]?.[0]?.length ?? 0;
        let total = 0;
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) {
            let product = 1;
            for (const matrix of matrices) {
              const n = toNumber(matrix[r]?.[c] ?? 0);
              product *= n ?? 0;
            }
            total += product;
          }
        }
        return total;
      }
      case 'AVERAGEIFS': {
        const avgRange = matrixOf(args[0] ?? null);
        const pairs: { range: Matrix; criteria: Scalar }[] = [];
        for (let i = 1; i + 1 < args.length; i += 2) {
          pairs.push({ range: matrixOf(args[i]!), criteria: scalarOf(args[i + 1]!) });
        }
        if (pairs.length === 0) return 0;
        let total = 0;
        let count = 0;
        for (let r = 0; r < (pairs[0]!.range.length); r += 1) {
          for (let c = 0; c < (pairs[0]!.range[0]?.length ?? 0); c += 1) {
            if (!pairs.every((pair) => matches(pair.range[r]?.[c] ?? null, pair.criteria))) continue;
            const n = toNumber(avgRange[r]?.[c] ?? null);
            if (n !== null) {
              total += n;
              count += 1;
            }
          }
        }
        return count === 0 ? '#DIV/0!' : total / count;
      }
      case 'MAXIFS':
      case 'MINIFS': {
        const target = matrixOf(args[0] ?? null);
        const pairs: { range: Matrix; criteria: Scalar }[] = [];
        for (let i = 1; i + 1 < args.length; i += 2) {
          pairs.push({ range: matrixOf(args[i]!), criteria: scalarOf(args[i + 1]!) });
        }
        const found: number[] = [];
        for (let r = 0; r < (pairs[0]?.range.length ?? 0); r += 1) {
          for (let c = 0; c < (pairs[0]?.range[0]?.length ?? 0); c += 1) {
            if (!pairs.every((pair) => matches(pair.range[r]?.[c] ?? null, pair.criteria))) continue;
            const n = toNumber(target[r]?.[c] ?? null);
            if (n !== null) found.push(n);
          }
        }
        if (found.length === 0) return 0;
        return name === 'MAXIFS' ? Math.max(...found) : Math.min(...found);
      }
      case 'TEXTJOIN': {
        const delim = textOf(scalarOf(args[0] ?? null));
        const skip = args[1] === undefined ? true : truthy(scalarOf(args[1]));
        const parts = args.slice(2).flatMap(flatten).map(textOf).filter((item) => (skip ? item !== '' : true));
        return parts.join(delim);
      }
      case 'REPLACE': {
        const text = textOf(scalarOf(args[0] ?? null));
        const start = Math.max(1, numArg(args[1]) ?? 1);
        const len = Math.max(0, numArg(args[2]) ?? 0);
        return `${text.slice(0, start - 1)}${textOf(scalarOf(args[3] ?? null))}${text.slice(start - 1 + len)}`;
      }
      case 'REPT':
        return textOf(scalarOf(args[0] ?? null)).repeat(Math.max(0, Math.min(1000, numArg(args[1]) ?? 0)));
      case 'EXACT':
        return textOf(scalarOf(args[0] ?? null)) === textOf(scalarOf(args[1] ?? null));
      case 'CHAR': {
        const n = numArg(args[0]);
        return n === null ? '#VALUE!' : String.fromCharCode(n);
      }
      case 'CODE': {
        const text = textOf(scalarOf(args[0] ?? null));
        return text ? text.charCodeAt(0) : '#VALUE!';
      }
      case 'CLEAN':
        return textOf(scalarOf(args[0] ?? null)).replace(/[\u0000-\u001F]/g, '');
      case 'ISLOGICAL':
        return typeof scalarOf(args[0] ?? null) === 'boolean';
      case 'ISNONTEXT':
        return typeof scalarOf(args[0] ?? null) !== 'string' || isError(scalarOf(args[0] ?? null));
      case 'ISREF':
        return node.args[0]?.kind === 'ref' || node.args[0]?.kind === 'range';
      case 'HOUR':
      case 'MINUTE':
      case 'SECOND': {
        const serial = numArg(args[0]);
        if (serial === null) return '#VALUE!';
        const frac = serial - Math.floor(serial);
        const seconds = Math.round(frac * 86400);
        if (name === 'HOUR') return Math.floor(seconds / 3600) % 24;
        if (name === 'MINUTE') return Math.floor(seconds / 60) % 60;
        return seconds % 60;
      }
      case 'TIME': {
        const h = numArg(args[0]) ?? 0;
        const m = numArg(args[1]) ?? 0;
        const s = numArg(args[2]) ?? 0;
        return ((h * 3600 + m * 60 + s) % 86400) / 86400;
      }
      case 'DAYS': {
        const end = numArg(args[0]);
        const start = numArg(args[1]);
        if (end === null || start === null) return '#VALUE!';
        return Math.floor(end) - Math.floor(start);
      }
      case 'EDATE': {
        const serial = numArg(args[0]);
        const months = numArg(args[1]);
        if (serial === null || months === null) return '#VALUE!';
        const date = serialToDate(serial);
        date.setUTCMonth(date.getUTCMonth() + months);
        return dateSerial(date);
      }
      case 'EOMONTH': {
        const serial = numArg(args[0]);
        const months = numArg(args[1]) ?? 0;
        if (serial === null) return '#VALUE!';
        const date = serialToDate(serial);
        return dateSerial(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months + 1, 0)));
      }
      case 'DATEDIF': {
        const start = numArg(args[0]);
        const end = numArg(args[1]);
        const unit = textOf(scalarOf(args[2] ?? 'D')).toUpperCase();
        if (start === null || end === null || end < start) return '#NUM!';
        const a = serialToDate(start);
        const b = serialToDate(end);
        if (unit === 'Y') return b.getUTCFullYear() - a.getUTCFullYear() - (b.getUTCMonth() < a.getUTCMonth() || (b.getUTCMonth() === a.getUTCMonth() && b.getUTCDate() < a.getUTCDate()) ? 1 : 0);
        if (unit === 'M') return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() - (b.getUTCDate() < a.getUTCDate() ? 1 : 0);
        return Math.floor(end) - Math.floor(start);
      }
      case 'NETWORKDAYS': {
        const start = numArg(args[0]);
        const end = numArg(args[1]);
        if (start === null || end === null) return '#VALUE!';
        let count = 0;
        const from = Math.min(start, end);
        const to = Math.max(start, end);
        for (let day = Math.floor(from); day <= Math.floor(to); day += 1) {
          const dow = serialToDate(day).getUTCDay();
          if (dow !== 0 && dow !== 6) count += 1;
        }
        return start <= end ? count : -count;
      }
      case 'ADDRESS': {
        const row = numArg(args[0]);
        const col = numArg(args[1]);
        if (row === null || col === null || row < 1 || col < 1) return '#VALUE!';
        return cellKey(col - 1, row - 1);
      }
      case 'HYPERLINK':
        return textOf(scalarOf(args[1] ?? args[0] ?? null));
      case 'NUMBERVALUE': {
        const n = toNumber(scalarOf(args[0] ?? null));
        return n === null ? '#VALUE!' : n;
      }
      case 'DOLLAR': {
        const n = numArg(args[0]);
        return n === null ? '#VALUE!' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
      }
      case 'FIXED': {
        const n = numArg(args[0]);
        const d = numArg(args[1]) ?? 2;
        return n === null ? '#VALUE!' : n.toFixed(Math.max(0, d));
      }
      case 'DEC2HEX': {
        const n = numArg(args[0]);
        return n === null ? '#VALUE!' : Math.trunc(n).toString(16).toUpperCase();
      }
      case 'HEX2DEC': {
        const text = textOf(scalarOf(args[0] ?? null));
        const n = Number.parseInt(text, 16);
        return Number.isFinite(n) ? n : '#NUM!';
      }
      case 'DEC2BIN': {
        const n = numArg(args[0]);
        return n === null ? '#VALUE!' : Math.trunc(n).toString(2);
      }
      case 'BIN2DEC': {
        const n = Number.parseInt(textOf(scalarOf(args[0] ?? null)), 2);
        return Number.isFinite(n) ? n : '#NUM!';
      }
      case 'LOOKUP':
        return lookup(args, true);
      case 'COUNTUNIQUE': {
        const seen = new Set(flat.filter((item) => item !== null && item !== '').map((item) => textOf(item)));
        return seen.size;
      }
      case 'UNIQUE': {
        const matrix = matrixOf(args[0] ?? null);
        const byCol = truthy(scalarOf(args[1] ?? false));
        if (byCol) {
          const cols = matrix[0]?.length ?? 0;
          const kept: number[] = [];
          const seen = new Set<string>();
          for (let c = 0; c < cols; c += 1) {
            const sig = matrix.map((row) => textOf(row[c] ?? null)).join('\u0001');
            if (seen.has(sig)) continue;
            seen.add(sig);
            kept.push(c);
          }
          return matrix.map((row) => kept.map((c) => row[c] ?? null));
        }
        const seen = new Set<string>();
        const rows: Matrix = [];
        for (const row of matrix) {
          const sig = row.map((item) => textOf(item)).join('\u0001');
          if (seen.has(sig)) continue;
          seen.add(sig);
          rows.push(row);
        }
        return rows.length ? rows : [[null]];
      }
      case 'SORT': {
        const matrix = matrixOf(args[0] ?? null).map((row) => [...row]);
        const index = Math.max(1, numArg(args[1]) ?? 1) - 1;
        const order = numArg(args[2]) ?? 1;
        matrix.sort((a, b) => {
          const av = a[index] ?? null;
          const bv = b[index] ?? null;
          const cmp = compare(av, bv, '<') ? -1 : compare(av, bv, '>') ? 1 : 0;
          return order < 0 ? -cmp : cmp;
        });
        return matrix;
      }
      case 'FILTER': {
        const matrix = matrixOf(args[0] ?? null);
        const include = flatten(args[1] ?? null);
        const rows = matrix.filter((_, i) => truthy(include[i] ?? false));
        if (rows.length === 0) return args[2] ?? '#N/A';
        return rows;
      }
      case 'SEQUENCE': {
        const rows = Math.max(1, numArg(args[0]) ?? 1);
        const cols = Math.max(1, numArg(args[1]) ?? 1);
        const start = numArg(args[2]) ?? 1;
        const step = numArg(args[3]) ?? 1;
        const matrix: Matrix = [];
        let n = start;
        for (let r = 0; r < rows; r += 1) {
          const row: Scalar[] = [];
          for (let c = 0; c < cols; c += 1) {
            row.push(n);
            n += step;
          }
          matrix.push(row);
        }
        return matrix;
      }
      case 'TRANSPOSE': {
        const matrix = matrixOf(args[0] ?? null);
        const rows = matrix.length;
        const cols = matrix[0]?.length ?? 0;
        const out: Matrix = [];
        for (let c = 0; c < cols; c += 1) {
          const row: Scalar[] = [];
          for (let r = 0; r < rows; r += 1) row.push(matrix[r]?.[c] ?? null);
          out.push(row);
        }
        return out;
      }
      case 'TEXTSPLIT': {
        const text = textOf(scalarOf(args[0] ?? null));
        const colDelim = textOf(scalarOf(args[1] ?? ','));
        const rowDelim = args[2] === undefined ? '' : textOf(scalarOf(args[2]));
        const lines = rowDelim ? text.split(rowDelim) : [text];
        return lines.map((line) => line.split(colDelim || ','));
      }
      case 'TAKE': {
        const matrix = matrixOf(args[0] ?? null);
        const rows = numArg(args[1]) ?? matrix.length;
        const cols = numArg(args[2]) ?? (matrix[0]?.length ?? 1);
        const r0 = rows < 0 ? Math.max(0, matrix.length + rows) : 0;
        const c0 = cols < 0 ? Math.max(0, (matrix[0]?.length ?? 0) + cols) : 0;
        return matrix.slice(r0, r0 + Math.abs(rows)).map((row) => row.slice(c0, c0 + Math.abs(cols)));
      }
      case 'DROP': {
        const matrix = matrixOf(args[0] ?? null);
        const rows = numArg(args[1]) ?? 0;
        const cols = numArg(args[2]) ?? 0;
        const sliced = rows >= 0 ? matrix.slice(rows) : matrix.slice(0, Math.max(0, matrix.length + rows));
        return sliced.map((row) => (cols >= 0 ? row.slice(cols) : row.slice(0, Math.max(0, row.length + cols))));
      }
      case 'SUBTOTAL': {
        const fn = numArg(args[0]) ?? 9;
        const nums = args.slice(1).flatMap(flatten).map(toNumber).filter((n): n is number => n !== null);
        if (fn === 1 || fn === 101) return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : '#DIV/0!';
        if (fn === 2 || fn === 102) return nums.length;
        if (fn === 3 || fn === 103) return args.slice(1).flatMap(flatten).filter((item) => item !== null && item !== '').length;
        if (fn === 4 || fn === 104) return nums.length ? Math.max(...nums) : 0;
        if (fn === 5 || fn === 105) return nums.length ? Math.min(...nums) : 0;
        return nums.reduce((a, b) => a + b, 0);
      }
      case 'WORKDAY': {
        const start = numArg(args[0]);
        let days = numArg(args[1]);
        if (start === null || days === null) return '#VALUE!';
        let serial = Math.floor(start);
        const step = days < 0 ? -1 : 1;
        days = Math.abs(days);
        while (days > 0) {
          serial += step;
          const dow = serialToDate(serial).getUTCDay();
          if (dow !== 0 && dow !== 6) days -= 1;
        }
        return serial;
      }
      case 'YEARFRAC': {
        const start = numArg(args[0]);
        const end = numArg(args[1]);
        if (start === null || end === null) return '#VALUE!';
        return Math.abs(end - start) / 365;
      }
      case 'DATEVALUE': {
        const parsed = Date.parse(textOf(scalarOf(args[0] ?? null)));
        return Number.isNaN(parsed) ? '#VALUE!' : dateSerial(new Date(parsed));
      }
      case 'TIMEVALUE': {
        const text = textOf(scalarOf(args[0] ?? null));
        const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
        if (!match) return '#VALUE!';
        return (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] ?? 0)) / 86400;
      }
      case 'WEEKNUM': {
        const serial = numArg(args[0]);
        if (serial === null) return '#VALUE!';
        const date = serialToDate(serial);
        const start = Date.UTC(date.getUTCFullYear(), 0, 1);
        return Math.floor((date.getTime() - start) / 86400000 / 7) + 1;
      }
      case 'ISOWEEKNUM': {
        const serial = numArg(args[0]);
        if (serial === null) return '#VALUE!';
        const date = serialToDate(serial);
        const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
        thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7));
        const week1 = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
        return 1 + Math.round(((thursday.getTime() - week1.getTime()) / 86400000 - 3 + ((week1.getUTCDay() + 6) % 7)) / 7);
      }
      case 'QUARTILE':
      case 'QUARTILE.INC': {
        const nums = flatten(args[0] ?? null).map(toNumber).filter((n): n is number => n !== null).sort((a, b) => a - b);
        const q = numArg(args[1]);
        if (!nums.length || q === null || q < 0 || q > 4) return '#NUM!';
        const idx = (nums.length - 1) * (q / 4);
        const lo = Math.floor(idx);
        const hi = Math.ceil(idx);
        return nums[lo]! + (nums[hi]! - nums[lo]!) * (idx - lo);
      }
      case 'FORECAST':
      case 'FORECAST.LINEAR': {
        const x = numArg(args[0]);
        const ys = flatten(args[1] ?? null).map(toNumber).filter((n): n is number => n !== null);
        const xs = flatten(args[2] ?? null).map(toNumber).filter((n): n is number => n !== null);
        const n = Math.min(xs.length, ys.length);
        if (x === null || n < 2) return '#N/A';
        const meanX = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
        const meanY = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
        let num = 0;
        let den = 0;
        for (let i = 0; i < n; i += 1) {
          num += (xs[i]! - meanX) * (ys[i]! - meanY);
          den += (xs[i]! - meanX) ** 2;
        }
        if (den === 0) return '#DIV/0!';
        const slope = num / den;
        return meanY + slope * (x - meanX);
      }
      case 'SLOPE':
      case 'INTERCEPT':
      case 'CORREL': {
        const ys = flatten(args[0] ?? null).map(toNumber).filter((n): n is number => n !== null);
        const xs = flatten(args[1] ?? null).map(toNumber).filter((n): n is number => n !== null);
        const n = Math.min(xs.length, ys.length);
        if (n < 2) return '#N/A';
        const meanX = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
        const meanY = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
        let num = 0;
        let denX = 0;
        let denY = 0;
        for (let i = 0; i < n; i += 1) {
          num += (xs[i]! - meanX) * (ys[i]! - meanY);
          denX += (xs[i]! - meanX) ** 2;
          denY += (ys[i]! - meanY) ** 2;
        }
        if (name === 'CORREL') return denX === 0 || denY === 0 ? '#DIV/0!' : num / Math.sqrt(denX * denY);
        if (denX === 0) return '#DIV/0!';
        const slope = num / denX;
        return name === 'SLOPE' ? slope : meanY - slope * meanX;
      }
      case 'TEXTBEFORE': {
        const text = textOf(scalarOf(args[0] ?? null));
        const delim = textOf(scalarOf(args[1] ?? null));
        const at = text.indexOf(delim);
        return at === -1 ? (args[3] === undefined ? '#N/A' : scalarOf(args[3])) : text.slice(0, at);
      }
      case 'TEXTAFTER': {
        const text = textOf(scalarOf(args[0] ?? null));
        const delim = textOf(scalarOf(args[1] ?? null));
        const at = text.indexOf(delim);
        return at === -1 ? (args[3] === undefined ? '#N/A' : scalarOf(args[3])) : text.slice(at + delim.length);
      }
      case 'ARRAYTOTEXT':
        return flatten(args[0] ?? null).map(textOf).join(', ');
      case 'VALUETOTEXT':
        return textOf(scalarOf(args[0] ?? null));
      case 'MAXA':
      case 'MINA': {
        const nums = flat.map((item) => (typeof item === 'boolean' ? (item ? 1 : 0) : toNumber(item))).filter((n): n is number => n !== null);
        if (!nums.length) return 0;
        return name === 'MAXA' ? Math.max(...nums) : Math.min(...nums);
      }
      default:
        return '#NAME?';
    }
  }

  private named(sheetName: string, raw: string): Value | null {
    const hit = this.book.namedRanges.find((item) => item.name.toLowerCase() === raw.toLowerCase());
    if (!hit) return null;
    const addr = parseRange(hit.range.includes('!') ? hit.range : `${hit.sheet}!${hit.range}`, sheetName);
    if (!addr) return '#REF!';
    const matrix = this.range(addr);
    return matrix.length === 1 && matrix[0]?.length === 1 ? matrix[0][0]! : matrix;
  }

  private sheetName(name: string | null): string | null {
    if (!name) return this.book.sheets[0]?.name ?? null;
    return this.sheets.get(name.toLowerCase())?.name ?? null;
  }

  private sumIf(args: Value[], countOnly: boolean): Value {
    const range = matrixOf(args[0] ?? null);
    const criteria = scalarOf(args[1] ?? null);
    const sumRange = matrixOf(args[2] ?? args[0] ?? null);
    if (isError(criteria)) return criteria;
    let total = 0;
    let count = 0;
    for (let r = 0; r < range.length; r += 1) {
      for (let c = 0; c < (range[r]?.length ?? 0); c += 1) {
        if (!matches(range[r]![c]!, criteria)) continue;
        count += 1;
        if (!countOnly) {
          const n = toNumber(sumRange[r]?.[c] ?? null);
          if (n !== null) total += n;
        }
      }
    }
    return countOnly ? count : total;
  }

  private sumIfs(args: Value[], countOnly: boolean): Value {
    const sumRange = matrixOf(args[0] ?? null);
    const pairs: { range: Matrix; criteria: Scalar }[] = [];
    const start = countOnly ? 0 : 1;
    for (let i = start; i + 1 < args.length; i += 2) {
      pairs.push({ range: matrixOf(args[i]!), criteria: scalarOf(args[i + 1]!) });
    }
    if (pairs.length === 0) return 0;
    let total = 0;
    let count = 0;
    const rows = pairs[0]!.range.length;
    const cols = pairs[0]!.range[0]?.length ?? 0;
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        if (!pairs.every((pair) => matches(pair.range[r]?.[c] ?? null, pair.criteria))) continue;
        count += 1;
        if (!countOnly) {
          const n = toNumber(sumRange[r]?.[c] ?? null);
          if (n !== null) total += n;
        }
      }
    }
    return countOnly ? count : total;
  }
}

type Node =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'err'; value: FormulaError }
  | { kind: 'ref'; raw: string }
  | { kind: 'range'; raw: string }
  | { kind: 'unary'; op: '+' | '-' | '%'; expr: Node }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'call'; name: string; args: Node[] };

type Token =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'id'; v: string }
  | { t: 'op'; v: string }
  | { t: 'err'; v: FormulaError };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      let text = '';
      i += 1;
      while (i < source.length) {
        if (source[i] === '"' && source[i + 1] === '"') {
          text += '"';
          i += 2;
          continue;
        }
        if (source[i] === '"') break;
        text += source[i];
        i += 1;
      }
      i += 1;
      tokens.push({ t: 'str', v: text });
      continue;
    }
    if (ch === '#') {
      const rest = source.slice(i).toUpperCase();
      const err = [...ERRORS].find((item) => rest.startsWith(item));
      if (!err) throw new FormulaFail('#VALUE!');
      tokens.push({ t: 'err', v: err as FormulaError });
      i += err.length;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(source.slice(i));
      if (!match) throw new FormulaFail('#VALUE!');
      tokens.push({ t: 'num', v: Number(match[0]) });
      i += match[0].length;
      continue;
    }
    if (ch === "'") {
      const match = /^'(?:[^']|'')+'!\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,4}(?::\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,4})?/.exec(source.slice(i));
      if (!match) throw new FormulaFail('#REF!');
      tokens.push({ t: 'id', v: source[i + match[0].length] === '#' ? `${match[0]}#` : match[0] });
      i += match[0].length + (source[i + match[0].length] === '#' ? 1 : 0);
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const match = /^(?:[A-Za-z_][\w.]*!)?\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,4}(?::\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,4})?|^[A-Za-z_][\w.]*/.exec(source.slice(i));
      if (!match) throw new FormulaFail('#VALUE!');
      const spill = source[i + match[0].length] === '#' && /[0-9]$/.test(match[0]);
      tokens.push({ t: 'id', v: spill ? `${match[0]}#` : match[0] });
      i += match[0].length + (spill ? 1 : 0);
      continue;
    }
    const two = source.slice(i, i + 2);
    if (['<=', '>=', '<>'].includes(two)) {
      tokens.push({ t: 'op', v: two });
      i += 2;
      continue;
    }
    if ('+-*/^&=<>(),:%'.includes(ch)) {
      tokens.push({ t: 'op', v: ch });
      i += 1;
      continue;
    }
    throw new FormulaFail('#VALUE!');
  }
  return tokens;
}

class Parser {
  private i = 0;
  constructor(private readonly tokens: Token[]) {}
  done(): boolean {
    return this.i >= this.tokens.length;
  }
  parse(): Node {
    return this.comparison();
  }
  private comparison(): Node {
    let left = this.concat();
    while (this.op(['=', '<>', '<', '>', '<=', '>='])) {
      const op = this.takeOp();
      left = { kind: 'binary', op, left, right: this.concat() };
    }
    return left;
  }
  private concat(): Node {
    let left = this.add();
    while (this.op(['&'])) {
      this.takeOp();
      left = { kind: 'binary', op: '&', left, right: this.add() };
    }
    return left;
  }
  private add(): Node {
    let left = this.mul();
    while (this.op(['+', '-'])) {
      const op = this.takeOp();
      left = { kind: 'binary', op, left, right: this.mul() };
    }
    return left;
  }
  private mul(): Node {
    let left = this.pow();
    while (this.op(['*', '/'])) {
      const op = this.takeOp();
      left = { kind: 'binary', op, left, right: this.pow() };
    }
    return left;
  }
  private pow(): Node {
    let left = this.unary();
    while (this.op(['^'])) {
      this.takeOp();
      left = { kind: 'binary', op: '^', left, right: this.unary() };
    }
    return left;
  }
  private unary(): Node {
    if (this.op(['+', '-'])) {
      const op = this.takeOp() as '+' | '-';
      return { kind: 'unary', op, expr: this.unary() };
    }
    let node = this.primary();
    while (this.op(['%'])) {
      this.takeOp();
      node = { kind: 'unary', op: '%', expr: node };
    }
    return node;
  }
  private primary(): Node {
    const token = this.tokens[this.i];
    if (!token) throw new FormulaFail('#VALUE!');
    if (token.t === 'num') {
      this.i += 1;
      return { kind: 'num', value: token.v };
    }
    if (token.t === 'str') {
      this.i += 1;
      return { kind: 'str', value: token.v };
    }
    if (token.t === 'err') {
      this.i += 1;
      return { kind: 'err', value: token.v };
    }
    if (token.t === 'op' && token.v === '(') {
      this.i += 1;
      const inner = this.comparison();
      this.expect(')');
      return inner;
    }
    if (token.t === 'id') {
      this.i += 1;
      const next = this.tokens[this.i];
      if (next?.t === 'op' && next.v === '(') {
        this.i += 1;
        const args: Node[] = [];
        if (!(this.tokens[this.i]?.t === 'op' && this.tokens[this.i]?.v === ')')) {
          args.push(this.comparison());
          while (this.tokens[this.i]?.t === 'op' && this.tokens[this.i]?.v === ',') {
            this.i += 1;
            args.push(this.comparison());
          }
        }
        this.expect(')');
        return { kind: 'call', name: token.v, args };
      }
      const upper = token.v.toUpperCase();
      if (upper === 'TRUE') return { kind: 'bool', value: true };
      if (upper === 'FALSE') return { kind: 'bool', value: false };
      if (token.v.includes(':')) return { kind: 'range', raw: token.v };
      return { kind: 'ref', raw: token.v };
    }
    throw new FormulaFail('#VALUE!');
  }
  private op(list: string[]): boolean {
    const token = this.tokens[this.i];
    return !!token && token.t === 'op' && list.includes(token.v);
  }
  private takeOp(): string {
    const token = this.tokens[this.i];
    this.i += 1;
    return token && token.t === 'op' ? token.v : '';
  }
  private expect(op: string): void {
    if (!(this.tokens[this.i]?.t === 'op' && this.tokens[this.i]?.v === op)) throw new FormulaFail('#VALUE!');
    this.i += 1;
  }
}

class FormulaFail extends Error {
  constructor(readonly code: FormulaError) {
    super(code);
  }
}

function asScalar(value: Value): Scalar | FormulaError {
  if (isMatrix(value)) return value[0]?.[0] ?? null;
  return value;
}

function scalarOf(value: Value): Scalar | FormulaError {
  return asScalar(value);
}

function matrixOf(value: Value): Matrix {
  if (isMatrix(value)) return value;
  return [[asScalar(value)]];
}

function coerceLiteral(value: string | number | boolean | null): Scalar {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (text === '') return value;
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  const date = Date.parse(text);
  if (!Number.isNaN(date) && /^\d{4}-\d{2}-\d{2}/.test(text)) return dateSerial(new Date(date));
  return value;
}

function toNumber(value: Scalar | FormulaError): number | null {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null || value === '') return 0;
  if (typeof value === 'string' && !isError(value) && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  return null;
}

function textOf(value: Scalar | FormulaError): string {
  if (value === null) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

function truthy(value: Scalar | FormulaError): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value.length > 0 && value.toUpperCase() !== 'FALSE';
  return false;
}

function compare(left: Scalar | FormulaError, right: Scalar | FormulaError, op: string): boolean {
  const ln = toNumber(left);
  const rn = toNumber(right);
  const a = ln !== null && rn !== null ? ln : textOf(left).toLowerCase();
  const b = ln !== null && rn !== null ? rn : textOf(right).toLowerCase();
  if (op === '=') return a === b;
  if (op === '<>') return a !== b;
  if (op === '<') return a < b;
  if (op === '>') return a > b;
  if (op === '<=') return a <= b;
  return a >= b;
}

function same(a: Scalar | FormulaError, b: Scalar | FormulaError): boolean {
  return compare(a, b, '=');
}

function numArg(value: Value | undefined): number | null {
  if (value === undefined) return null;
  return toNumber(scalarOf(value));
}

function applyBinary(left: Scalar | FormulaError, right: Scalar | FormulaError, op: string): Value {
  if (isError(left)) return left;
  if (isError(right)) return right;
  if (op === '&') return `${textOf(left)}${textOf(right)}`;
  if (['=', '<>', '<', '>', '<=', '>='].includes(op)) return compare(left, right, op);
  const a = toNumber(left);
  const b = toNumber(right);
  if (a === null || b === null) return '#VALUE!';
  if (op === '+') return a + b;
  if (op === '-') return a - b;
  if (op === '*') return a * b;
  if (op === '/') return b === 0 ? '#DIV/0!' : a / b;
  if (op === '^') {
    const result = a ** b;
    return Number.isFinite(result) ? result : '#NUM!';
  }
  return '#VALUE!';
}

function broadcastBinary(left: Value, right: Value, op: string): Value {
  const a = matrixOf(left);
  const b = matrixOf(right);
  const aRows = a.length;
  const aCols = a[0]?.length ?? 0;
  const bRows = b.length;
  const bCols = b[0]?.length ?? 0;
  const aScalar = aRows === 1 && aCols === 1;
  const bScalar = bRows === 1 && bCols === 1;
  if (!aScalar && !bScalar && (aRows !== bRows || aCols !== bCols)) return '#VALUE!';
  const rows = aScalar ? bRows : aRows;
  const cols = aScalar ? bCols : aCols;
  const out: Matrix = [];
  for (let r = 0; r < rows; r += 1) {
    const row: Scalar[] = [];
    for (let c = 0; c < cols; c += 1) {
      const lv = aScalar ? (a[0]?.[0] ?? null) : (a[r]?.[c] ?? null);
      const rv = bScalar ? (b[0]?.[0] ?? null) : (b[r]?.[c] ?? null);
      const result = applyBinary(lv, rv, op);
      if (isMatrix(result)) return '#VALUE!';
      row.push(result);
    }
    out.push(row);
  }
  return out;
}

function mapNum(value: Value | undefined, fn: (n: number) => number): Value {
  const n = numArg(value);
  if (n === null) return '#VALUE!';
  const result = fn(n);
  return Number.isFinite(result) ? result : '#NUM!';
}

function variance(numbers: number[], sample: boolean): Value {
  if (numbers.length < (sample ? 2 : 1)) return '#DIV/0!';
  const mean = numbers.reduce((a, b) => a + b, 0) / numbers.length;
  const sum = numbers.reduce((acc, n) => acc + (n - mean) ** 2, 0);
  return sum / (numbers.length - (sample ? 1 : 0));
}

function stdev(numbers: number[], sample: boolean): Value {
  const value = variance(numbers, sample);
  return typeof value === 'number' ? Math.sqrt(value) : value;
}

function roundTo(value: number | null, digits: number, mode: 'round' | 'up' | 'down'): Value {
  if (value === null) return '#VALUE!';
  const factor = 10 ** digits;
  if (mode === 'up') return Math.sign(value) * Math.ceil(Math.abs(value) * factor) / factor;
  if (mode === 'down') return Math.sign(value) * Math.floor(Math.abs(value) * factor) / factor;
  return Math.round(value * factor) / factor;
}

function dateSerial(date: Date, withTime = false): number {
  const utc = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), withTime ? date.getHours() : 0, withTime ? date.getMinutes() : 0, withTime ? date.getSeconds() : 0);
  return (utc - EXCEL_EPOCH) / 86_400_000;
}

function serialToDate(serial: number): Date {
  return new Date(EXCEL_EPOCH + serial * 86_400_000);
}

function formatText(value: Scalar | FormulaError, format: string): string {
  const n = toNumber(value);
  if (n !== null && /[0#]/.test(format)) {
    const decimals = (format.split('.')[1] ?? '').replace(/[^0#]/g, '').length;
    return n.toFixed(decimals);
  }
  if (n !== null && /y|m|d/i.test(format)) {
    const date = serialToDate(n);
    return format
      .replace(/yyyy/gi, String(date.getUTCFullYear()))
      .replace(/mm/gi, String(date.getUTCMonth() + 1).padStart(2, '0'))
      .replace(/dd/gi, String(date.getUTCDate()).padStart(2, '0'));
  }
  return textOf(value);
}

function matches(value: Scalar, criteria: Scalar | FormulaError): boolean {
  const raw = textOf(criteria);
  const op = /^(<=|>=|<>|<|>|=)(.*)$/.exec(raw);
  if (!op) return textOf(value).toLowerCase() === raw.toLowerCase() || same(value, criteria);
  const target = op[2] ?? '';
  const numeric = toNumber(value);
  const against = toNumber(target);
  if (numeric !== null && against !== null) return compare(numeric, against, op[1] ?? '=');
  return compare(textOf(value), target, op[1] ?? '=');
}

function lookup(args: Value[], vertical: boolean): Value {
  const needle = scalarOf(args[0] ?? null);
  const table = matrixOf(args[1] ?? null);
  const index = numArg(args[2]) ?? 1;
  const approx = args[3] === undefined ? true : truthy(scalarOf(args[3]));
  if (index < 1) return '#VALUE!';
  if (vertical) {
    let found = -1;
    for (let r = 0; r < table.length; r += 1) {
      const cell = table[r]?.[0] ?? null;
      if (!approx && same(cell, needle)) return table[r]?.[index - 1] ?? '#REF!';
      if (approx && compare(cell, needle, '<=')) found = r;
    }
    return found < 0 ? '#N/A' : (table[found]?.[index - 1] ?? '#REF!');
  }
  const header = table[0] ?? [];
  let found = -1;
  for (let c = 0; c < header.length; c += 1) {
    if (!approx && same(header[c]!, needle)) return table[index - 1]?.[c] ?? '#REF!';
    if (approx && compare(header[c]!, needle, '<=')) found = c;
  }
  return found < 0 ? '#N/A' : (table[index - 1]?.[found] ?? '#REF!');
}

function indexFn(args: Value[]): Value {
  const table = matrixOf(args[0] ?? null);
  const rows = table.length;
  const cols = table[0]?.length ?? 0;
  let row = numArg(args[1]);
  let col = numArg(args[2]);
  if (row === null && col === null) return '#VALUE!';
  if (args[2] === undefined) {
    if (rows === 1 && cols > 1) {
      col = row ?? 1;
      row = 1;
    } else {
      col = 1;
      row = row ?? 1;
    }
  } else {
    row = row ?? 1;
    col = col ?? 1;
  }
  if (row === 0 && col === 0) return table;
  if (row === 0) {
    if (col < 1 || col > cols) return '#REF!';
    return table.map((item) => [item[col - 1] ?? null]);
  }
  if (col === 0) {
    if (row < 1 || row > rows) return '#REF!';
    return [table[row - 1] ?? []];
  }
  if (row < 1 || col < 1) return '#VALUE!';
  if (row > rows || col > cols) return '#REF!';
  return table[row - 1]?.[col - 1] ?? null;
}

function matchFn(args: Value[]): Value {
  const needle = scalarOf(args[0] ?? null);
  const list = flatten(args[1] ?? null);
  const type = numArg(args[2]) ?? 1;
  if (type === 0) {
    const at = list.findIndex((item) => same(item, needle));
    return at < 0 ? '#N/A' : at + 1;
  }
  let found = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (type > 0 && compare(list[i]!, needle, '<=')) found = i;
    if (type < 0 && compare(list[i]!, needle, '>=')) found = i;
  }
  return found < 0 ? '#N/A' : found + 1;
}

function xlookup(args: Value[]): Value {
  const needle = scalarOf(args[0] ?? null);
  const lookupRange = flatten(args[1] ?? null);
  const result = matrixOf(args[2] ?? null);
  const missing = args[3] ?? '#N/A';
  const at = lookupRange.findIndex((item) => same(item, needle));
  if (at < 0) return missing;
  if (result.length === 1) return result[0]?.[at] ?? result[0]?.[0] ?? '#N/A';
  return result[at]?.[0] ?? '#N/A';
}

export function displayValue(value: Scalar | FormulaError, format?: string, decimals?: number, customFormat?: string): string {
  if (customFormat && typeof value === 'number' && !isError(value)) {
    if (customFormat.includes('%')) return `${(value * 100).toFixed(decimals ?? 2)}%`;
    if (customFormat.includes('0.00')) return value.toFixed(2);
    if (customFormat.includes('0.0')) return value.toFixed(1);
    if (customFormat.includes('0')) return String(Math.round(value));
  }
  if (value === null) return '';
  if (isError(value)) return value;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return value;
  if (format === 'percent') return `${(value * 100).toFixed(decimals ?? 2)}%`;
  if (format === 'currency' || format === 'accounting') {
    return value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: decimals ?? 2 });
  }
  if (format === 'number') return value.toLocaleString('en-US', { minimumFractionDigits: decimals ?? 2, maximumFractionDigits: decimals ?? 2 });
  if (format === 'thousands') return value.toLocaleString('en-US', { maximumFractionDigits: decimals ?? 0 });
  if (format === 'scientific') return value.toExponential(decimals ?? 2);
  if (format === 'date' || format === 'datetime' || format === 'time') {
    const date = serialToDate(value);
    const day = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
    const time = `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
    if (format === 'time') return time;
    if (format === 'datetime') return `${day} ${time}`;
    return day;
  }
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 1e10) / 1e10);
}
