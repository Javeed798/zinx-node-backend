import { randomUUID } from 'node:crypto';
import type { z } from 'zod';

import type { Logger } from '../../common/logger.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import { ValidationError } from '../../errors/validation-error.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import { MIME_RULES } from '../../storage/mime-catalog.js';
import type { Actor } from '../../types/actor.js';
import { audit, json, userName } from '../common.js';
import type { StoragePurgeQueue } from '../privacy/storage-purge.js';
import type { proctoringConsentBody, proctoringSnapshotMeta } from '../schemas.js';
import { type AssessmentAttemptsService, type InviteRef, proctoringOf } from './attempts.service.js';
import type { IntegrityAnalysisService } from './integrity-analysis.service.js';
import type { LiveProctoringService } from './live-proctoring.service.js';
import { integrityRisk } from './proctoring-risk.js';

/** Webcam stills are small JPEG/WebP frames; anything larger is not what the client sends. */
export const MAX_SNAPSHOT_BYTES = 512 * 1024;
const SNAPSHOT_MIMES = new Set(['image/jpeg', 'image/webp']);
/** Hard ceiling per attempt: a 10-hour attempt at the fastest interval stays well under it. */
const MAX_SNAPSHOTS_PER_ATTEMPT = 800;
/** Flagged stills (no face, several faces) may arrive between periodic ones, but not in a flood. */
const FLAGGED_MIN_SPACING_MS = 5_000;
/** Screen stills are taken at twice the camera interval; ID photos only at the start. */
const SCREEN_INTERVAL_FACTOR = 2;
const MAX_ID_DOCUMENTS = 3;

type SnapshotKind = 'camera' | 'screen' | 'id_document';
type SnapshotRow = { id: string; kind: SnapshotKind; takenAt: Date; reason: string; faces: number | null; questionId: string | null; sizeBytes: number; mimeType: string; storageKey: string };

/**
 * Camera proctoring around an assessment attempt: consent, webcam stills and the reviewer view.
 * Face detection runs in the candidate's browser (nothing biometric leaves the device except
 * the occasional still); this service records consent, enforces upload limits, stores stills
 * for the configured retention and gives reviewers a timeline with an explainable risk summary.
 */
export class ProctoringService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly attempts: AssessmentAttemptsService,
    private readonly files: PeopleFileStore,
    private readonly purge: StoragePurgeQueue,
    private readonly logger: Logger,
    private readonly live?: LiveProctoringService,
    private readonly analysis?: IntegrityAnalysisService,
  ) {}

  async consent(ref: InviteRef, body: z.infer<typeof proctoringConsentBody>) {
    return this.sql.run(async (tx) => {
      const row = await this.attempts.attemptFor(tx, ref, true);
      if (!['invited', 'started'].includes(row.status)) throw new ConflictError('INVITE_CLOSED', 'This assessment is no longer available');
      const settings = proctoringOf(row);
      if (settings.camera === 'off' && settings.microphone === 'off' && settings.screenCapture === 'off') return { ok: true, camera: 'off' as const };
      const consent = {
        camera: body.camera,
        microphone: body.microphone ?? null,
        screen: body.screen ?? null,
        at: new Date().toISOString(),
        screens: body.screens ?? null,
        device: body.device ?? null,
      };
      await tx.query(`UPDATE ats_assessment_invites SET proctoring = proctoring || jsonb_build_object('consent', $2::jsonb), updated_at = now() WHERE id = $1`, [
        row.id,
        json(consent),
      ]);
      const blocked =
        (settings.camera === 'required' && body.camera !== 'granted') ||
        (settings.microphone === 'required' && body.microphone !== 'granted') ||
        (settings.screenCapture === 'required' && body.screen !== 'granted');
      return { ok: !blocked, camera: settings.camera, consent: { camera: consent.camera, microphone: consent.microphone, screen: consent.screen, at: consent.at } };
    });
  }

  async snapshot(ref: InviteRef, file: Express.Multer.File | undefined, meta: z.infer<typeof proctoringSnapshotMeta>) {
    if (!file) throw new ValidationError({ file: 'Snapshot image is missing' });
    if (!SNAPSHOT_MIMES.has(file.mimetype)) throw new ValidationError({ file: 'Snapshots must be JPEG or WebP' });
    if (file.size > MAX_SNAPSHOT_BYTES) throw new ValidationError({ file: `Snapshots must be ${MAX_SNAPSHOT_BYTES / 1024} KB or smaller` });
    const sniff = MIME_RULES.get(file.mimetype)?.sniff;
    if (sniff && !sniff(file.buffer.subarray(0, 12))) throw new ValidationError({ file: 'The image content does not match its type' });

    const row = await this.sql.read(async (tx) => {
      const row = await this.attempts.attemptFor(tx, ref);
      this.assertCapturing(row, meta.kind);
      const [last] = await tx.query<{ n: number; ofKind: number; lastAny: string | null; lastInterval: string | null }>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE kind = $2)::int AS "ofKind",
                max(taken_at) FILTER (WHERE kind = $2) AS "lastAny", max(taken_at) FILTER (WHERE kind = $2 AND reason = 'interval') AS "lastInterval"
           FROM ats_proctor_snapshots WHERE invite_id = $1`,
        [row.id, meta.kind],
      );
      const now = Date.now();
      const interval = proctoringOf(row).snapshotIntervalSeconds * 1000 * (meta.kind === 'screen' ? SCREEN_INTERVAL_FACTOR : 1);
      const spacing = meta.reason === 'interval' ? interval / 2 : FLAGGED_MIN_SPACING_MS;
      const previous = meta.reason === 'interval' ? last?.lastInterval : last?.lastAny;
      if ((last?.n ?? 0) >= MAX_SNAPSHOTS_PER_ATTEMPT) throw new ConflictError('PROCTORING_SNAPSHOT_LIMIT', 'Snapshot limit reached for this attempt');
      if (meta.kind === 'id_document' && (last?.ofKind ?? 0) >= MAX_ID_DOCUMENTS) throw new ConflictError('PROCTORING_SNAPSHOT_LIMIT', 'ID photo already received');
      if (previous && now - new Date(previous).getTime() < spacing) throw new ConflictError('PROCTORING_TOO_SOON', 'Snapshot taken too soon after the previous one');
      if (meta.questionId && !row.questionOrder.includes(meta.questionId)) throw new NotFoundError('Question', meta.questionId);
      return row;
    });

    const stored = await this.files.save(row.workspaceId, { ...file, originalname: `snapshot-${Date.now()}.${file.mimetype === 'image/webp' ? 'webp' : 'jpg'}` });
    const id = randomUUID();
    try {
      await this.sql.run((tx) =>
        tx.query(
          `INSERT INTO ats_proctor_snapshots (id, workspace_id, invite_id, storage_key, mime_type, size_bytes, reason, faces, question_id, kind)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [id, row.workspaceId, row.id, stored.storageKey, stored.mimeType, stored.sizeBytes, meta.reason, meta.faces ?? null, meta.questionId ?? null, meta.kind],
        ),
      );
    } catch (error) {
      await this.files.remove(stored.storageKey).catch((err: unknown) => this.logger.warn({ err }, 'orphaned proctoring snapshot not removed'));
      throw error;
    }
    return { id, takenAt: new Date().toISOString() };
  }

  /** Reviewer view: settings, consent, explainable risk, the signal timeline and the stills. */
  async review(actor: Actor, workspaceId: string, inviteId: string) {
    return this.sql.read(async (tx) => {
      const row = await this.attempts.staffAttemptFor(tx, actor, workspaceId, inviteId);
      const snapshots = await tx.query<SnapshotRow>(
        `SELECT id, kind, taken_at AS "takenAt", reason, faces, question_id AS "questionId", size_bytes AS "sizeBytes", mime_type AS "mimeType", storage_key AS "storageKey"
           FROM ats_proctor_snapshots WHERE invite_id = $1 ORDER BY taken_at`,
        [row.id],
      );
      const settings = proctoringOf(row);
      const history = this.live ? await this.live.history(tx, row) : { sessions: [], actions: [] };
      const analysis = this.analysis ? await this.analysis.analyseAs(tx, actor, workspaceId, row) : null;
      return {
        inviteId: row.id,
        settings,
        consent: row.proctoring.consent ?? null,
        identity: row.proctoring.identity ?? null,
        startedAt: row.startedAt,
        submittedAt: row.submittedAt,
        risk: integrityRisk(row.integrity, analysis?.findings ?? []),
        counters: { ...row.integrity, events: undefined },
        timeline: row.integrity.events ?? [],
        snapshots: snapshots.map(({ storageKey: _key, ...s }) => s),
        retentionDays: settings.retentionDays,
        sessions: history.sessions,
        actions: history.actions,
        behaviour: analysis?.behaviour ?? null,
        similarity: analysis?.similarity ?? [],
      };
    });
  }

  async openSnapshot(actor: Actor, workspaceId: string, inviteId: string, snapshotId: string) {
    const snap = await this.sql.run(async (tx) => {
      const row = await this.attempts.staffAttemptFor(tx, actor, workspaceId, inviteId);
      const [snap] = await tx.query<SnapshotRow>(
        `SELECT id, storage_key AS "storageKey", mime_type AS "mimeType", taken_at AS "takenAt", reason FROM ats_proctor_snapshots WHERE id = $1 AND invite_id = $2`,
        [snapshotId, row.id],
      );
      if (!snap) throw new NotFoundError('Snapshot', snapshotId);
      await audit(tx, {
        workspaceId,
        actor: { type: 'user', id: actor.userId, name: await userName(tx, actor.userId) },
        entity: 'proctor_snapshot',
        entityId: snap.id,
        action: 'viewed',
        data: { inviteId: row.id },
      });
      return snap;
    });
    const file = await this.files.open(snap.storageKey, snap.mimeType);
    if (!file) throw new NotFoundError('Snapshot file', snapshotId);
    return { ...file, fileName: `snapshot-${snap.takenAt.toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${snap.mimeType === 'image/webp' ? 'webp' : 'jpg'}` };
  }

  /** Deletes stills past their assessment's retention window; files go through the purge queue. */
  async retentionTick(batch = 500): Promise<{ purged: number }> {
    return this.sql.run(async (tx) => {
      const rows = await tx.query<{ storageKey: string }>(
        `DELETE FROM ats_proctor_snapshots s
          WHERE s.id IN (
                SELECT s2.id FROM ats_proctor_snapshots s2
                  JOIN ats_assessment_invites i ON i.id = s2.invite_id
                  JOIN ats_assessments a ON a.id = i.assessment_id
                 WHERE s2.taken_at < now() - make_interval(days => LEAST(365, GREATEST(7, COALESCE((a.settings->'proctoring'->>'retentionDays')::int, 90))))
                 ORDER BY s2.taken_at LIMIT $1)
        RETURNING s.storage_key AS "storageKey"`,
        [batch],
      );
      await this.purge.enqueue(tx, rows.map((r) => r.storageKey), 'proctoring retention');
      return { purged: rows.length };
    });
  }

  private assertCapturing(row: Awaited<ReturnType<AssessmentAttemptsService['attemptFor']>>, kind: SnapshotKind) {
    if (row.status !== 'started') throw new ConflictError('ATTEMPT_NOT_ACTIVE', 'This attempt is not in progress');
    if (row.deadlineAt && new Date(row.deadlineAt).getTime() + 60_000 < Date.now()) throw new ConflictError('ATTEMPT_TIME_UP', 'Time is up');
    const settings = proctoringOf(row);
    const consent = row.proctoring.consent;
    if (kind === 'screen') {
      if (settings.screenCapture === 'off') throw new ConflictError('PROCTORING_OFF', 'Screen capture is not enabled for this assessment');
      if (consent?.screen !== 'granted') throw new ConflictError('PROCTORING_CONSENT_REQUIRED', 'Screen sharing was not granted');
      return;
    }
    if (settings.camera === 'off') throw new ConflictError('PROCTORING_OFF', 'Camera proctoring is not enabled for this assessment');
    if (kind === 'id_document' && !settings.identityCheck) throw new ConflictError('PROCTORING_OFF', 'Identity check is not enabled for this assessment');
    if (consent?.camera !== 'granted') throw new ConflictError('PROCTORING_CONSENT_REQUIRED', 'Camera access was not granted');
  }
}
