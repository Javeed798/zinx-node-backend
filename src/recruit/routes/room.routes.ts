import express, { type RequestHandler, Router } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { parseUuidParam } from '../../http/request-params.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import { RECRUIT_SLUGS } from '../common.js';
import type { PeopleFileStore } from '../../services/people/file-store.js';
import type { RoomFilesService } from '../room/room-files.service.js';
import type { InterviewRoomService, RoomMember } from '../room/room.service.js';

const noteBody = z.object({ body: z.string().max(100_000) });
const completeBody = z.object({ durationSeconds: z.number().int().min(0).max(86_400).nullable().optional() });

type RoomFileRoutes = { service: RoomFilesService; upload: PeopleFileStore['single']; uploadLimit?: RequestHandler };

/**
 * Serves a shared file. Always a download except raster images (for previews), never sniffed,
 * and sandboxed so an uploaded document cannot run script on the API origin.
 */
async function sendRoomFile(files: RoomFilesService, member: RoomMember, fileId: string, req: express.Request, res: express.Response) {
  const file = await files.open(member, fileId);
  const disposition = file.inline && req.query.inline === '1' ? 'inline' : 'attachment';
  const ascii = file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Length', String(file.sizeBytes));
  res.setHeader('Content-Disposition', `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cache-Control', 'private, no-store');
  file.stream.pipe(res);
}

/** File routes shared by staff and candidates; `member` resolves who is asking. */
function mountRoomFiles(r: Router, prefix: string, f: RoomFileRoutes, member: (req: express.Request) => Promise<RoomMember>, guard: RequestHandler[] = []) {
  const limited = f.uploadLimit ? [f.uploadLimit] : [];
  r.get(`${prefix}/files`, ...guard, async (req, res) => {
    res.json({ items: await f.service.list(await member(req)) });
  });
  r.post(`${prefix}/files`, ...guard, ...limited, f.upload, async (req, res) => {
    res.status(201).json(await f.service.stage(await member(req), req.file));
  });
  r.get(`${prefix}/files/:fileId`, ...guard, async (req, res) => {
    await sendRoomFile(f.service, await member(req), parseUuidParam(req.params.fileId), req, res);
  });
  r.delete(`${prefix}/files/:fileId`, ...guard, async (req, res) => {
    res.json(await f.service.remove(await member(req), parseUuidParam(req.params.fileId)));
  });
}

export function createRoomRouter(deps: { permit: RequirePermissionFactory; room: InterviewRoomService; files?: RoomFileRoutes }): Router {
  const r = Router({ mergeParams: true });
  const read = deps.permit.require(RECRUIT_SLUGS.interviews, AccessLevel.READ).handler;
  const remove = deps.permit.require(RECRUIT_SLUGS.interviews, AccessLevel.DELETE).handler;
  const { room } = deps;
  const base = '/recruit';
  const staff = (req: express.Request) => room.resolve({ kind: 'staff', actor: actorOf(req) }, idParam(req));

  r.get(`${base}/interviews/:id/room`, read, async (req, res) => {
    const member = await staff(req);
    res.json(await room.info(member));
  });
  r.get(`${base}/interviews/:id/notes`, read, async (req, res) => {
    res.json(await room.note(await staff(req)));
  });
  r.put(`${base}/interviews/:id/notes`, read, async (req, res) => {
    res.json(await room.saveNote(await staff(req), parse(noteBody, req.body).body));
  });
  r.get(`${base}/interviews/:id/messages`, read, async (req, res) => {
    const member = await staff(req);
    res.json({ items: await room.messages(member.interviewId, member.role) });
  });
  r.get(`${base}/interviews/:id/code`, read, async (req, res) => {
    res.json(await room.codeHistory(await staff(req)));
  });
  r.get(`${base}/interviews/:id/recordings`, read, async (req, res) => {
    res.json({ items: await room.listRecordings(actorOf(req), workspaceParam(req), idParam(req)) });
  });
  r.put(
    `${base}/recordings/:id/chunks/:index`,
    read,
    express.raw({ type: () => true, limit: '16mb' }),
    async (req, res) => {
      const index = Number(req.params.index);
      if (!Number.isInteger(index)) throw new ValidationError({ index: 'Invalid chunk index' });
      res.json(await room.uploadChunk(actorOf(req), workspaceParam(req), idParam(req), index, req.body as Buffer, String(req.headers['x-recording-mime'] ?? 'video/webm')));
    },
  );
  r.post(`${base}/recordings/:id/complete`, read, async (req, res) => {
    res.json(await room.completeRecording(actorOf(req), workspaceParam(req), idParam(req), parse(completeBody, req.body ?? {}).durationSeconds ?? null));
  });
  r.get(`${base}/recordings/:id/file`, read, async (req, res) => {
    const file = await room.openRecording(actorOf(req), workspaceParam(req), parseUuidParam(req.params.id));
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${file.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    file.stream.pipe(res);
  });
  r.delete(`${base}/recordings/:id`, remove, async (req, res) => {
    res.json(await room.deleteRecording(actorOf(req), workspaceParam(req), idParam(req)));
  });
  if (deps.files) mountRoomFiles(r, `${base}/interviews/:id/room`, deps.files, staff, [read]);
  return r;
}

/** Candidate pre-join check (`/api/v1/careers/interview-room/:id?t=`), used by the lobby before connecting the socket. */
export function createRoomPublicRouter(deps: { room: InterviewRoomService; files?: RoomFileRoutes }): Router {
  const r = Router();
  // The room link token: a header for API calls, `?t=` for plain download links.
  const candidate = (req: express.Request) => {
    const header = req.headers['x-room-token'];
    const token = typeof header === 'string' && header ? header : typeof req.query.t === 'string' ? req.query.t : '';
    return deps.room.resolve({ kind: 'candidate', token }, parseUuidParam(req.params.id));
  };
  r.get('/interview-room/:id', async (req, res) => {
    res.json(await deps.room.info(await candidate(req)));
  });
  if (deps.files) mountRoomFiles(r, '/interview-room/:id', deps.files, candidate);
  return r;
}
