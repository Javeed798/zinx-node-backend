import type { z } from 'zod';

import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import { computeMatch } from '../intel/matching.js';
import type { careersSearchQuery } from '../schemas.js';

type SearchQuery = z.infer<typeof careersSearchQuery>;

/** A job is visible on the marketplace only when published, public, open and its company page is enabled. */
const OPEN_JOB = `j.deleted_at IS NULL AND j.status = 'published' AND (j.closes_at IS NULL OR j.closes_at > now()) AND cp.careers_enabled = true`;

export const CARD_SELECT = `
  SELECT j.id, j.slug, j.title, j.summary, j.employment_type AS "employmentType", j.work_arrangement AS "workArrangement",
         j.experience_level AS "experienceLevel", j.experience_min::float AS "experienceMin", j.experience_max::float AS "experienceMax",
         j.locations, j.country, j.category, j.industry, j.tags, j.required_skills AS "skills", j.is_featured AS "isFeatured",
         CASE WHEN j.salary_visible THEN j.salary_min::float END AS "salaryMin",
         CASE WHEN j.salary_visible THEN j.salary_max::float END AS "salaryMax",
         j.currency, j.salary_period AS "salaryPeriod", j.published_at AS "publishedAt", j.closes_at AS "closesAt", j.vacancies,
         d.name AS "department",
         json_build_object('slug', cp.slug, 'name', cp.name, 'logoUrl', cp.logo_url, 'industry', cp.industry,
                           'headquarters', cp.headquarters, 'brandColor', cp.brand_color) AS company
    FROM ats_jobs j
    JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id
    LEFT JOIN cfg_options d ON d.id = j.department_id`;

const EXPERIENCE_LEVELS = ['intern', 'entry', 'mid', 'senior', 'lead', 'executive'];

export class CareersService {
  constructor(private readonly sql: UnitOfWork) {}

  private filters(query: Partial<SearchQuery>, params: unknown[]): string[] {
    const where = [OPEN_JOB, `j.visibility = 'public'`];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (query.q) {
      add(
        `(j.title ILIKE ? OR j.summary ILIKE ? OR j.description ILIKE ? OR cp.name ILIKE ? OR array_to_string(j.required_skills || j.preferred_skills || j.tags, ' ') ILIKE ?)`,
        `%${query.q}%`,
      );
    }
    if (query.location) add(`(array_to_string(j.locations, ' ') ILIKE ? OR j.country ILIKE ? OR (j.work_arrangement = 'remote' AND ? ILIKE '%remote%'))`, `%${query.location}%`);
    const list = (value: string | undefined) => (value ? value.split(',').map((v) => v.trim()).filter(Boolean) : []);
    if (query.locations) add(`j.locations && ?::text[]`, list(query.locations));
    if (query.company) {
      const companies = list(query.company);
      if (companies.length > 1) add(`(cp.slug = ANY(?::text[]) OR cp.name = ANY(?::text[]))`, companies);
      else add(`(cp.slug = lower(?) OR cp.name ILIKE ?)`, query.company);
    }
    if (query.category) add(`j.category = ANY(?::text[])`, list(query.category));
    if (query.industry) add(`COALESCE(j.industry, cp.industry) = ANY(?::text[])`, list(query.industry));
    if (query.education) add(`j.education_level = ?`, query.education);
    if (query.experienceLevel) add(`j.experience_level = ANY(?::text[])`, list(query.experienceLevel));
    if (query.employmentType) add(`j.employment_type = ANY(?::text[])`, list(query.employmentType));
    if (query.workArrangement) add(`j.work_arrangement = ANY(?::text[])`, list(query.workArrangement));
    if (query.salaryMin !== undefined) add(`j.salary_visible AND COALESCE(j.salary_max, j.salary_min) >= ?`, query.salaryMin);
    if (query.salaryMax !== undefined) add(`j.salary_visible AND COALESCE(j.salary_min, j.salary_max) <= ?`, query.salaryMax);
    if (query.postedWithinDays) add(`j.published_at >= now() - make_interval(days => ?)`, query.postedWithinDays);
    if (query.skills) add(`(j.required_skills && ?::text[] OR j.preferred_skills && ?::text[])`, list(query.skills));
    if (query.featured === 'true') where.push('j.is_featured = true');
    return where;
  }

  async search(query: SearchQuery, accountId: string | null) {
    return this.sql.read(async (tx) => {
      const params: unknown[] = [];
      const where = this.filters(query, params).join(' AND ');
      let order = 'j.is_featured DESC, j.published_at DESC';
      if (query.sort === 'recent') order = 'j.published_at DESC';
      else if (query.sort === 'salary') order = 'COALESCE(j.salary_max, j.salary_min) DESC NULLS LAST, j.published_at DESC';
      else if (query.q) {
        params.push(query.q);
        const p = `$${params.length}`;
        order = `(CASE WHEN j.title ILIKE '%' || ${p} || '%' THEN 3 ELSE 0 END + CASE WHEN ${p} = ANY(j.required_skills) THEN 2 ELSE 0 END + CASE WHEN j.is_featured THEN 1 ELSE 0 END) DESC, j.published_at DESC`;
      }
      const offset = (query.page - 1) * query.pageSize;
      const items = await tx.query(`${CARD_SELECT} WHERE ${where} ORDER BY ${order} LIMIT ${query.pageSize} OFFSET ${offset}`, params);
      const countParams = query.q && query.sort === 'relevance' ? params.slice(0, -1) : params;
      const [total] = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id WHERE ${where}`,
        countParams,
      );
      const facets = await this.facets(tx, query, countParams, where);
      const flags = await this.flags(tx, accountId, (items as { id: string }[]).map((i) => i.id));
      return {
        items: (items as { id: string }[]).map((item) => ({ ...item, ...flags.get(item.id) })),
        total: total?.n ?? 0,
        page: query.page,
        pageSize: query.pageSize,
        facets,
      };
    });
  }

  private async facets(tx: SqlExecutor, _query: SearchQuery, params: unknown[], where: string) {
    const facet = (column: string) =>
      tx.query<{ value: string; count: number }>(
        `SELECT ${column} AS value, count(*)::int AS count FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id
          WHERE ${where} AND ${column} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 30`,
        params,
      );
    const [employmentType, workArrangement, experienceLevel, category, industry, company] = await Promise.all([
      facet('j.employment_type'),
      facet('j.work_arrangement'),
      facet('j.experience_level'),
      facet('j.category'),
      facet('COALESCE(j.industry, cp.industry)'),
      facet('cp.name'),
    ]);
    const locations = await tx.query<{ value: string; count: number }>(
      `SELECT loc AS value, count(*)::int AS count FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id, unnest(j.locations) loc
        WHERE ${where} GROUP BY 1 ORDER BY 2 DESC LIMIT 30`,
      params,
    );
    return {
      employmentType,
      workArrangement,
      experienceLevel: experienceLevel.sort((a, b) => EXPERIENCE_LEVELS.indexOf(a.value) - EXPERIENCE_LEVELS.indexOf(b.value)),
      category,
      industry,
      company,
      locations,
    };
  }

  private async flags(tx: SqlExecutor, accountId: string | null, jobIds: string[]): Promise<Map<string, { saved: boolean; applied: boolean }>> {
    const map = new Map<string, { saved: boolean; applied: boolean }>();
    if (!accountId || jobIds.length === 0) return map;
    const rows = await tx.query<{ id: string; saved: boolean; applied: boolean }>(
      `SELECT j AS id,
              EXISTS (SELECT 1 FROM ats_saved_jobs s WHERE s.account_id = $1 AND s.job_id = j) AS saved,
              EXISTS (SELECT 1 FROM ats_applications a WHERE a.account_id = $1 AND a.job_id = j AND a.status <> 'withdrawn') AS applied
         FROM unnest($2::uuid[]) j`,
      [accountId, jobIds],
    );
    for (const row of rows) map.set(row.id, { saved: row.saved, applied: row.applied });
    return map;
  }

  /** Landing page rails: featured, trending, latest, top companies, categories. */
  async home(accountId: string | null) {
    return this.sql.read(async (tx) => {
      const base = `${OPEN_JOB} AND j.visibility = 'public'`;
      const featured = await tx.query(`${CARD_SELECT} WHERE ${base} AND j.is_featured ORDER BY j.published_at DESC LIMIT 8`);
      const trending = await tx.query(
        `${CARD_SELECT}
          LEFT JOIN LATERAL (SELECT count(*)::int AS n FROM ats_applications a WHERE a.job_id = j.id AND a.applied_at > now() - interval '14 days') apps ON true
          LEFT JOIN LATERAL (SELECT COALESCE(sum(v.views),0)::int AS n FROM ats_job_views v WHERE v.job_id = j.id AND v.day > current_date - 14) views ON true
          WHERE ${base} ORDER BY (apps.n * 5 + views.n) DESC, j.published_at DESC LIMIT 8`,
      );
      const latest = await tx.query(`${CARD_SELECT} WHERE ${base} ORDER BY j.published_at DESC LIMIT 12`);
      const companies = await tx.query(
        `SELECT cp.slug, cp.name, cp.logo_url AS "logoUrl", cp.tagline, cp.industry, cp.headquarters, count(j.id)::int AS "openJobs"
           FROM ats_company_profiles cp JOIN ats_jobs j ON j.workspace_id = cp.workspace_id
          WHERE ${base} GROUP BY cp.workspace_id ORDER BY count(j.id) DESC LIMIT 12`,
      );
      const categories = await tx.query(
        `SELECT j.category AS value, count(*)::int AS count FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id
          WHERE ${base} AND j.category IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 16`,
      );
      const [stats] = await tx.query<{ jobs: number; companies: number; remote: number }>(
        `SELECT count(*)::int AS jobs, count(DISTINCT j.workspace_id)::int AS companies, count(*) FILTER (WHERE j.work_arrangement = 'remote')::int AS remote
           FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id WHERE ${base}`,
      );
      const recommended = accountId ? await this.recommendedIn(tx, accountId, 8) : [];
      return { featured, trending, latest, companies, categories, stats, recommended };
    });
  }

  async recommended(accountId: string, limit = 20) {
    return this.sql.read((tx) => this.recommendedIn(tx, accountId, limit));
  }

  /** Skill/experience/location fit against the candidate profile, using the same explainable matcher recruiters see. */
  private async recommendedIn(tx: SqlExecutor, accountId: string, limit: number) {
    const [profile] = await tx.query<{
      skills: string[];
      years: number | null;
      education: { degree?: string }[];
      location: string | null;
      preferred: string[];
      expectedSalary: number | null;
      currency: string | null;
    }>(
      `SELECT skills, total_experience_years::float AS years, education, location, preferred_locations AS preferred,
              expected_salary::float AS "expectedSalary", salary_currency AS currency
         FROM ats_candidate_profiles WHERE account_id = $1`,
      [accountId],
    );
    if (!profile || (profile.skills.length === 0 && profile.years === null)) return [];
    const pool = await tx.query<
      Record<string, unknown> & { id: string; requiredSkills: string[]; preferredSkills: string[]; educationLevel: string | null; workArrangement: string; locations: string[]; salaryMaxRaw: number | null }
    >(
      `${CARD_SELECT.replace('SELECT j.id,', `SELECT j.required_skills AS "requiredSkills", j.preferred_skills AS "preferredSkills",
          j.education_level AS "educationLevel", j.salary_max::float AS "salaryMaxRaw", j.id,`)}
        WHERE ${OPEN_JOB} AND j.visibility = 'public'
          AND NOT EXISTS (SELECT 1 FROM ats_applications a WHERE a.account_id = $1 AND a.job_id = j.id)
          AND (j.required_skills && $2::text[] OR j.preferred_skills && $2::text[] OR cardinality($2::text[]) = 0)
        ORDER BY j.published_at DESC LIMIT 300`,
      [accountId, profile.skills],
    );
    return pool
      .map((job) => {
        const report = computeMatch(
          {
            requiredSkills: job.requiredSkills,
            preferredSkills: job.preferredSkills,
            experienceMin: (job.experienceMin as number | null) ?? null,
            experienceMax: (job.experienceMax as number | null) ?? null,
            educationLevel: job.educationLevel,
            locations: job.locations,
            workArrangement: job.workArrangement,
            salaryMax: job.salaryMaxRaw,
            currency: (job.currency as string) ?? 'USD',
          },
          {
            skills: profile.skills,
            totalExperienceYears: profile.years,
            education: Array.isArray(profile.education) ? profile.education : [],
            location: profile.location,
            preferredLocations: profile.preferred,
            expectedSalary: profile.expectedSalary,
            salaryCurrency: profile.currency,
            resumeText: null,
          },
        );
        const { requiredSkills: _r, preferredSkills: _p, educationLevel: _e, salaryMaxRaw: _s, ...card } = job;
        return { ...card, match: { score: report.score, band: report.band, strengths: report.strengths.slice(0, 3), gaps: report.gaps.slice(0, 3) } };
      })
      .sort((a, b) => b.match.score - a.match.score)
      .slice(0, limit);
  }

  /** Job detail by id; private (link-only) jobs resolve here but never appear in listings. */
  async job(idOrSlug: { id?: string; companySlug?: string; jobSlug?: string }, accountId: string | null, countView: boolean) {
    const job = await this.sql.read(async (tx) => {
      const params: unknown[] = [];
      let match: string;
      if (idOrSlug.id) {
        params.push(idOrSlug.id);
        match = 'j.id = $1';
      } else {
        params.push(idOrSlug.companySlug, idOrSlug.jobSlug);
        match = 'lower(cp.slug) = lower($1) AND j.slug = $2';
      }
      const rows = await tx.query<Record<string, unknown> & { id: string; questions: { id: string; label: string; type: string; options: string[]; required: boolean; kind?: string }[]; workspaceId: string }>(
        `${CARD_SELECT.replace(
          'SELECT j.id,',
          `SELECT j.description, j.responsibilities, j.required_qualifications AS "requiredQualifications",
                  j.preferred_qualifications AS "preferredQualifications", j.preferred_skills AS "preferredSkills", j.education_level AS "educationLevel",
                  j.questions, j.workspace_id AS "workspaceId", j.visibility, g.name AS "designation",
                  json_build_object('slug', cp.slug, 'name', cp.name, 'logoUrl', cp.logo_url, 'coverUrl', cp.cover_url, 'tagline', cp.tagline,
                    'about', cp.about, 'website', cp.website, 'industry', cp.industry, 'companySize', cp.company_size,
                    'headquarters', cp.headquarters, 'brandColor', cp.brand_color, 'benefits', cp.benefits, 'socialLinks', cp.social_links) AS "companyFull",
                  j.id,`,
        ).replace('LEFT JOIN cfg_options d', 'LEFT JOIN cfg_options g ON g.id = j.designation_id LEFT JOIN cfg_options d')}
          WHERE ${OPEN_JOB} AND j.visibility IN ('public','private') AND ${match}`,
        params,
      );
      const row = rows[0];
      if (!row) throw new NotFoundError('Job');
      const related = await tx.query(
        `${CARD_SELECT} WHERE ${OPEN_JOB} AND j.visibility = 'public' AND j.id <> $1
            AND (j.category = $2 OR j.required_skills && $3::text[] OR j.workspace_id = $4)
          ORDER BY (j.category = $2)::int + cardinality(ARRAY(SELECT unnest(j.required_skills) INTERSECT SELECT unnest($3::text[]))) DESC, j.published_at DESC
          LIMIT 6`,
        [row.id, row.category ?? null, (row.skills as string[]) ?? [], row.workspaceId],
      );
      const flags = await this.flags(tx, accountId, [row.id]);
      const { companyFull, workspaceId: _w, questions, ...rest } = row;
      return {
        ...rest,
        company: companyFull,
        questions: (questions ?? []).map((q) => ({ id: q.id, label: q.label, type: q.type, options: q.options ?? [], required: q.required, kind: q.kind ?? 'screening' })),
        related,
        ...(flags.get(row.id) ?? { saved: false, applied: false }),
      };
    });
    if (countView) {
      void this.sql
        .run(async (tx) => {
          await tx.query(`UPDATE ats_jobs SET views_count = views_count + 1 WHERE id = $1`, [job.id]);
          await tx.query(
            `INSERT INTO ats_job_views (job_id, day, views) VALUES ($1, current_date, 1) ON CONFLICT (job_id, day) DO UPDATE SET views = ats_job_views.views + 1`,
            [job.id],
          );
        })
        .catch(() => undefined);
    }
    return job;
  }

  async company(slug: string, accountId: string | null) {
    return this.sql.read(async (tx) => {
      const rows = await tx.query<{ workspaceId: string } & Record<string, unknown>>(
        `SELECT workspace_id AS "workspaceId", slug, name, tagline, about, logo_url AS "logoUrl", cover_url AS "coverUrl", website, industry,
                company_size AS "companySize", headquarters, brand_color AS "brandColor", benefits, social_links AS "socialLinks"
           FROM ats_company_profiles WHERE lower(slug) = lower($1) AND careers_enabled = true`,
        [slug],
      );
      const company = rows[0];
      if (!company) throw new NotFoundError('Company');
      const jobs = await tx.query<{ id: string }>(
        `${CARD_SELECT} WHERE ${OPEN_JOB} AND j.visibility = 'public' AND j.workspace_id = $1 ORDER BY j.is_featured DESC, j.published_at DESC LIMIT 200`,
        [company.workspaceId],
      );
      const departments = await tx.query(
        `SELECT COALESCE(d.name, 'General') AS value, count(*)::int AS count FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id
           LEFT JOIN cfg_options d ON d.id = j.department_id WHERE ${OPEN_JOB} AND j.visibility = 'public' AND j.workspace_id = $1 GROUP BY 1 ORDER BY 2 DESC`,
        [company.workspaceId],
      );
      const flags = await this.flags(tx, accountId, jobs.map((j) => j.id));
      const { workspaceId: _w, ...publicCompany } = company;
      return { ...publicCompany, jobs: jobs.map((j) => ({ ...j, ...flags.get(j.id) })), departments, openJobs: jobs.length };
    });
  }

  async companies(q?: string) {
    return this.sql.read((tx) =>
      tx.query(
        `SELECT cp.slug, cp.name, cp.logo_url AS "logoUrl", cp.tagline, cp.industry, cp.headquarters, cp.company_size AS "companySize",
                (SELECT count(*)::int FROM ats_jobs j WHERE j.workspace_id = cp.workspace_id AND ${OPEN_JOB} AND j.visibility = 'public') AS "openJobs"
           FROM ats_company_profiles cp
          WHERE cp.careers_enabled = true AND ($1::text IS NULL OR cp.name ILIKE '%' || $1 || '%' OR cp.industry ILIKE '%' || $1 || '%')
          ORDER BY "openJobs" DESC, cp.name LIMIT 100`,
        [q?.trim() || null],
      ),
    );
  }

  /** Lightweight autocomplete across titles, skills, companies and locations. */
  async suggest(q: string) {
    const term = q.trim();
    if (term.length < 2) return { titles: [], skills: [], companies: [], locations: [] };
    return this.sql.read(async (tx) => {
      const like = `%${term}%`;
      const base = `FROM ats_jobs j JOIN ats_company_profiles cp ON cp.workspace_id = j.workspace_id WHERE ${OPEN_JOB} AND j.visibility = 'public'`;
      const [titles, skills, companies, locations] = await Promise.all([
        tx.query<{ value: string }>(`SELECT DISTINCT j.title AS value ${base} AND j.title ILIKE $1 LIMIT 6`, [like]),
        tx.query<{ value: string }>(`SELECT DISTINCT s AS value ${base.replace('WHERE', ', unnest(j.required_skills || j.preferred_skills) s WHERE')} AND s ILIKE $1 LIMIT 6`, [like]),
        tx.query<{ value: string; slug: string }>(`SELECT DISTINCT cp.name AS value, cp.slug ${base} AND cp.name ILIKE $1 LIMIT 5`, [like]),
        tx.query<{ value: string }>(`SELECT DISTINCT l AS value ${base.replace('WHERE', ', unnest(j.locations) l WHERE')} AND l ILIKE $1 LIMIT 5`, [like]),
      ]);
      return { titles: titles.map((t) => t.value), skills: skills.map((s) => s.value), companies, locations: locations.map((l) => l.value) };
    });
  }

  /** For job alerts: open jobs matching saved criteria published since a given time. */
  async matchingSince(tx: SqlExecutor, criteria: Partial<SearchQuery>, since: Date, limit = 10) {
    const params: unknown[] = [];
    const where = this.filters(criteria, params);
    params.push(since.toISOString());
    where.push(`j.published_at > $${params.length}`);
    return tx.query<{ id: string; title: string; slug: string; company: { name: string; slug: string }; locations: string[] }>(
      `${CARD_SELECT} WHERE ${where.join(' AND ')} ORDER BY j.published_at DESC LIMIT ${limit}`,
      params,
    );
  }
}
