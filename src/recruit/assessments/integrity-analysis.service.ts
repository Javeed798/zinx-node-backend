import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { Actor } from '../../types/actor.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { RecruitAccess } from '../recruit-access.js';
import type { AssessmentAttemptsService, InviteRow } from './attempts.service.js';
import { type BehaviourQuestion, type BehaviourReport, behaviourReport } from './behaviour.js';
import { type Fingerprint, fingerprint, SIMILARITY_BANDS, similarity } from './code-similarity.js';
import type { RiskFinding } from './proctoring-risk.js';
import { QUESTION_SELECT, type QuestionRow } from './question-bank.service.js';

/** How many recent submissions of the same question are compared. */
const PEER_LIMIT = 2_000;
const COHORT_LIMIT = 2_000;
const MATCHES_PER_QUESTION = 5;

const codeOf = (row: Pick<InviteRow, 'answers'>, questionId: string) => {
  const files = row.answers[questionId]?.code?.files ?? [];
  return { language: row.answers[questionId]?.code?.language ?? '', text: files.map((f) => f.content).join('\n') };
};

/** Fingerprints every code/SQL answer of a submitted attempt. Runs inside the submit transaction. */
export async function storeFingerprints(tx: SqlExecutor, row: Pick<InviteRow, 'id' | 'workspaceId' | 'answers' | 'questionOrder'>, questions: Map<string, Pick<QuestionRow, 'type'>>) {
  for (const qid of row.questionOrder) {
    const q = questions.get(qid);
    if (!q || (q.type !== 'coding' && q.type !== 'sql')) continue;
    const { language, text } = codeOf(row, qid);
    if (!text.trim()) continue;
    const fp = fingerprint(text, q.type === 'sql' ? 'sql' : language);
    if (!fp.hashes.length) continue;
    await tx.query(
      `INSERT INTO ats_code_fingerprints (invite_id, question_id, workspace_id, language, fingerprints, token_count)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (invite_id, question_id) DO UPDATE SET language = EXCLUDED.language, fingerprints = EXCLUDED.fingerprints, token_count = EXCLUDED.token_count, created_at = now()`,
      [row.id, qid, row.workspaceId, q.type === 'sql' ? 'sql' : language, fp.hashes, fp.tokens],
    );
  }
}

export type SimilarityMatch = { inviteId: string | null; candidateName: string; submittedAt: string | null; score: number; shared: number };
export type SimilarityRow = {
  questionId: string;
  title: string;
  language: string;
  tokens: number;
  compared: number;
  reference: { score: number } | null;
  matches: SimilarityMatch[];
  band: 'none' | 'review' | 'high';
};

export type IntegrityAnalysis = { behaviour: BehaviourReport; similarity: SimilarityRow[]; findings: RiskFinding[] };

/**
 * After-the-fact integrity analysis for one attempt: code similarity against other candidates
 * and the reference solution, and behaviour patterns against the cohort. Read-only and on demand,
 * so it reflects every submission made since, not only those before this attempt.
 */
export class IntegrityAnalysisService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly attempts: AssessmentAttemptsService,
    private readonly access: RecruitAccess,
  ) {}

  async report(actor: Actor, workspaceId: string, inviteId: string): Promise<IntegrityAnalysis> {
    return this.sql.read(async (tx) => {
      const row = await this.attempts.staffAttemptFor(tx, actor, workspaceId, inviteId);
      const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.assessments);
      return this.analyse(tx, row, { revealNames: this.access.isRecruiter(scope) });
    });
  }

  /** Same analysis inside the caller's transaction, revealing peer names only to recruiters. */
  async analyseAs(tx: SqlExecutor, actor: Actor, workspaceId: string, row: InviteRow): Promise<IntegrityAnalysis> {
    const scope = await this.access.scope(tx, actor, workspaceId, RECRUIT_SLUGS.assessments);
    return this.analyse(tx, row, { revealNames: this.access.isRecruiter(scope) });
  }

  async analyse(tx: SqlExecutor, row: InviteRow, opts: { revealNames: boolean }): Promise<IntegrityAnalysis> {
    const ids = row.questionOrder.length ? row.questionOrder : row.items.map((i) => i.questionId);
    const questions = new Map(
      (await tx.query<QuestionRow>(`${QUESTION_SELECT} WHERE q.id = ANY($1::uuid[]) AND q.workspace_id = $2`, [ids, row.workspaceId])).map((q) => [q.id, q]),
    );
    const done = row.status === 'submitted' || row.status === 'graded';
    const similarityRows = done ? await this.similarity(tx, row, ids, questions, opts.revealNames) : [];
    const behaviour = await this.behaviour(tx, row, ids, questions);
    const findings: RiskFinding[] = [...behaviour.findings];
    const high = similarityRows.filter((s) => s.band === 'high').length;
    const review = similarityRows.filter((s) => s.band === 'review').length;
    if (high) findings.push({ key: 'similar_code_high', label: 'Code nearly identical to another submission', count: high, points: Math.min(40, high * 25), detail: `${high} answer${high === 1 ? '' : 's'} with ${Math.round(SIMILARITY_BANDS.high * 100)}%+ overlap` });
    if (review) findings.push({ key: 'similar_code', label: 'Code similar to another submission', count: review, points: Math.min(20, review * 10), detail: `${review} answer${review === 1 ? '' : 's'} with ${Math.round(SIMILARITY_BANDS.review * 100)}%+ overlap` });
    const leaked = similarityRows.filter((s) => (s.reference?.score ?? 0) >= SIMILARITY_BANDS.high).length;
    if (leaked) findings.push({ key: 'matches_reference', label: 'Matches the reference solution', count: leaked, points: Math.min(30, leaked * 20), detail: `${leaked} answer${leaked === 1 ? '' : 's'} closely match the answer key — check whether it has leaked` });
    return { behaviour, similarity: similarityRows, findings };
  }

  private async similarity(tx: SqlExecutor, row: InviteRow, ids: string[], questions: Map<string, QuestionRow>, revealNames: boolean): Promise<SimilarityRow[]> {
    const out: SimilarityRow[] = [];
    for (const qid of ids) {
      const q = questions.get(qid);
      if (!q || (q.type !== 'coding' && q.type !== 'sql')) continue;
      const { language, text } = codeOf(row, qid);
      if (!text.trim()) continue;
      const lang = q.type === 'sql' ? 'sql' : language;
      const own = fingerprint(text, lang);
      const starterText = q.type === 'coding' ? q.coding?.starterCode?.[language] : null;
      const starter = starterText ? fingerprint(starterText, lang) : null;
      const referenceText = q.type === 'sql' ? q.sqlConfig?.expectedQuery : q.expectedAnswer;
      const ref = referenceText ? similarity(own, fingerprint(referenceText, lang), starter) : null;
      const peers = await tx.query<{ inviteId: string; fingerprints: number[]; tokens: number; candidateName: string; submittedAt: string | null }>(
        `SELECT f.invite_id AS "inviteId", f.fingerprints, f.token_count AS tokens, i.submitted_at AS "submittedAt",
                trim(concat_ws(' ', c.first_name, c.last_name)) AS "candidateName"
           FROM ats_code_fingerprints f
           JOIN ats_assessment_invites i ON i.id = f.invite_id
           JOIN ats_candidates c ON c.id = i.candidate_id
          WHERE f.workspace_id = $1 AND f.question_id = $2 AND f.invite_id <> $3 AND f.language = $4 AND i.candidate_id <> $5
          ORDER BY f.created_at DESC LIMIT $6`,
        [row.workspaceId, qid, row.id, lang, row.candidateId, PEER_LIMIT],
      );
      const matches: SimilarityMatch[] = [];
      for (const p of peers) {
        const s = similarity(own, { hashes: p.fingerprints, tokens: p.tokens } satisfies Fingerprint, starter);
        if (s && s.score >= SIMILARITY_BANDS.review) {
          matches.push({ inviteId: revealNames ? p.inviteId : null, candidateName: revealNames ? p.candidateName : 'Another candidate', submittedAt: p.submittedAt, score: s.score, shared: s.shared });
        }
      }
      matches.sort((a, b) => b.score - a.score);
      const top = matches[0]?.score ?? 0;
      out.push({
        questionId: qid,
        title: q.title,
        language: lang,
        tokens: own.tokens,
        compared: peers.length,
        reference: ref ? { score: ref.score } : null,
        matches: matches.slice(0, MATCHES_PER_QUESTION),
        band: top >= SIMILARITY_BANDS.high ? 'high' : top >= SIMILARITY_BANDS.review ? 'review' : 'none',
      });
    }
    return out;
  }

  private async behaviour(tx: SqlExecutor, row: InviteRow, ids: string[], questions: Map<string, QuestionRow>): Promise<BehaviourReport> {
    const cohortRows = await tx.query<{ questionId: string; median: number; n: number }>(
      `SELECT q.key AS "questionId", percentile_cont(0.5) WITHIN GROUP (ORDER BY (q.value->>'ms')::numeric)::float AS median, count(*)::int AS n
         FROM (SELECT activity FROM ats_assessment_invites
                WHERE assessment_id = $1 AND id <> $2 AND status IN ('submitted','graded') AND activity ? 'questions'
                ORDER BY submitted_at DESC NULLS LAST LIMIT $3) i,
              jsonb_each(i.activity->'questions') q
        WHERE (q.value->>'ms')::numeric > 0
        GROUP BY q.key`,
      [row.assessmentId, row.id, COHORT_LIMIT],
    );
    const cohort = new Map(cohortRows.map((c) => [c.questionId, { medianMs: c.median, n: c.n }]));
    const correct = new Map(row.breakdown.map((b) => [b.questionId, b.correct ?? (b.score !== null && b.points > 0 ? b.score >= b.points : null)]));
    const list: BehaviourQuestion[] = ids
      .map((id) => questions.get(id))
      .filter((q): q is QuestionRow => Boolean(q))
      .map((q) => {
        const answer = row.answers[q.id];
        let authored = 0;
        if (q.type === 'text') authored = answer?.text?.length ?? 0;
        else if (q.type === 'coding' || q.type === 'sql') {
          const { language, text } = codeOf(row, q.id);
          const starter = q.type === 'coding' ? (q.coding?.starterCode?.[language] ?? '') : '';
          authored = Math.max(0, text.length - starter.length);
        }
        return { questionId: q.id, type: q.type, difficulty: q.difficulty, correct: correct.get(q.id) ?? null, authoredChars: authored };
      });
    return behaviourReport(list, row.activity ?? {}, cohort);
  }
}
