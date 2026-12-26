import { extractSkills, extractSoftSkills } from './skills.js';

export type ParsedExperience = {
  title: string | null;
  company: string | null;
  startDate: string | null;
  endDate: string | null;
  current: boolean;
  months: number | null;
  description: string | null;
};

export type ParsedEducation = {
  degree: string | null;
  field: string | null;
  institution: string | null;
  startYear: number | null;
  endYear: number | null;
  grade: string | null;
};

export type ParsedResume = {
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  headline: string | null;
  summary: string | null;
  links: { linkedin?: string; github?: string; portfolio?: string; website?: string };
  skills: string[];
  softSkills: string[];
  experience: ParsedExperience[];
  education: ParsedEducation[];
  certifications: { name: string; issuer: string | null; year: number | null }[];
  totalExperienceYears: number | null;
  highestEducation: string | null;
  languages: string[];
  confidence: Record<string, number>;
  warnings: string[];
};

export const RESUME_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'text/plain',
]);

/** Extracts plain text from PDF / DOCX / TXT buffers. */
export async function extractText(buffer: Buffer, mimeType: string): Promise<string> {
  if (mimeType === 'application/pdf') {
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const { text } = await pdfText(pdf, { mergePages: true });
    return Array.isArray(text) ? text.join('\n') : text;
  }
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const mammoth = await import('mammoth');
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }
  if (mimeType === 'application/msword') {
    // Legacy .doc is binary; salvage printable runs.
    return buffer.toString('latin1').replace(/[^\x20-\x7e\n\r\t]+/g, ' ');
  }
  return buffer.toString('utf8');
}

const SECTION_HEADINGS: Record<string, RegExp> = {
  summary: /^(professional\s+)?(summary|profile|objective|about( me)?|career objective)\s*:?$/i,
  experience: /^(work\s+|professional\s+)?(experience|employment( history)?|work history|career history)\s*:?$/i,
  education: /^(education|academic( background| qualifications)?|qualifications)\s*:?$/i,
  skills: /^(technical\s+)?(skills|technologies|tech stack|core competencies|expertise)\s*:?$/i,
  projects: /^(projects|personal projects|key projects)\s*:?$/i,
  certifications: /^(certifications?|licenses?( & certifications)?|courses)\s*:?$/i,
  languages: /^languages\s*:?$/i,
};

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const DATE_TOKEN = String.raw`(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}|\d{1,2}[\/\-.]\d{4}|\d{4})`;
const RANGE = new RegExp(`(${DATE_TOKEN})\\s*(?:-|–|—|to|until)\\s*(present|current|now|today|${DATE_TOKEN})`, 'i');

function parseDateToken(token: string): { year: number; month: number } | null {
  const value = token.trim().toLowerCase();
  if (/^(present|current|now|today)$/.test(value)) {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1 };
  }
  const named = value.match(/^([a-z]+)\.?\s+(\d{4})$/);
  if (named) {
    const word = named[1] ?? '';
    return { year: Number(named[2]), month: MONTHS[word.slice(0, 4)] ?? MONTHS[word.slice(0, 3)] ?? 1 };
  }
  const numeric = value.match(/^(\d{1,2})[/\-.](\d{4})$/);
  if (numeric) return { year: Number(numeric[2]), month: Math.min(12, Math.max(1, Number(numeric[1]))) };
  const year = value.match(/^(\d{4})$/);
  if (year) return { year: Number(year[1]), month: 1 };
  return null;
}

function isoMonth(value: { year: number; month: number } | null): string | null {
  return value ? `${value.year}-${String(value.month).padStart(2, '0')}` : null;
}

function splitSections(lines: string[]): Record<string, string[]> {
  const sections: Record<string, string[]> = { header: [] };
  let current = 'header';
  for (const line of lines) {
    const trimmed = line.trim();
    const heading = Object.entries(SECTION_HEADINGS).find(([, pattern]) => pattern.test(trimmed.replace(/[•·|]+/g, '').trim()));
    if (heading && trimmed.length < 48) {
      current = heading[0];
      sections[current] ??= [];
      continue;
    }
    (sections[current] ??= []).push(trimmed);
  }
  return sections;
}

const DEGREE = /\b(ph\.?\s?d|doctorate|m\.?\s?tech|m\.?\s?sc|m\.?\s?s\b|m\.?\s?e\b|mba|m\.?\s?a\b|master'?s?|b\.?\s?tech|b\.?\s?e\b|b\.?\s?sc|b\.?\s?s\b|b\.?\s?a\b|bca|mca|bachelor'?s?|associate'?s?|diploma|high school|hsc|ssc)\b/i;

const DEGREE_RANK: [RegExp, string, number][] = [
  [/ph\.?\s?d|doctorate/i, 'Doctorate', 5],
  [/m\.?\s?tech|m\.?\s?sc|m\.?\s?s\b|m\.?\s?e\b|mba|m\.?\s?a\b|master|mca/i, "Master's", 4],
  [/b\.?\s?tech|b\.?\s?e\b|b\.?\s?sc|b\.?\s?s\b|b\.?\s?a\b|bca|bachelor/i, "Bachelor's", 3],
  [/associate|diploma/i, 'Diploma', 2],
  [/high school|hsc|ssc/i, 'High school', 1],
];

export function educationRank(label: string | null | undefined): number {
  if (!label) return 0;
  for (const [pattern, , rank] of DEGREE_RANK) if (pattern.test(label)) return rank;
  return 0;
}

export function educationLabel(label: string | null | undefined): string | null {
  if (!label) return null;
  for (const [pattern, name] of DEGREE_RANK) if (pattern.test(label)) return name;
  return null;
}

function parseExperience(lines: string[]): ParsedExperience[] {
  const items: ParsedExperience[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const range = line.match(RANGE);
    if (!range) continue;
    const start = parseDateToken(range[1] ?? '');
    const end = parseDateToken(range[2] ?? '');
    const current = /present|current|now|today/i.test(range[2] ?? '');
    const label = line.replace(range[0], '').replace(/[|,·•\-–—()]+\s*$/g, '').trim();
    const previous = (lines[index - 1] ?? '').trim();
    const contextLine = label.length > 2 ? label : previous;
    const [titlePart, companyPart] = splitTitleCompany(contextLine, label.length > 2 ? previous : (lines[index - 2] ?? ''));
    const description: string[] = [];
    for (let next = index + 1; next < lines.length && description.length < 6; next += 1) {
      const nextLine = lines[next] ?? '';
      if (RANGE.test(nextLine)) break;
      if (nextLine.length > 0) description.push(nextLine.replace(/^[•\-*·]\s*/, ''));
    }
    const months = start && end ? Math.max(0, (end.year - start.year) * 12 + (end.month - start.month) + 1) : null;
    items.push({
      title: titlePart,
      company: companyPart,
      startDate: isoMonth(start),
      endDate: current ? null : isoMonth(end),
      current,
      months,
      description: description.join('\n') || null,
    });
  }
  return items.slice(0, 20);
}

function splitTitleCompany(line: string, fallback: string): [string | null, string | null] {
  const cleaned = line.replace(/\s{2,}/g, ' ').trim();
  const at = cleaned.match(/^(.+?)\s+(?:at|@)\s+(.+)$/i);
  if (at) return [(at[1] ?? '').trim() || null, (at[2] ?? '').trim() || null];
  const parts = cleaned.split(/\s*[|,–—-]\s*/).filter(Boolean);
  if (parts.length >= 2) return [parts[0] ?? null, parts[1] ?? null];
  if (cleaned.length > 0 && fallback.trim().length > 0 && fallback.trim().length < 80) return [cleaned, fallback.trim()];
  return [cleaned || null, null];
}

/** Total months with overlapping ranges merged, so concurrent roles are not double-counted. */
function totalMonths(items: ParsedExperience[]): number {
  const ranges = items
    .filter((item) => item.startDate)
    .map((item) => {
      const [sy, sm] = (item.startDate as string).split('-').map(Number);
      const endIso = item.endDate ?? isoMonth({ year: new Date().getFullYear(), month: new Date().getMonth() + 1 });
      const [ey, em] = (endIso as string).split('-').map(Number);
      return [(sy ?? 0) * 12 + (sm ?? 1), (ey ?? 0) * 12 + (em ?? 1)] as [number, number];
    })
    .filter(([s, e]) => e >= s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let current: [number, number] | null = null;
  for (const range of ranges) {
    if (current === null || range[0] > current[1]) {
      if (current) total += current[1] - current[0] + 1;
      current = [...range];
    } else {
      current[1] = Math.max(current[1], range[1]);
    }
  }
  if (current) total += current[1] - current[0] + 1;
  return total;
}

function parseEducation(lines: string[]): ParsedEducation[] {
  const items: ParsedEducation[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const degree = line.match(DEGREE);
    if (!degree) continue;
    const years = [...line.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => Number(m[0]));
    const nextYears = years.length === 0 ? [...(lines[index + 1] ?? '').matchAll(/\b(19|20)\d{2}\b/g)].map((m) => Number(m[0])) : [];
    const allYears = years.length ? years : nextYears;
    const fieldMatch = line.match(/\b(?:in|of)\s+([A-Za-z &]+?)(?:,|\||\(|-|–|$|\d)/);
    const institutionLine =
      line.match(/(university|college|institute|school|academy|iit|nit|polytechnic)/i) !== null
        ? line
        : [lines[index + 1], lines[index - 1]].find((l) => l && /(university|college|institute|school|academy)/i.test(l)) ?? null;
    const institution = institutionLine
      ? (institutionLine.split(/\s*[|,–—]\s*/).find((part) => /(university|college|institute|school|academy|iit|nit)/i.test(part)) ?? institutionLine).trim()
      : null;
    const grade = line.match(/\b(?:cgpa|gpa|grade|percentage)\s*[:\-]?\s*([\d.]+\s*(?:\/\s*[\d.]+|%)?)/i)?.[1] ?? null;
    items.push({
      degree: degree[0].replace(/\s+/g, ' ').trim(),
      field: fieldMatch?.[1]?.trim() ?? null,
      institution,
      startYear: allYears.length > 1 ? Math.min(...allYears) : null,
      endYear: allYears.length ? Math.max(...allYears) : null,
      grade,
    });
  }
  return items.slice(0, 8);
}

/** Heuristic, explainable parser. Every field is editable by the candidate afterwards. */
export function parseResumeText(raw: string): ParsedResume {
  const text = raw.replace(/\r/g, '').replace(/\u00a0/g, ' ');
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0);
  const sections = splitSections(lines);
  const warnings: string[] = [];
  const confidence: Record<string, number> = {};

  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase() ?? null;
  const phone =
    text
      .match(/(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{3,5}/g)
      ?.map((value) => value.trim())
      .find((value) => value.replace(/\D/g, '').length >= 10 && value.replace(/\D/g, '').length <= 15) ?? null;
  const url = (pattern: RegExp) => text.match(pattern)?.[0] ?? undefined;
  const links = {
    linkedin: url(/(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/[A-Za-z0-9_\-/%]+/i),
    github: url(/(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9_\-]+/i),
    portfolio: url(/(?:https?:\/\/)?(?:www\.)?(?:behance\.net|dribbble\.com|[a-z0-9-]+\.(?:dev|io|me|design))\/?[A-Za-z0-9_\-/]*/i),
  };

  const headerLines = sections.header ?? [];
  const nameLine = headerLines.find(
    (line) =>
      /^[A-Za-z][A-Za-z.'\- ]{2,50}$/.test(line) &&
      line.split(' ').length >= 2 &&
      line.split(' ').length <= 5 &&
      !/@|resume|curriculum|vitae|\d/i.test(line),
  );
  const name = nameLine ?? null;
  const nameParts = name ? name.split(' ') : [];
  confidence.name = name ? 0.8 : 0;
  confidence.email = email ? 0.99 : 0;
  confidence.phone = phone ? 0.85 : 0;

  const headline =
    headerLines.find((line) => line !== name && !/@|\d{5,}|linkedin|github|http/i.test(line) && line.length < 90 && line.length > 3) ?? null;
  const location =
    headerLines
      .map((line) => line.split(/\s*[|·•]\s*/))
      .flat()
      .find((part) => /^[A-Z][A-Za-z .'-]+,\s*[A-Z][A-Za-z .'-]+$/.test(part.trim()))
      ?.trim() ?? null;

  const experience = parseExperience(sections.experience?.length ? sections.experience : lines);
  const education = parseEducation(sections.education?.length ? sections.education : lines);
  const months = totalMonths(experience);
  let totalExperienceYears: number | null = months > 0 ? Math.round((months / 12) * 10) / 10 : null;
  const stated = text.match(/(\d{1,2}(?:\.\d)?)\+?\s*(?:years|yrs)\s+(?:of\s+)?(?:professional\s+|industry\s+|work\s+)?experience/i);
  if (stated) {
    const value = Number(stated[1]);
    if (totalExperienceYears === null || Math.abs(value - totalExperienceYears) > 3) {
      if (totalExperienceYears !== null) warnings.push(`Stated ${value} years differs from computed ${totalExperienceYears} years`);
      totalExperienceYears = totalExperienceYears ?? value;
    }
  }
  confidence.experience = experience.length ? 0.7 : 0.2;
  confidence.education = education.length ? 0.7 : 0.2;

  const skillSource = [sections.skills?.join('\n') ?? '', text].join('\n');
  const skills = extractSkills(skillSource);
  confidence.skills = skills.length > 3 ? 0.85 : skills.length ? 0.6 : 0.1;

  const certifications = (sections.certifications ?? [])
    .filter((line) => line.length > 3 && line.length < 140)
    .slice(0, 12)
    .map((line) => {
      const year = line.match(/\b(19|20)\d{2}\b/)?.[0];
      const [certName, issuer] = line.replace(/^[•\-*·]\s*/, '').split(/\s*[|–—-]\s*|\s+by\s+/i);
      return { name: (certName ?? line).trim(), issuer: issuer?.trim() ?? null, year: year ? Number(year) : null };
    });

  const summary = (sections.summary ?? []).join(' ').slice(0, 1200) || null;
  const highest = education.reduce<string | null>(
    (best, item) => (educationRank(item.degree) > educationRank(best) ? item.degree : best),
    null,
  );

  if (!email) warnings.push('No email address found');
  if (experience.length === 0) warnings.push('Could not detect dated employment history');

  return {
    name,
    firstName: nameParts[0] ?? null,
    lastName: nameParts.slice(1).join(' ') || null,
    email,
    phone,
    location,
    headline,
    summary,
    links,
    skills,
    softSkills: extractSoftSkills(text),
    experience,
    education,
    certifications,
    totalExperienceYears,
    highestEducation: educationLabel(highest),
    languages: (sections.languages ?? []).join(', ').split(/\s*[,|•]\s*/).filter((l) => l.length > 1 && l.length < 30).slice(0, 8),
    confidence,
    warnings,
  };
}

export async function parseResume(buffer: Buffer, mimeType: string): Promise<{ text: string; parsed: ParsedResume }> {
  const text = (await extractText(buffer, mimeType)).slice(0, 200_000);
  return { text, parsed: parseResumeText(text) };
}
