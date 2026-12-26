import { describe, expect, it } from 'vitest';

import { blindAlias, redactCandidate } from '../../src/recruit/programs/blind-review.js';
import { funnelTable } from '../../src/recruit/programs/diversity.service.js';
import { LinkSigner } from '../../src/recruit/programs/link-signer.js';
import { MailTracking } from '../../src/recruit/programs/mail-tracking.js';
import { mergePrograms, PROGRAM_DEFAULTS } from '../../src/recruit/programs/program-settings.js';
import { selfIdBody, sourceCostBody, surveyBody } from '../../src/recruit/programs/programs.schemas.js';
import { npsScore } from '../../src/recruit/programs/surveys.service.js';
import { criteriaSql } from '../../src/recruit/programs/talent.service.js';
import { sourceKey } from '../../src/recruit/programs/tracking.service.js';

const SECRET = 'test-secret-of-sufficient-length';
const COMM = '6f1c2a9e-1d2b-4c3d-9e8f-001122334455';

describe('NPS', () => {
  it('is promoters minus detractors, as a whole percentage', () => {
    expect(npsScore([])).toBeNull();
    expect(npsScore([10, 9, 8, 7, 6, 0])).toBe(0);
    expect(npsScore([10, 10, 10, 0])).toBe(50);
    expect(npsScore([3, 4])).toBe(-100);
  });
});

describe('diversity funnel', () => {
  // Steps: applied, screened, interviewed, offered, hired.
  const rows = (value: string, counts: number[]) => counts.map((n, step) => ({ value, step, n }));

  it('suppresses small groups and small cells (k-anonymity)', () => {
    const table = funnelTable([...rows('woman', [20, 15, 9, 3, 4]), ...rows('non_binary', [3, 2, 1, 1, 1])], 5);
    const woman = table.find((c) => c.value === 'woman')!;
    expect(woman.counts).toEqual([20, 15, 9, null, null]);
    const small = table.find((c) => c.value === 'non_binary')!;
    expect(small.counts.every((n) => n === null)).toBe(true);
    expect(small.selectionRate).toBeNull();
  });

  it('flags groups below four fifths of the best selection rate, ignoring "decline"', () => {
    const table = funnelTable([...rows('woman', [20, 15, 10, 6, 5]), ...rows('man', [20, 18, 14, 11, 10]), ...rows('decline', [10, 9, 9, 9, 9])], 5);
    const woman = table.find((c) => c.value === 'woman')!;
    const man = table.find((c) => c.value === 'man')!;
    expect(man).toMatchObject({ impactRatio: 1, flagged: false });
    expect(woman).toMatchObject({ selectionRate: 0.25, impactRatio: 0.5, flagged: true });
    expect(table.find((c) => c.value === 'decline')).toMatchObject({ impactRatio: null, flagged: false });
  });
});

describe('smart pool criteria', () => {
  it('matches nobody when empty', () => {
    expect(criteriaSql({}, 1)).toEqual({ where: 'false', params: [] });
  });

  it('binds every value, numbering from the first free parameter', () => {
    const { where, params } = criteriaSql({ skills: ['go'], locations: ['Pune'], minYears: 3 }, 4);
    expect(where).toBe('c.skills && $4::text[] AND c.location ILIKE ANY($5::text[]) AND c.total_experience_years >= $6');
    expect(params).toEqual([['go'], ['%Pune%'], 3]);
  });

  it('finds silver medalists through stage history', () => {
    expect(criteriaSql({ silverMedalists: true }, 1).where).toContain("s.category IN ('interview','final','selected','offer')");
  });
});

describe('link signer', () => {
  const signer = new LinkSigner(SECRET);

  it('refuses short secrets', () => {
    expect(() => new LinkSigner('short')).toThrow();
  });

  it('round-trips, and binds the token to its purpose', () => {
    const token = signer.sign('unsubscribe', COMM);
    expect(signer.verify('unsubscribe', token)).toBe(COMM);
    expect(signer.verify('mail-open', token)).toBeNull();
    expect(signer.verify('unsubscribe', `${COMM.replace('6f', '7f')}.${token.split('.')[1]}`)).toBeNull();
    expect(signer.verify('unsubscribe', COMM)).toBeNull();
    expect(new LinkSigner(`${SECRET}-other`).verify('unsubscribe', token)).toBeNull();
  });
});

describe('email engagement tracking', () => {
  const tracking = new MailTracking(new LinkSigner(SECRET), 'https://api.example.com/');

  it('tracks bare links, keeps punctuation outside and adds the pixel inside the wrapper', () => {
    const html = tracking.instrument('<div><p>See https://jobs.example.com/a?x=1&amp;y=2.</p></div>', COMM);
    const href = /<a href="([^"]+)">https:\/\/jobs\.example\.com\/a\?x=1&amp;y=2<\/a>\./.exec(html)?.[1];
    expect(href).toBeDefined();
    const url = new URL(href!.replace(/&amp;/g, '&'));
    expect(url.pathname).toBe(`/api/v1/careers/t/c/${COMM}`);
    expect(url.searchParams.get('u')).toBe('https://jobs.example.com/a?x=1&y=2');
    expect(tracking.verifyClick(COMM, url.searchParams.get('u')!, url.searchParams.get('s')!)).toBe(true);
    expect(html).toMatch(/<img src="https:\/\/api\.example\.com\/api\/v1\/careers\/t\/o\/[^"]+\.gif"[^>]*\/><\/div>$/);
  });

  it('leaves unsubscribe links and existing anchors alone', () => {
    const html = tracking.instrument('<div><a href="https://x.example.com/keep">https://x.example.com/keep</a> https://app.example.com/careers/unsubscribe/abc.def</div>', COMM);
    expect(html).toContain('<a href="https://x.example.com/keep">https://x.example.com/keep</a>');
    expect(html).toContain('<a href="https://app.example.com/careers/unsubscribe/abc.def">');
    expect(html.match(/\/t\/c\//g)).toBeNull();
  });

  it('is not an open redirect', () => {
    const mac = new URL(tracking.clickUrl(COMM, 'https://jobs.example.com/')).searchParams.get('s')!;
    expect(tracking.verifyClick(COMM, 'https://evil.example.com/', mac)).toBe(false);
    expect(tracking.verifyClick(COMM, 'javascript:alert(1)', new URL(tracking.clickUrl(COMM, 'javascript:alert(1)')).searchParams.get('s')!)).toBe(false);
    const token = tracking.openUrl(COMM).split('/').pop()!;
    expect(tracking.verifyOpen(token)).toBe(COMM);
  });
});

describe('source attribution', () => {
  it('normalises hosts and campaign sources', () => {
    expect(sourceKey(null)).toBeNull();
    expect(sourceKey('https://www.linkedin.com/jobs/view/1')).toBe('linkedin');
    expect(sourceKey('uk.indeed.com')).toBe('indeed');
    expect(sourceKey('https://x.com/acme')).toBe('twitter');
    expect(sourceKey('Spring Newsletter')).toBe('spring_newsletter');
  });
});

describe('blind review', () => {
  it('replaces identity with a stable alias', () => {
    const row: Record<string, unknown> = { candidateId: COMM, firstName: 'Asha', lastName: 'Rao', email: 'a@x.io', links: { github: 'g' }, education: [{ school: 'IIT' }], skills: ['go'] };
    redactCandidate(row, COMM, true);
    expect(row).toMatchObject({ firstName: blindAlias(COMM), lastName: '', email: null, links: {}, education: [], skills: ['go'], blinded: true });
    expect(blindAlias(COMM)).toBe('Candidate 6F1C2A');
  });
});

describe('program settings', () => {
  it('layers stored values and a patch over defaults, section by section', () => {
    const merged = mergePrograms({ blind: { enabled: true } }, { blind: { revealAt: 'offer' }, surveys: { minResponses: 5 } });
    expect(merged.blind).toEqual({ ...PROGRAM_DEFAULTS.blind, enabled: true, revealAt: 'offer' });
    expect(merged.surveys.minResponses).toBe(5);
    expect(mergePrograms(null)).toEqual(PROGRAM_DEFAULTS);
  });
});

describe('program schemas', () => {
  it('validates self-identification against the published options', () => {
    expect(selfIdBody.safeParse({ gender: 'woman', ageBand: 'decline' }).success).toBe(true);
    expect(selfIdBody.safeParse({ gender: 'robot' }).success).toBe(false);
  });

  it('requires lowercase source keys and a month', () => {
    expect(sourceCostBody.safeParse({ source: 'linkedin', month: '2027-03', amount: 1200, currency: 'usd' }).data?.currency).toBe('USD');
    expect(sourceCostBody.safeParse({ source: 'LinkedIn Ads', month: '2027-03', amount: 1, currency: 'USD' }).success).toBe(false);
  });

  it('rejects malformed survey questions', () => {
    const base = { name: 'After interview', trigger: 'interview_completed', questions: [{ id: 'nps', type: 'nps', label: 'How likely…' }] };
    expect(surveyBody.safeParse(base).success).toBe(true);
    expect(surveyBody.safeParse({ ...base, questions: [{ id: 'Bad Id', type: 'nps', label: 'How likely…' }] }).success).toBe(false);
  });
});
