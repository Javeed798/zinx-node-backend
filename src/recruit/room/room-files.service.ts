import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import type { Logger } from '../../common/logger.js';
import { AuthorizationError } from '../../errors/authorization-error.js';
import { ConflictError } from '../../errors/conflict-error.js';
import { NotFoundError } from '../../errors/not-found-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';
import type { UnitOfWork } from '../../platform/sql/unit-of-work.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import { audit, json } from '../common.js';
import type { StoragePurgeQueue } from '../privacy/storage-purge.js';
import type { RoomMember, RoomMessage } from './room.service.js';

export type RoomChannel = 'all' | 'panel';

/** What a chat message carries for a shared file. */
export type RoomFileRef = { id: string; name: string; mimeType: string; sizeBytes: number; removed?: boolean };

export type RoomFile = RoomFileRef & { channel: RoomChannel; uploaderName: string; uploaderType: 'user' | 'candidate'; sharedAt: string; messageId: string | null };

/** Shared and staged files per interview, so a room cannot become a file host. */
export const MAX_ROOM_FILES = 40;
/** Uploads waiting to be shared, per person. */
export const MAX_STAGED_PER_UPLOADER = 5;
/** Staged uploads nobody shared are purged after this long. */
export const STAGED_TTL_MINUTES = 60;

/** Images are the only type served inline (for previews); everything else downloads. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

type FileRow = {
  id: string;
  status: 'staged' | 'shared' | 'removed';
  channel: RoomChannel | null;
  uploaderType: 'user' | 'candidate';
  uploaderId: string | null;
  storageKey: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  messageId: string | null;
};

const FILE_SELECT = `id, status, channel, uploader_type AS "uploaderType", uploader_id AS "uploaderId", storage_key AS "storageKey",
  file_name AS "fileName", mime_type AS "mimeType", size_bytes AS "sizeBytes", message_id AS "messageId"`;

const uploaderOf = (m: RoomMember) => (m.role === 'candidate' ? { type: 'candidate' as const, id: m.candidateId } : { type: 'user' as const, id: m.userId });
const isUploader = (row: FileRow, m: RoomMember) => {
  const u = uploaderOf(m);
  return row.uploaderType === u.type && row.uploaderId === u.id;
};
/** The candidate never learns panel-only files exist. */
const canSee = (row: FileRow, m: RoomMember) => row.status === 'shared' && (row.channel === 'all' || m.role !== 'candidate');

/**
 * Files shared in the interview room.
 *
 * Two phases, so bytes never travel over the socket and the room owner stays the only writer of
 * room state: `stage` stores an upload (HTTP, any instance), `share` publishes it to a channel as
 * a chat message (socket, on the instance that owns the room, after admission). Content checks
 * (type allowlist, magic bytes, size) are the shared `PeopleFileStore` rules.
 */
export class RoomFilesService {
  constructor(
    private readonly sql: UnitOfWork,
    private readonly files: PeopleFileStore,
    private readonly purge: StoragePurgeQueue,
    private readonly logger: Logger,
  ) {}

  async stage(member: RoomMember, upload: Express.Multer.File | undefined): Promise<RoomFileRef> {
    const uploader = uploaderOf(member);
    await this.sql.read(async (tx) => {
      const [c] = await tx.query<{ total: number; staged: number }>(
        `SELECT count(*) FILTER (WHERE status <> 'removed')::int AS total,
                count(*) FILTER (WHERE status = 'staged' AND uploader_type = $2 AND uploader_id IS NOT DISTINCT FROM $3::uuid)::int AS staged
           FROM ats_room_files WHERE interview_id = $1`,
        [member.interviewId, uploader.type, uploader.id],
      );
      if ((c?.total ?? 0) >= MAX_ROOM_FILES) throw new ConflictError('ROOM_FILE_LIMIT', `A room can hold up to ${MAX_ROOM_FILES} files`);
      if ((c?.staged ?? 0) >= MAX_STAGED_PER_UPLOADER) throw new ConflictError('ROOM_FILE_LIMIT', 'Share or discard your pending uploads first');
    });
    const saved = await this.files.save(member.workspaceId, upload);
    const id = randomUUID();
    try {
      await this.sql.run((tx) =>
        tx.query(
          `INSERT INTO ats_room_files (id, workspace_id, interview_id, uploader_type, uploader_id, uploader_name, storage_key, file_name, mime_type, size_bytes, sha256)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [id, member.workspaceId, member.interviewId, uploader.type, uploader.id, member.name, saved.storageKey, saved.fileName, saved.mimeType, saved.sizeBytes, createHash('sha256').update(upload!.buffer).digest('hex')],
        ),
      );
    } catch (error) {
      await this.files.remove(saved.storageKey).catch((err) => this.logger.warn({ err, fileId: id }, 'orphaned room upload not removed'));
      throw error;
    }
    return { id, name: saved.fileName, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes };
  }

  /** Publishes a staged upload as a chat message. Only its uploader can share it. */
  async share(member: RoomMember, fileId: string, channel: RoomChannel): Promise<RoomMessage> {
    if (channel === 'panel' && member.role === 'candidate') throw new AuthorizationError('RECRUIT_FORBIDDEN', 'Panel chat is for interviewers only');
    return this.sql.run(async (tx) => {
      const row = await this.lock(tx, member, fileId);
      if (!row || !isUploader(row, member)) throw new NotFoundError('File', fileId);
      if (row.status !== 'staged') throw new ConflictError('ROOM_FILE_SHARED', 'This file was already shared');
      const ref: RoomFileRef = { id: row.id, name: row.fileName, mimeType: row.mimeType, sizeBytes: row.sizeBytes };
      const messageId = randomUUID();
      const senderType = member.role === 'candidate' ? 'candidate' : 'user';
      const [msg] = await tx.query<{ createdAt: string }>(
        `INSERT INTO ats_room_messages (id, interview_id, sender_type, sender_id, sender_name, kind, body, file)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING created_at AS "createdAt"`,
        [messageId, member.interviewId, senderType, member.userId, member.name, channel === 'all' ? 'chat' : 'panel', row.fileName, json(ref)],
      );
      await tx.query(`UPDATE ats_room_files SET status = 'shared', channel = $2, message_id = $3, shared_at = now() WHERE id = $1`, [fileId, channel, messageId]);
      return { id: messageId, channel, senderType, senderId: member.userId, senderName: member.name, body: row.fileName, file: ref, createdAt: msg?.createdAt ?? new Date().toISOString() };
    });
  }

  /** Shared files the member may see, newest first. */
  async list(member: RoomMember): Promise<RoomFile[]> {
    return this.sql.read((tx) =>
      tx.query<RoomFile>(
        `SELECT id, file_name AS name, mime_type AS "mimeType", size_bytes AS "sizeBytes", channel, COALESCE(uploader_name, 'Candidate') AS "uploaderName",
                uploader_type AS "uploaderType", shared_at AS "sharedAt", message_id AS "messageId"
           FROM ats_room_files
          WHERE interview_id = $1 AND status = 'shared' ${member.role === 'candidate' ? `AND channel = 'all'` : ''}
          ORDER BY shared_at DESC`,
        [member.interviewId],
      ),
    );
  }

  async open(member: RoomMember, fileId: string): Promise<{ stream: Readable; contentType: string; fileName: string; sizeBytes: number; inline: boolean }> {
    const row = await this.sql.read((tx) => this.find(tx, member, fileId));
    if (!row || !canSee(row, member) || !row.storageKey) throw new NotFoundError('File', fileId);
    const file = await this.files.open(row.storageKey, row.mimeType);
    if (!file) throw new NotFoundError('File', fileId);
    return { stream: file.stream, contentType: row.mimeType, fileName: row.fileName, sizeBytes: row.sizeBytes, inline: INLINE_TYPES.has(row.mimeType) };
  }

  /**
   * Withdraws a file: the uploader, or the host for anything shared in the room. The chat message
   * stays (so the conversation still reads correctly) but is marked removed; the bytes are purged.
   */
  async remove(member: RoomMember, fileId: string): Promise<{ messageId: string | null; channel: RoomChannel | null }> {
    return this.sql.run(async (tx) => {
      const row = await this.lock(tx, member, fileId);
      if (!row || row.status === 'removed') throw new NotFoundError('File', fileId);
      const allowed = isUploader(row, member) || (member.role === 'host' && row.status === 'shared');
      if (!allowed || (row.status === 'shared' && !canSee(row, member))) throw new NotFoundError('File', fileId);
      await tx.query(`UPDATE ats_room_files SET status = 'removed', storage_key = NULL, removed_at = now(), removed_by = $2 WHERE id = $1`, [fileId, member.userId]);
      if (row.messageId) await tx.query(`UPDATE ats_room_messages SET file = file || '{"removed":true}'::jsonb WHERE id = $1 AND file IS NOT NULL`, [row.messageId]);
      if (row.storageKey) await this.purge.enqueue(tx, [row.storageKey], 'room file removed');
      if (row.status === 'shared') {
        await audit(tx, {
          workspaceId: member.workspaceId,
          actor: member.role === 'candidate' ? { type: 'candidate', id: member.candidateId } : { type: 'user', id: member.userId },
          entity: 'interview',
          entityId: member.interviewId,
          action: 'room_file_removed',
          data: { fileId, fileName: row.fileName },
        });
      }
      return { messageId: row.messageId, channel: row.channel };
    });
  }

  /** Purges uploads that were never shared. */
  async purgeStaged(): Promise<{ purged: number }> {
    return this.sql.run(async (tx) => {
      const rows = await tx.query<{ storageKey: string | null }>(
        `DELETE FROM ats_room_files WHERE id IN (
           SELECT id FROM ats_room_files WHERE status = 'staged' AND created_at < now() - make_interval(mins => $1) ORDER BY created_at LIMIT 200 FOR UPDATE SKIP LOCKED)
         RETURNING storage_key AS "storageKey"`,
        [STAGED_TTL_MINUTES],
      );
      await this.purge.enqueue(tx, rows.map((r) => r.storageKey ?? ''), 'room upload never shared');
      return { purged: rows.length };
    });
  }

  private async find(tx: SqlExecutor, member: RoomMember, fileId: string): Promise<FileRow | undefined> {
    const [row] = await tx.query<FileRow>(`SELECT ${FILE_SELECT} FROM ats_room_files WHERE id = $1 AND interview_id = $2`, [fileId, member.interviewId]);
    return row;
  }

  private async lock(tx: SqlExecutor, member: RoomMember, fileId: string): Promise<FileRow | undefined> {
    const [row] = await tx.query<FileRow>(`SELECT ${FILE_SELECT} FROM ats_room_files WHERE id = $1 AND interview_id = $2 FOR UPDATE`, [fileId, member.interviewId]);
    return row;
  }
}
