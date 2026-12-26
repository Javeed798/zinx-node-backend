import { describe, expect, it } from 'vitest';

import { escapeHtml, renderTemplate, textToHtml } from '../../src/recruit/common.js';
import { computeMatch, type MatchCandidate, type MatchJob } from '../../src/recruit/intel/matching.js';
import { outputsMatch } from '../../src/recruit/runner/protocol.js';

const job: MatchJob = {
  requiredSkills: ['TypeScript', 'React', 'PostgreSQL'],
  preferredSkills: ['Docker', 'GraphQL'],
  experienceMin: 3,
  experienceMax: 8,
  educationLevel: null,
  locations: ['Bengaluru'],
  workArrangement: 'hybrid',
  salaryMax: 3_000_000,
  currency: 'INR',
};

const candidate = (patch: Partial<MatchCandidate> = {}): MatchCandidate => ({
  skills: ['TypeScript', 'React', 'PostgreSQL', 'Docker'],
  totalExperienceYears: 5,
  education: [],
  location: 'Bengaluru, India',
  preferredLocations: [],
  expectedSalary: 2_500_000,
  salaryCurrency: 'INR',
  ...patch,
});

describe('explainable matching', () => {
  it('scores within 0..100 and always carries the advisory disclaimer', () => {
    const report = computeMatch(job, candidate());
    expect(report.score).toBeGreaterThanOrEqual(0);
    expect(report.score).toBeLessThanOrEqual(100);
    expect(report.disclaimer).toMatch(/advisory/i);
  });

  it('ranks a stronger candidate above a weaker one', () => {
    const strong = computeMatch(job, candidate());
    const weak = computeMatch(job, candidate({ skills: ['TypeScript'], totalExperienceYears: 1, location: 'Berlin' }));
    expect(strong.score).toBeGreaterThan(weak.score);
  });

  it('names every missing required skill so the score is auditable', () => {
    const report = computeMatch(job, candidate({ skills: ['TypeScript'] }));
    expect(report.requiredSkills.total).toBe(3);
    expect(report.requiredSkills.missing.map((s) => s.toLowerCase())).toEqual(expect.arrayContaining(['postgresql']));
    expect(report.gaps.length).toBeGreaterThan(0);
  });

  it('attributes every point to a named, weighted component', () => {
    const report = computeMatch(job, candidate());
    expect(report.components.length).toBeGreaterThan(0);
    for (const c of report.components) {
      expect(c.label).toBeTruthy();
      expect(c.weight).toBeGreaterThan(0);
      if (c.score !== null) expect(c.score).toBeGreaterThanOrEqual(0);
    }
  });

  it('is deterministic for the same input', () => {
    const a = computeMatch(job, candidate());
    const b = computeMatch(job, candidate());
    expect({ ...a, generatedAt: '' }).toEqual({ ...b, generatedAt: '' });
  });
});

describe('template rendering', () => {
  it('interpolates nested variables and blanks unknown ones', () => {
    expect(renderTemplate('Hi {{ candidate.firstName }}, re {{job.title}}{{missing.var}}', { candidate: { firstName: 'Ada' }, job: { title: 'SRE' } })).toBe('Hi Ada, re SRE');
  });

  it('does not evaluate or traverse through primitives', () => {
    expect(renderTemplate('{{a.b.c}}', { a: 'str' })).toBe('');
    expect(renderTemplate('{{constructor}}|{{__proto__}}|{{toString}}|{{a.constructor.name}}', { a: {} })).toBe('|||');
  });

  it('escapes HTML when converting text bodies', () => {
    expect(escapeHtml(`<script>"x"&'y'</script>`)).toBe('&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;');
    expect(textToHtml('a\nb\n\nc')).toBe('<p>a<br/>b</p><p>c</p>');
  });
});

describe('code output comparison', () => {
  it('supports exact, token and trimmed-line modes', () => {
    expect(outputsMatch('1 2', '1 2', 'exact')).toBe(true);
    expect(outputsMatch('1 2\n', '1 2', 'exact')).toBe(false);
    expect(outputsMatch(' 1   2 \n', '1 2', 'tokens')).toBe(true);
    expect(outputsMatch('a  \r\nb\n\n', 'a\nb', 'trim' as never)).toBe(true);
  });
});
