import { describe, expect, it } from 'vitest';

import { effectiveGrantLevel, SYSTEM_ROLE_CATALOG } from '../../src/catalog/system-roles.js';
import { AccessLevel } from '../../src/rbac/access-level.js';
import { RECRUIT_SLUGS } from '../../src/recruit/common.js';

const level = (role: string, slug: string) => {
  const definition = SYSTEM_ROLE_CATALOG.find((r) => r.slug === role);
  if (!definition) throw new Error(`missing role ${role}`);
  return effectiveGrantLevel(slug, definition) ?? 0;
};

describe('recruiting system roles', () => {
  const recruiting = ['recruiter', 'hiring-manager', 'interviewer', 'technical-evaluator'];

  it('every panel role can open its candidates (feedback and candidate routes gate on people.candidates)', () => {
    for (const role of recruiting) {
      if (level(role, RECRUIT_SLUGS.interviews) >= AccessLevel.READ) {
        expect(level(role, RECRUIT_SLUGS.candidates), role).toBeGreaterThanOrEqual(AccessLevel.READ);
      }
    }
  });

  it('panel-only roles cannot manage candidates, offers or settings', () => {
    for (const role of ['interviewer', 'technical-evaluator']) {
      expect(level(role, RECRUIT_SLUGS.candidates), role).toBeLessThan(AccessLevel.WRITE);
      expect(level(role, RECRUIT_SLUGS.offers), role).toBe(0);
      expect(level(role, RECRUIT_SLUGS.settings), role).toBe(0);
    }
  });

  it('recruiters manage the pipeline and hiring managers contribute to it', () => {
    expect(level('recruiter', RECRUIT_SLUGS.candidates)).toBe(AccessLevel.UPDATE);
    expect(level('hiring-manager', RECRUIT_SLUGS.candidates)).toBe(AccessLevel.WRITE);
  });
});
