import type { Readable } from 'node:stream';

import type { Request, RequestHandler, Response } from 'express';
import { z } from 'zod';

import { idParam, parse, workspaceParam } from '../../controllers/people/leave-parse.js';
import { actorOf } from '../../http/actor.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import type { Actor } from '../../types/actor.js';

export { parse };

export type RouteKit = {
  gate: (slug: string, level: number) => RequestHandler;
  actor: (req: Request) => Actor;
  ws: (req: Request) => string;
  id: (req: Request, name?: string) => string;
};

export function routeKit(permit: RequirePermissionFactory): RouteKit {
  return {
    gate: (slug, level) => permit.require(slug, level).handler,
    actor: actorOf,
    ws: workspaceParam,
    id: idParam,
  };
}

export const reasonBody = z.object({ reason: z.string().trim().min(3).max(1000) });
export const optionalReasonBody = z.object({ reason: z.string().trim().max(1000).nullable().optional() });
export const pageQuery = z.object({
  status: z.string().trim().max(40).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
  /** Comma-separated statuses, for tabs that cover more than one status. */
  statuses: z.string().trim().max(200).optional(),
});

function safeName(name: string): string {
  return name.replace(/[^\w.\- ]+/g, '_').slice(0, 150) || 'download';
}

/** Sends a generated document (PDF, spreadsheet, image). Generated files are never cached. */
export function sendBuffer(res: Response, body: Buffer | string, contentType: string, fileName: string | null, inline = true): void {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (fileName) res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName(fileName)}"`);
  res.send(body);
}

/** Streams a stored upload. Always served as an attachment so uploaded HTML/SVG can never execute in the app origin. */
export function sendStream(res: Response, file: { stream: Readable; contentType: string; fileName: string }): void {
  res.setHeader('Content-Type', file.contentType || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const inline = /^(application\/pdf|image\/(png|jpeg|webp))$/.test(file.contentType);
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName(file.fileName)}"`);
  file.stream.pipe(res);
}

export function clientMeta(req: Request): { ip: string | null; userAgent: string | null } {
  return { ip: req.ip ?? null, userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 500) : null };
}
