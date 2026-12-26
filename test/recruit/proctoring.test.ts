import { describe, expect, it } from 'vitest';

import { INTEGRITY_COUNTER, proctoringOf } from '../../src/recruit/assessments/attempts.service.js';
import { integrityRisk, RISK_DISCLAIMER, RISK_THRESHOLDS } from '../../src/recruit/assessments/proctoring-risk.js';
import { assessmentBody, integrityEventType, proctoringConsentBody, proctoringSnapshotMeta, SERVER_SIGNALS } from '../../src/recruit/schemas.js';

describe('integrityRisk', () => {
  it('is low with no signals and always carries the reviewer disclaimer', () => {
    const risk = integrityRisk({});
    expect(risk).toMatchObject({ level: 'low', score: 0, signals: [] });
    expect(risk.disclaimer).toBe(RISK_DISCLAIMER);
  });

  it('ignores negative, fractional and missing counters', () => {
    expect(integrityRisk({ tabSwitches: -3, pastes: 0.4 }).signals).toEqual([]);
  });

  it('caps each signal so one noisy detector cannot dominate', () => {
    const risk = integrityRisk({ noFace: 500 });
    expect(risk.signals).toHaveLength(1);
    expect(risk.signals[0]).toMatchObject({ key: 'noFace', count: 500, points: 30 });
    expect(risk.level).toBe('medium');
  });

  it('weights another person on camera above ambiguous signals', () => {
    const person = integrityRisk({ multipleFaces: 1 });
    const focus = integrityRisk({ focusLost: 1 });
    expect(person.score).toBeGreaterThan(focus.score * 10);
  });

  it('rises to high when strong signals combine, sorted by contribution', () => {
    const risk = integrityRisk({ multipleFaces: 2, multiScreen: 1, tabSwitches: 3 });
    expect(risk.score).toBeGreaterThanOrEqual(RISK_THRESHOLDS.high);
    expect(risk.level).toBe('high');
    expect(risk.signals.map((s) => s.key)).toEqual(['multipleFaces', 'multiScreen', 'tabSwitches']);
    expect(risk.signals[0]!.detail).toBe('2 times more than one face was detected');
  });

  it('never exceeds 100', () => {
    const all = Object.fromEntries(Object.values(INTEGRITY_COUNTER).map((k) => [k, 1000]));
    expect(integrityRisk(all).score).toBe(100);
  });
});

describe('integrity events', () => {
  it('maps every accepted event type to a counter the risk model reads', () => {
    for (const type of integrityEventType.options) {
      const counter = INTEGRITY_COUNTER[type];
      expect(counter).toBeTruthy();
      expect(integrityRisk({ [counter]: 1 }).signals.map((s) => s.key)).toEqual([counter]);
    }
  });

  it('also counts the signals only the server raises', () => {
    for (const type of SERVER_SIGNALS) {
      const counter = INTEGRITY_COUNTER[type];
      expect(integrityRisk({ [counter]: 1 }).signals.map((s) => s.key)).toEqual([counter]);
      expect(integrityEventType.safeParse(type).success).toBe(false);
    }
  });
});

describe('proctoring settings', () => {
  it('defaults to camera off with no extra restrictions', () => {
    expect(proctoringOf({ settings: {} })).toEqual({
      camera: 'off',
      snapshotIntervalSeconds: 60,
      requireFullscreen: false,
      blockCopy: false,
      detectMultipleScreens: true,
      retentionDays: 90,
      microphone: 'off',
      screenCapture: 'off',
      identityCheck: false,
      objectDetection: true,
      singleSession: true,
    });
  });

  it('is part of the assessment body and validated', () => {
    const base = { name: 'Proctored', items: [] };
    const ok = assessmentBody.parse({ ...base, settings: { proctoring: { camera: 'required', snapshotIntervalSeconds: 30, requireFullscreen: true } } });
    expect(proctoringOf(ok)).toMatchObject({ camera: 'required', snapshotIntervalSeconds: 30, requireFullscreen: true, blockCopy: false });
    expect(() => assessmentBody.parse({ ...base, settings: { proctoring: { snapshotIntervalSeconds: 5 } } })).toThrow();
    expect(() => assessmentBody.parse({ ...base, settings: { proctoring: { retentionDays: 1000 } } })).toThrow();
    expect(() => assessmentBody.parse({ ...base, settings: { proctoring: { camera: 'always' } } })).toThrow();
  });

  it('validates consent and snapshot metadata', () => {
    expect(proctoringConsentBody.parse({ camera: 'granted', screens: 1 })).toMatchObject({ camera: 'granted', screens: 1 });
    expect(() => proctoringConsentBody.parse({ camera: 'maybe' })).toThrow();
    expect(proctoringSnapshotMeta.parse({})).toEqual({ reason: 'interval', kind: 'camera' });
    expect(proctoringSnapshotMeta.parse({ reason: 'multiple_faces', faces: '2' })).toEqual({ reason: 'multiple_faces', faces: 2, kind: 'camera' });
    expect(proctoringSnapshotMeta.parse({ reason: 'identity', kind: 'id_document' })).toMatchObject({ kind: 'id_document' });
    expect(() => proctoringSnapshotMeta.parse({ reason: 'selfie' })).toThrow();
  });
});
