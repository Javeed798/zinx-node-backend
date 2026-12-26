import { describe, expect, it } from 'vitest';

import { SESSION_STALE_MS, sessionReplaced } from '../../src/recruit/assessments/attempts.service.js';
import { BEHAVIOUR_RULES, behaviourReport, mergeActivity } from '../../src/recruit/assessments/behaviour.js';
import { fingerprint, MIN_TOKENS, SIMILARITY_BANDS, similarity, tokenize } from '../../src/recruit/assessments/code-similarity.js';
import { deviceFamily, ipPrefix } from '../../src/recruit/assessments/live-proctoring.service.js';
import { integrityRisk } from '../../src/recruit/assessments/proctoring-risk.js';
import { heartbeatBody, proctorActionBody } from '../../src/recruit/schemas.js';

const Q1 = '11111111-1111-4111-8111-111111111111';
const Q2 = '22222222-2222-4222-8222-222222222222';
const delta = (d: Partial<Record<string, number>>) => ({ ms: 0, visits: 0, keys: 0, deletes: 0, insertedChars: 0, pastedChars: 0, ikiN: 0, ikiSum: 0, ikiSumSq: 0, ...d });

const SOLUTION = `
function twoSum(nums, target) {
  // remember where each value was seen
  const seen = new Map();
  for (let i = 0; i < nums.length; i++) {
    const need = target - nums[i];
    if (seen.has(need)) return [seen.get(need), i];
    seen.set(nums[i], i);
  }
  return [];
}
const lines = require('fs').readFileSync(0, 'utf8').trim().split('\\n');
const nums = lines[0].split(' ').map(Number);
const target = Number(lines[1]);
console.log(twoSum(nums, target).join(' '));
`;

/** Same program with every identifier renamed, comments changed and reformatted. */
const DISGUISED = `
function findPair(arr, goal) { /* lookup table */ const idx = new Map()
  for (let k = 0; k < arr.length; k++) { const want = goal - arr[k]
    if (idx.has(want)) return [idx.get(want), k]
    idx.set(arr[k], k) }
  return [] }
const rows = require('fs').readFileSync(0, 'utf8').trim().split("\\n")
const values = rows[0].split(" ").map(Number)
const sum = Number(rows[1])
console.log(findPair(values, sum).join(" "))
`;

/** A genuinely different approach (sort + two pointers). */
const DIFFERENT = `
const input = require('fs').readFileSync(0, 'utf8').trim().split('\\n');
const a = input[0].split(' ').map(Number).map((v, i) => ({ v, i }));
const t = Number(input[1]);
a.sort((x, y) => x.v - y.v);
let lo = 0, hi = a.length - 1, out = [];
while (lo < hi) {
  const s = a[lo].v + a[hi].v;
  if (s === t) { out = [a[lo].i, a[hi].i].sort((p, q) => p - q); break; }
  if (s < t) lo += 1; else hi -= 1;
}
console.log(out.join(' '));
`;

describe('code similarity (winnowing)', () => {
  it('normalises identifiers, literals and comments', () => {
    expect(tokenize('let total = 42; // note', 'javascript')).toEqual(['let', 'I', '=', 'N']);
    expect(tokenize('x = "hello"  # py comment', 'python')).toEqual(['I', '=', 'S']);
    expect(tokenize('SELECT name FROM users -- c', 'sql')).toEqual(['select', 'I', 'from', 'I']);
  });

  it('sees through renaming and reformatting', () => {
    const s = similarity(fingerprint(SOLUTION, 'javascript'), fingerprint(DISGUISED, 'javascript'));
    expect(s).not.toBeNull();
    expect(s!.score).toBeGreaterThanOrEqual(SIMILARITY_BANDS.high);
  });

  it('keeps a different approach below the review band', () => {
    const s = similarity(fingerprint(SOLUTION, 'javascript'), fingerprint(DIFFERENT, 'javascript'));
    expect(s!.score).toBeLessThan(SIMILARITY_BANDS.review);
  });

  it('subtracts the starter code everyone was given', () => {
    const starter = `const lines = require('fs').readFileSync(0, 'utf8').trim().split('\\n');\nconst nums = lines[0].split(' ').map(Number);\nconst target = Number(lines[1]);\nconsole.log(solve(nums, target).join(' '));`;
    const a = fingerprint(`${starter}\nfunction solve(n, t) { for (let i = 0; i < n.length; i++) for (let j = i + 1; j < n.length; j++) if (n[i] + n[j] === t) return [i, j]; return []; }`, 'javascript');
    const b = fingerprint(`${starter}\nfunction solve(n, t) { const m = {}; for (let i = 0; i < n.length; i++) { if (m[t - n[i]] !== undefined) return [m[t - n[i]], i]; m[n[i]] = i; } return []; }`, 'javascript');
    const raw = similarity(a, b)!.score;
    const net = similarity(a, b, fingerprint(starter, 'javascript'))?.score ?? 0;
    expect(net).toBeLessThan(raw);
  });

  it('declines to judge tiny programs', () => {
    const tiny = fingerprint('print(sum(map(int, input().split())))', 'python');
    expect(tiny.tokens).toBeLessThan(MIN_TOKENS);
    expect(similarity(tiny, tiny)).toBeNull();
  });
});

describe('activity merge', () => {
  const allowed = new Set([Q1, Q2]);

  it('clamps claimed time to the wall-clock gap since the last heartbeat', () => {
    const t0 = Date.parse('2026-12-21T10:00:00Z');
    const first = mergeActivity({}, { [Q1]: delta({ ms: 15_000, visits: 1, keys: 40 }) }, { now: t0, questionId: Q1, allowed, visible: true });
    expect(first.questions![Q1]).toMatchObject({ ms: 15_000, keys: 40, visits: 1 });
    const next = mergeActivity(first, { [Q1]: delta({ ms: 60_000 }), [Q2]: delta({ ms: 60_000 }) }, { now: t0 + 15_000, questionId: Q2, allowed, visible: true });
    const credited = next.questions![Q1]!.ms - 15_000 + next.questions![Q2]!.ms;
    expect(credited).toBeLessThanOrEqual(20_000);
    expect(next.lastQuestionId).toBe(Q2);
    expect(next.heartbeats).toBe(2);
  });

  it('ignores questions outside the attempt', () => {
    const other = '33333333-3333-4333-8333-333333333333';
    const out = mergeActivity({}, { [other]: delta({ ms: 1000 }) }, { now: Date.now(), questionId: other, allowed, visible: true });
    expect(out.questions![other]).toBeUndefined();
    expect(out.lastQuestionId).toBeNull();
  });
});

describe('behaviour report', () => {
  const cohort = new Map([[Q1, { medianMs: 300_000, n: 20 }]]);

  it('flags a hard question solved far faster than the cohort', () => {
    const r = behaviourReport([{ questionId: Q1, type: 'coding', difficulty: 'hard', correct: true, authoredChars: 0 }], { heartbeats: 5, questions: { [Q1]: delta({ ms: 20_000, visits: 1 }) } }, cohort);
    expect(r.questions[0]!.flags).toContain('fast_correct');
    expect(r.findings.map((f) => f.key)).toEqual(['fast_correct']);
  });

  it('does not flag easy questions or wrong answers', () => {
    const r = behaviourReport(
      [
        { questionId: Q1, type: 'mcq', difficulty: 'easy', correct: true, authoredChars: 0 },
        { questionId: Q2, type: 'mcq', difficulty: 'hard', correct: false, authoredChars: 0 },
      ],
      { heartbeats: 5, questions: { [Q1]: delta({ ms: 500, visits: 1 }), [Q2]: delta({ ms: 500, visits: 1 }) } },
      new Map(),
    );
    expect(r.findings).toEqual([]);
  });

  it('flags code that was neither typed nor pasted', () => {
    const r = behaviourReport([{ questionId: Q1, type: 'coding', difficulty: 'medium', correct: null, authoredChars: 900 }], { heartbeats: 9, questions: { [Q1]: delta({ ms: 600_000, visits: 2, insertedChars: 80 }) } }, new Map());
    expect(r.questions[0]!.flags).toEqual(['untyped_answer']);
  });

  it('flags machine-even typing rhythm but not human rhythm', () => {
    const n = BEHAVIOUR_RULES.rhythmMinKeys + 50;
    const even = delta({ ms: 300_000, visits: 1, insertedChars: 900, ikiN: n, ikiSum: n * 80, ikiSumSq: n * (80 * 80 + 4) });
    const human = delta({ ms: 300_000, visits: 1, insertedChars: 900, ikiN: n, ikiSum: n * 180, ikiSumSq: n * (180 * 180 + 120 * 120) });
    const q = [{ questionId: Q1, type: 'coding', difficulty: 'medium', correct: null, authoredChars: 900 }];
    expect(behaviourReport(q, { heartbeats: 9, questions: { [Q1]: even } }, new Map()).questions[0]!.flags).toContain('even_rhythm');
    expect(behaviourReport(q, { heartbeats: 9, questions: { [Q1]: human } }, new Map()).questions[0]!.flags).not.toContain('even_rhythm');
  });

  it('reports nothing when the attempt was never tracked', () => {
    const r = behaviourReport([{ questionId: Q1, type: 'coding', difficulty: 'hard', correct: true, authoredChars: 900 }], {}, cohort);
    expect(r.tracked).toBe(false);
    expect(r.findings).toEqual([]);
  });
});

describe('sessions', () => {
  const settings = { proctoring: { singleSession: true } };
  const now = Date.parse('2026-12-21T10:00:00Z');
  const held = { activeSession: { key: 'a'.repeat(20), seenAt: new Date(now - 10_000).toISOString() } };

  it('blocks a second live session in single-session mode only', () => {
    expect(sessionReplaced({ settings, proctoring: held }, 'b'.repeat(20), now)).toBe(true);
    expect(sessionReplaced({ settings, proctoring: held }, 'a'.repeat(20), now)).toBe(false);
    expect(sessionReplaced({ settings: { proctoring: { singleSession: false } }, proctoring: held }, 'b'.repeat(20), now)).toBe(false);
    expect(sessionReplaced({ settings, proctoring: held }, undefined, now)).toBe(false);
  });

  it('lets a session take over once the holder went quiet', () => {
    expect(sessionReplaced({ settings, proctoring: held }, 'b'.repeat(20), now + SESSION_STALE_MS)).toBe(false);
  });

  it('keeps only a coarse network prefix and a device family', () => {
    expect(ipPrefix('203.0.113.77')).toBe('203.0.113.0/24');
    expect(ipPrefix('::ffff:198.51.100.9')).toBe('198.51.100.0/24');
    expect(ipPrefix('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48');
    expect(ipPrefix(null)).toBeNull();
    expect(deviceFamily('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Chrome/131.0 Safari/537.36')).toBe('Chrome on macOS');
    expect(deviceFamily('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
  });
});

describe('heartbeat and staff action contracts', () => {
  it('accepts a well-formed heartbeat and rejects bad session keys', () => {
    const ok = heartbeatBody.parse({ sessionKey: 'abcdefghijklmnop1234', questionId: Q1, activity: { [Q1]: { ms: 15000, keys: 30 } } });
    expect(ok.activity[Q1]).toMatchObject({ ms: 15000, keys: 30, pastedChars: 0 });
    expect(() => heartbeatBody.parse({ sessionKey: 'short' })).toThrow();
    expect(() => heartbeatBody.parse({ sessionKey: 'abcdefghijklmnop1234', activity: { [Q1]: { ms: 10_000_000 } } })).toThrow();
  });

  it('validates each staff action shape', () => {
    expect(proctorActionBody.parse({ kind: 'extend', minutes: 10 })).toEqual({ kind: 'extend', minutes: 10 });
    expect(() => proctorActionBody.parse({ kind: 'warn', message: '' })).toThrow();
    expect(() => proctorActionBody.parse({ kind: 'identity', verdict: 'maybe' })).toThrow();
    expect(() => proctorActionBody.parse({ kind: 'delete' })).toThrow();
  });
});

describe('risk with after-the-fact findings', () => {
  it('adds findings to live counters and sorts by contribution', () => {
    const risk = integrityRisk({ tabSwitches: 1 }, [{ key: 'similar_code_high', label: 'Code nearly identical', count: 1, points: 25, detail: '1 answer' }]);
    expect(risk.signals.map((s) => s.key)).toEqual(['similar_code_high', 'tabSwitches']);
    expect(risk.score).toBe(29);
    expect(risk.level).toBe('medium');
  });
});
