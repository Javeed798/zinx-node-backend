import type { Request, Response } from 'express';
import { z } from 'zod';

import { ValidationError } from '../../errors/validation-error.js';
import { actorOf } from '../../http/actor.js';
import { readPage } from '../../http/page.js';
import { parseUuidParam } from '../../http/request-params.js';
import { zodDetails } from '../../http/zod-details.js';
import type { NotificationService } from '../../services/people/notification.service.js';
import { BaseController } from '../base.controller.js';

const listQuerySchema = z.object({
  unread: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  kind: z.string().trim().max(60).optional(),
});

const HEARTBEAT_MS = 25_000;

export class NotificationController extends BaseController {
  constructor(private readonly notifications: NotificationService) {
    super();
  }

  private ws(req: Request): string {
    return parseUuidParam(req.params.workspaceId, 'workspaceId');
  }

  list = async (req: Request, res: Response): Promise<void> => {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(zodDetails(parsed.error));
    this.ok(res, await this.notifications.list(actorOf(req), this.ws(req), parsed.data, readPage(req.query)));
  };

  unreadCount = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.notifications.unreadCount(actorOf(req), this.ws(req)));
  };

  markRead = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.notifications.markRead(actorOf(req), this.ws(req), parseUuidParam(req.params.notificationId, 'notificationId')));
  };

  markAllRead = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.notifications.markAllRead(actorOf(req), this.ws(req)));
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.notifications.remove(actorOf(req), this.ws(req), parseUuidParam(req.params.notificationId, 'notificationId'));
    this.noContent(res);
  };

  clearRead = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.notifications.clearRead(actorOf(req), this.ws(req)));
  };

  /** Server-sent events: a bare "changed" ping — the client refetches the list/count. */
  stream = async (req: Request, res: Response): Promise<void> => {
    const unsubscribe = await this.notifications.subscribe(actorOf(req), this.ws(req), () => {
      res.write('event: changed\ndata: {}\n\n');
    });
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 5000\nevent: ready\ndata: {}\n\n');

    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  };
}
