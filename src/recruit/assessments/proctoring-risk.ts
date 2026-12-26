/**
 * Integrity risk for one attempt: a weighted, explainable summary of the signals the candidate's
 * browser reported. It is a reviewer aid only — it never changes a score or a status, because
 * every signal has innocent explanations (a flaky webcam, a second monitor that was off, a
 * notification that stole focus). Reviewers see each contributing signal with its count.
 */

export type IntegrityCounters = {
  tabSwitches?: number;
  pastes?: number;
  copies?: number;
  fullscreenExits?: number;
  focusLost?: number;
  noFace?: number;
  multipleFaces?: number;
  lookingAway?: number;
  cameraOff?: number;
  multiScreen?: number;
  codeBursts?: number;
  devtoolsOpen?: number;
  vmSuspected?: number;
  prohibitedObjects?: number;
  voiceDetected?: number;
  screenShareStopped?: number;
  faceMismatch?: number;
  concurrentSessions?: number;
  networkChanges?: number;
  deviceChanges?: number;
};

export type RiskSignal = { key: string; label: string; count: number; points: number; detail: string };
/** A finding computed after the fact (code similarity, behaviour analysis) rather than counted live. */
export type RiskFinding = RiskSignal;
export type IntegrityRisk = { level: 'low' | 'medium' | 'high'; score: number; signals: RiskSignal[]; disclaimer: string };

type Rule = { key: keyof IntegrityCounters; label: string; perEvent: number; cap: number; detail: (n: number) => string };

/**
 * Points per event and caps per signal. Caps stop one noisy signal (a webcam that keeps losing
 * the face in poor light) from dominating; strong signals (another person on camera, a second
 * screen) are weighted higher than ambiguous ones (focus lost).
 */
const RULES: Rule[] = [
  { key: 'multipleFaces', label: 'Another person on camera', perEvent: 18, cap: 45, detail: (n) => `${n} time${n === 1 ? '' : 's'} more than one face was detected` },
  { key: 'multiScreen', label: 'Additional screen connected', perEvent: 20, cap: 20, detail: () => 'The browser reported more than one display' },
  { key: 'noFace', label: 'Candidate not visible', perEvent: 6, cap: 30, detail: (n) => `No face in view ${n} time${n === 1 ? '' : 's'}` },
  { key: 'cameraOff', label: 'Camera turned off', perEvent: 15, cap: 30, detail: (n) => `The camera stopped ${n} time${n === 1 ? '' : 's'}` },
  { key: 'lookingAway', label: 'Looking away from the screen', perEvent: 3, cap: 15, detail: (n) => `Sustained look-away ${n} time${n === 1 ? '' : 's'}` },
  { key: 'tabSwitches', label: 'Left the assessment tab', perEvent: 4, cap: 32, detail: (n) => `${n} tab switch${n === 1 ? '' : 'es'}` },
  { key: 'pastes', label: 'Pasted content', perEvent: 5, cap: 25, detail: (n) => `${n} paste${n === 1 ? '' : 's'}` },
  { key: 'codeBursts', label: 'Large code insertions', perEvent: 8, cap: 24, detail: (n) => `${n} burst${n === 1 ? '' : 's'} of code typed faster than humanly plausible` },
  { key: 'fullscreenExits', label: 'Left full screen', perEvent: 3, cap: 12, detail: (n) => `${n} exit${n === 1 ? '' : 's'} from full screen` },
  { key: 'copies', label: 'Copied content', perEvent: 2, cap: 8, detail: (n) => `${n} cop${n === 1 ? 'y' : 'ies'}` },
  { key: 'focusLost', label: 'Window lost focus', perEvent: 1, cap: 6, detail: (n) => `${n} focus loss${n === 1 ? '' : 'es'}` },
  { key: 'prohibitedObjects', label: 'Phone, book or other device on camera', perEvent: 15, cap: 45, detail: (n) => `${n} sighting${n === 1 ? '' : 's'} of a phone, book or second device` },
  { key: 'faceMismatch', label: 'Face differs from the start', perEvent: 20, cap: 40, detail: (n) => `${n} time${n === 1 ? '' : 's'} the person on camera looked different from the one who started` },
  { key: 'concurrentSessions', label: 'Opened in another window or device', perEvent: 20, cap: 40, detail: (n) => `${n} other session${n === 1 ? '' : 's'} worked on the attempt at the same time` },
  { key: 'deviceChanges', label: 'Continued on a different device', perEvent: 15, cap: 30, detail: (n) => `${n} change${n === 1 ? '' : 's'} of browser or device` },
  { key: 'vmSuspected', label: 'Virtual machine or remote desktop', perEvent: 15, cap: 15, detail: () => 'The graphics stack looks like a virtual machine or remote session' },
  { key: 'screenShareStopped', label: 'Screen sharing stopped', perEvent: 10, cap: 30, detail: (n) => `Screen sharing ended ${n} time${n === 1 ? '' : 's'}` },
  { key: 'devtoolsOpen', label: 'Developer tools opened', perEvent: 10, cap: 20, detail: (n) => `${n} time${n === 1 ? '' : 's'}` },
  { key: 'voiceDetected', label: 'Speech detected', perEvent: 4, cap: 24, detail: (n) => `${n} sustained period${n === 1 ? '' : 's'} of speech` },
  { key: 'networkChanges', label: 'Network changed', perEvent: 6, cap: 18, detail: (n) => `${n} change${n === 1 ? '' : 's'} of network address` },
];

export const RISK_THRESHOLDS = { medium: 25, high: 55 } as const;
export const RISK_DISCLAIMER =
  'Signals come from the candidate’s browser and can have innocent causes. Review the timeline and snapshots before drawing conclusions; this summary never changes a score.';

export function integrityRisk(c: IntegrityCounters, findings: RiskFinding[] = []): IntegrityRisk {
  const signals: RiskSignal[] = [...findings.filter((f) => f.points > 0)];
  for (const rule of RULES) {
    const count = Math.max(0, Math.floor(c[rule.key] ?? 0));
    if (!count) continue;
    signals.push({ key: rule.key, label: rule.label, count, points: Math.min(rule.cap, count * rule.perEvent), detail: rule.detail(count) });
  }
  signals.sort((a, b) => b.points - a.points);
  const score = Math.min(100, signals.reduce((s, x) => s + x.points, 0));
  const level = score >= RISK_THRESHOLDS.high ? 'high' : score >= RISK_THRESHOLDS.medium ? 'medium' : 'low';
  return { level, score, signals, disclaimer: RISK_DISCLAIMER };
}
