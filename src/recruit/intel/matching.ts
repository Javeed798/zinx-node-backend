import { educationLabel, educationRank } from './resume-parser.js';
import { canonicalSkill, extractSkills, relatedSkills, skillKey } from './skills.js';

export type MatchJob = {
  requiredSkills: readonly string[];
  preferredSkills: readonly string[];
  experienceMin: number | null;
  experienceMax: number | null;
  educationLevel: string | null;
  locations: readonly string[];
  workArrangement: string;
  salaryMax: number | null;
  currency: string;
  description?: string | null;
};

export type MatchCandidate = {
  skills: readonly string[];
  totalExperienceYears: number | null;
  education: readonly { degree?: string | null }[];
  location: string | null;
  preferredLocations: readonly string[];
  expectedSalary: number | null;
  salaryCurrency: string | null;
  resumeText?: string | null;
};

type Status = 'matched' | 'partial' | 'missing' | 'below' | 'above' | 'unknown' | 'not_required';

export type MatchComponent = {
  key: string;
  label: string;
  weight: number;
  /** 0..1, or null when not evaluable (excluded from the total). */
  score: number | null;
  status: Status;
  detail: string;
};

export type MatchReport = {
  version: 1;
  score: number;
  band: 'strong' | 'good' | 'partial' | 'low';
  components: MatchComponent[];
  requiredSkills: { matched: string[]; related: { skill: string; via: string }[]; missing: string[]; total: number };
  preferredSkills: { matched: string[]; missing: string[]; total: number };
  experience: { required: string; candidate: number | null; status: Status };
  education: { required: string | null; candidate: string | null; status: Status };
  location: { status: Status; detail: string };
  salary: { status: Status; detail: string };
  strengths: string[];
  gaps: string[];
  summary: string;
  disclaimer: string;
  generatedAt: string;
};

const WEIGHTS = { required: 45, experience: 20, preferred: 10, education: 10, location: 10, salary: 5 } as const;

function skillSet(skills: readonly string[], text?: string | null): Set<string> {
  const keys = new Set(skills.map(skillKey));
  if (text) for (const skill of extractSkills(text)) keys.add(skillKey(skill));
  return keys;
}

function normalizeLocation(value: string): string {
  return value.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
}

function locationsOverlap(a: readonly string[], b: readonly string[]): string | null {
  for (const left of a) {
    const l = normalizeLocation(left);
    if (!l) continue;
    for (const right of b) {
      const r = normalizeLocation(right);
      if (!r) continue;
      const lTokens = l.split(' ');
      if (l === r || l.includes(r) || r.includes(l) || lTokens.some((token) => token.length > 3 && r.split(' ').includes(token))) {
        return right;
      }
    }
  }
  return null;
}

/**
 * Transparent candidate ↔ job relevance. Every point is attributable to a named
 * requirement so recruiters can audit the score. Advisory only — never used to
 * auto-reject.
 */
export function computeMatch(job: MatchJob, candidate: MatchCandidate): MatchReport {
  const owned = skillSet(candidate.skills, candidate.resumeText);
  const components: MatchComponent[] = [];
  const strengths: string[] = [];
  const gaps: string[] = [];

  // Required skills (related skills earn half credit).
  const required = [...new Set(job.requiredSkills.map(canonicalSkill))];
  const matched: string[] = [];
  const related: { skill: string; via: string }[] = [];
  const missing: string[] = [];
  for (const skill of required) {
    if (owned.has(skillKey(skill))) {
      matched.push(skill);
      continue;
    }
    const via = relatedSkills(skill).find((alt) => owned.has(skillKey(alt)));
    if (via) related.push({ skill, via });
    else missing.push(skill);
  }
  if (required.length > 0) {
    const score = (matched.length + related.length * 0.5) / required.length;
    components.push({
      key: 'required_skills',
      label: 'Required skills',
      weight: WEIGHTS.required,
      score,
      status: missing.length === 0 && related.length === 0 ? 'matched' : matched.length > 0 ? 'partial' : 'missing',
      detail: `${matched.length}/${required.length} matched${related.length ? `, ${related.length} via related skills` : ''}`,
    });
    if (matched.length) strengths.push(`Has ${matched.length} of ${required.length} required skills`);
    for (const skill of missing) gaps.push(`Missing required skill: ${skill}`);
  } else {
    components.push({ key: 'required_skills', label: 'Required skills', weight: WEIGHTS.required, score: null, status: 'not_required', detail: 'No required skills defined' });
  }

  // Preferred skills.
  const preferred = [...new Set(job.preferredSkills.map(canonicalSkill))];
  const preferredMatched = preferred.filter((skill) => owned.has(skillKey(skill)));
  const preferredMissing = preferred.filter((skill) => !owned.has(skillKey(skill)));
  components.push({
    key: 'preferred_skills',
    label: 'Preferred skills',
    weight: WEIGHTS.preferred,
    score: preferred.length ? preferredMatched.length / preferred.length : null,
    status: preferred.length === 0 ? 'not_required' : preferredMissing.length === 0 ? 'matched' : preferredMatched.length ? 'partial' : 'missing',
    detail: preferred.length ? `${preferredMatched.length}/${preferred.length} matched` : 'No preferred skills defined',
  });
  if (preferredMatched.length) strengths.push(`Bonus skills: ${preferredMatched.slice(0, 5).join(', ')}`);

  // Experience.
  const years = candidate.totalExperienceYears;
  const min = job.experienceMin;
  const max = job.experienceMax;
  const requiredLabel = min === null && max === null ? 'Any' : max === null ? `${min}+ years` : `${min ?? 0}–${max} years`;
  let expStatus: Status = 'unknown';
  let expScore: number | null = null;
  if (min === null && max === null) {
    expStatus = 'not_required';
  } else if (years !== null) {
    if (min !== null && years < min) {
      expStatus = 'below';
      expScore = Math.max(0, years / min);
      gaps.push(`Experience ${years} years is below the ${min}+ years required`);
    } else if (max !== null && years > max + 3) {
      expStatus = 'above';
      expScore = 0.75;
    } else {
      expStatus = 'matched';
      expScore = 1;
      strengths.push(`${years} years of experience fits the ${requiredLabel} range`);
    }
  }
  components.push({
    key: 'experience',
    label: 'Relevant experience',
    weight: WEIGHTS.experience,
    score: expStatus === 'not_required' ? null : expScore,
    status: expStatus,
    detail: years === null ? `Required ${requiredLabel}; candidate experience unknown` : `Candidate ${years} years; required ${requiredLabel}`,
  });

  // Education.
  const best = candidate.education.reduce<string | null>(
    (acc, item) => (educationRank(item.degree ?? null) > educationRank(acc) ? (item.degree ?? null) : acc),
    null,
  );
  const neededRank = educationRank(job.educationLevel);
  let eduStatus: Status = 'not_required';
  let eduScore: number | null = null;
  if (neededRank > 0) {
    const have = educationRank(best);
    if (have === 0) {
      eduStatus = 'unknown';
    } else if (have >= neededRank) {
      eduStatus = 'matched';
      eduScore = 1;
    } else {
      eduStatus = 'below';
      eduScore = have / neededRank;
      gaps.push(`Education below required ${educationLabel(job.educationLevel) ?? job.educationLevel}`);
    }
  }
  components.push({
    key: 'education',
    label: 'Education requirements',
    weight: WEIGHTS.education,
    score: eduScore,
    status: eduStatus,
    detail: neededRank === 0 ? 'No minimum education' : `Required ${educationLabel(job.educationLevel) ?? job.educationLevel}; candidate ${educationLabel(best) ?? 'not stated'}`,
  });

  // Location / arrangement.
  let locStatus: Status = 'not_required';
  let locScore: number | null = null;
  let locDetail = 'Remote role — location flexible';
  if (job.workArrangement !== 'remote' && job.locations.length > 0) {
    const pool = [candidate.location ?? '', ...candidate.preferredLocations].filter(Boolean);
    if (pool.length === 0) {
      locStatus = 'unknown';
      locDetail = `Role based in ${job.locations.join(', ')}; candidate location unknown`;
    } else {
      const hit = locationsOverlap(pool, job.locations);
      locStatus = hit ? 'matched' : 'missing';
      locScore = hit ? 1 : job.workArrangement === 'hybrid' ? 0.4 : 0.2;
      locDetail = hit ? `Location matches ${hit}` : `Candidate in ${pool[0]}; role in ${job.locations.join(', ')}`;
      if (!hit) gaps.push('Location preference does not match the role');
    }
  }
  components.push({ key: 'location', label: 'Location preference', weight: WEIGHTS.location, score: locScore, status: locStatus, detail: locDetail });

  // Salary expectation.
  let salStatus: Status = 'unknown';
  let salScore: number | null = null;
  let salDetail = 'No salary expectation provided';
  if (job.salaryMax === null) {
    salStatus = 'not_required';
    salDetail = 'No salary band defined';
  } else if (candidate.expectedSalary !== null && (!candidate.salaryCurrency || candidate.salaryCurrency === job.currency)) {
    if (candidate.expectedSalary <= job.salaryMax) {
      salStatus = 'matched';
      salScore = 1;
      salDetail = 'Expectation within band';
    } else {
      salStatus = 'above';
      salScore = Math.max(0, 1 - (candidate.expectedSalary - job.salaryMax) / job.salaryMax);
      salDetail = `Expectation ${Math.round(((candidate.expectedSalary - job.salaryMax) / job.salaryMax) * 100)}% above band`;
      gaps.push('Salary expectation above the budgeted band');
    }
  }
  components.push({ key: 'salary', label: 'Salary expectation', weight: WEIGHTS.salary, score: salScore, status: salStatus, detail: salDetail });

  const evaluable = components.filter((c) => c.score !== null);
  const totalWeight = evaluable.reduce((sum, c) => sum + c.weight, 0);
  const score = totalWeight === 0 ? 0 : Math.round((evaluable.reduce((sum, c) => sum + (c.score ?? 0) * c.weight, 0) / totalWeight) * 1000) / 10;
  const band = score >= 80 ? 'strong' : score >= 60 ? 'good' : score >= 40 ? 'partial' : 'low';

  return {
    version: 1,
    score,
    band,
    components,
    requiredSkills: { matched, related, missing, total: required.length },
    preferredSkills: { matched: preferredMatched, missing: preferredMissing, total: preferred.length },
    experience: { required: requiredLabel, candidate: years, status: expStatus },
    education: { required: job.educationLevel, candidate: educationLabel(best), status: eduStatus },
    location: { status: locStatus, detail: locDetail },
    salary: { status: salStatus, detail: salDetail },
    strengths,
    gaps,
    summary:
      required.length > 0
        ? `Required skills matched: ${matched.length}/${required.length}. Experience: ${years ?? 'unknown'} years (needs ${requiredLabel}).`
        : `Experience: ${years ?? 'unknown'} years.`,
    disclaimer:
      'This match report is advisory. It is generated from the resume and profile and may be incomplete. Hiring decisions must be made by people.',
    generatedAt: new Date().toISOString(),
  };
}

/** Similarity between two candidate records for duplicate detection (0..1 with reasons). */
export function duplicateSignals(
  a: { email: string; phone: string | null; firstName: string; lastName: string; linkedin?: string | null },
  b: { email: string; phone: string | null; firstName: string; lastName: string; linkedin?: string | null },
): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const localPart = (email: string) => email.toLowerCase().split('@')[0] ?? '';
  if (a.email.toLowerCase() === b.email.toLowerCase()) {
    score += 0.6;
    reasons.push('Same email');
  } else if (localPart(a.email).length >= 4 && localPart(a.email) === localPart(b.email)) {
    score += 0.3;
    reasons.push('Same email username');
  }
  const digits = (value: string | null) => (value ?? '').replace(/\D/g, '').slice(-10);
  if (digits(a.phone).length >= 8 && digits(a.phone) === digits(b.phone)) {
    score += 0.4;
    reasons.push('Same phone number');
  }
  const name = (first: string, last: string) => `${first} ${last}`.toLowerCase().replace(/[^a-z ]/g, '').trim();
  if (name(a.firstName, a.lastName) && name(a.firstName, a.lastName) === name(b.firstName, b.lastName)) {
    score += 0.3;
    reasons.push('Same full name');
  }
  if (a.linkedin && b.linkedin && a.linkedin.replace(/\/$/, '').toLowerCase() === b.linkedin.replace(/\/$/, '').toLowerCase()) {
    score += 0.5;
    reasons.push('Same LinkedIn profile');
  }
  return { score: Math.min(1, score), reasons };
}
