/**
 * Code similarity by winnowing (Schleimer, Wilkerson & Aiken, 2003 — the MOSS algorithm).
 * Code is tokenised and normalised so renaming variables, reformatting, changing literals or
 * editing comments does not hide a copy; k-grams of tokens are hashed and a window minimum is
 * kept as the fingerprint set. Two submissions are compared by how much of the smaller one's
 * fingerprints appear in the other. Starter code is subtracted first, since everyone receives it.
 */

export const K_GRAM = 5;
export const WINDOW = 4;
/** Below this many tokens a program is too small for similarity to mean anything. */
export const MIN_TOKENS = 40;

const HASH_COMMENT = new Set(['python', 'ruby', 'bash', 'shell', 'r', 'perl']);
const DASH_COMMENT = new Set(['sql', 'haskell', 'lua']);

const KEYWORDS = new Set(
  `if else elif for while do return break continue function def class struct enum int long short float double char bool boolean void string str var let const
   new delete try catch except finally raise throw throws import from include using namespace public private protected static final abstract switch case default
   in not and or is none null nil true false lambda yield async await print println printf cout cin endl std vector map set list dict tuple range len self this super
   extends implements interface package fn mut impl match pub use mod go func defer chan select where join on group by order having limit offset as distinct count
   sum avg min max inner left right outer full cross union all insert into update values delete create table with over partition row_number rank dense_rank
   lag lead case when then end exists between like asc desc unsigned auto sizeof typedef template typename operator virtual override goto pass global nonlocal assert
   foreach of typeof instanceof undefined export require module console log push pop append sort sorted reverse split join keys items get put add remove size length`
    .split(/\s+/)
    .filter(Boolean),
);

const STRING_MARK = '__zinx_str__';
const TOKEN = /[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|==|!=|<=|>=|&&|\|\||<<|>>|\+\+|--|->|=>|::|\*\*|[^\sA-Za-z0-9_]/g;

/** Strips comments and replaces string literals with a placeholder, keeping code structure. */
export function stripComments(code: string, language: string): string {
  const lang = language.toLowerCase();
  const strings = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;
  let out = code.replace(strings, ` ${STRING_MARK} `);
  out = out.replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (HASH_COMMENT.has(lang)) out = out.replace(/#[^\n]*/g, ' ');
  else if (DASH_COMMENT.has(lang)) out = out.replace(/--[^\n]*/g, ' ');
  else out = out.replace(/\/\/[^\n]*/g, ' ');
  if (lang === 'sql') out = out.replace(/\/\/[^\n]*/g, ' ');
  return out;
}

/** Normalised token stream: identifiers → I, numbers → N, strings → S; keywords and operators kept. */
export function tokenize(code: string, language: string): string[] {
  const src = stripComments(code, language);
  const out: string[] = [];
  for (const m of src.matchAll(TOKEN)) {
    const t = m[0];
    if (t === STRING_MARK) out.push('S');
    else if (/^\d/.test(t)) out.push('N');
    else if (/^[A-Za-z_]/.test(t)) {
      const lower = t.toLowerCase();
      out.push(KEYWORDS.has(lower) ? lower : 'I');
    } else if (t === ';' || t === ',') continue;
    else out.push(t);
  }
  return out;
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h | 0;
}

export type Fingerprint = { hashes: number[]; tokens: number };

/** Winnowed fingerprint set (sorted, unique, signed 32-bit so it fits a Postgres integer[]). */
export function fingerprint(code: string, language: string): Fingerprint {
  const tokens = tokenize(code, language);
  if (tokens.length < K_GRAM) return { hashes: [], tokens: tokens.length };
  const grams: number[] = [];
  for (let i = 0; i + K_GRAM <= tokens.length; i += 1) grams.push(fnv1a(tokens.slice(i, i + K_GRAM).join(' ')));
  const picked = new Set<number>();
  if (grams.length <= WINDOW) grams.forEach((g) => picked.add(g));
  for (let i = 0; i + WINDOW <= grams.length; i += 1) {
    let min = grams[i]!;
    for (let j = i + 1; j < i + WINDOW; j += 1) if (grams[j]! <= min) min = grams[j]!;
    picked.add(min);
  }
  return { hashes: [...picked].sort((a, b) => a - b), tokens: tokens.length };
}

export type Similarity = { score: number; shared: number; jaccard: number };

/**
 * Share of the smaller submission's fingerprints found in the other, after removing starter-code
 * fingerprints from both. Null when either side is too small to judge.
 */
export function similarity(a: Fingerprint, b: Fingerprint, starter?: Fingerprint | null): Similarity | null {
  if (a.tokens < MIN_TOKENS || b.tokens < MIN_TOKENS) return null;
  const base = new Set(starter?.hashes ?? []);
  const A = new Set(a.hashes.filter((h) => !base.has(h)));
  const B = new Set(b.hashes.filter((h) => !base.has(h)));
  const smaller = Math.min(A.size, B.size);
  if (smaller < 8) return null;
  let shared = 0;
  for (const h of A) if (B.has(h)) shared += 1;
  const union = A.size + B.size - shared;
  return { score: Math.round((shared / smaller) * 100) / 100, shared, jaccard: union ? Math.round((shared / union) * 100) / 100 : 0 };
}

/** Reviewer bands. Correct solutions to the same small problem converge, so only high overlap is flagged. */
export const SIMILARITY_BANDS = { review: 0.6, high: 0.8 } as const;
