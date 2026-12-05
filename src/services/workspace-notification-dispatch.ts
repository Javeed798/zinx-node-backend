import type { Logger } from '../common/logger.js';
import type { Mailer } from '../ports/mailer.port.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { NotificationEventKey } from './workspace-settings.types.js';
import type { WorkspaceSettingsReader } from './workspace-settings-reader.js';
import { PeopleNotifier } from './people/people-notifier.js';

export type WorkspaceNotice = {
  workspaceId: string;
  event: NotificationEventKey;
  userId: string;
  title: string;
  body?: string;
  actorId?: string | null;
  actionUrl?: string | null;
  metadata?: Record<string, unknown> | null;
};

export class WorkspaceNotificationDispatch {
  constructor(
    private readonly reader: WorkspaceSettingsReader,
    private readonly notifier: PeopleNotifier,
    private readonly mailer: Mailer,
    private readonly logger: Logger,
  ) {}

  async emit(tx: SqlExecutor, notice: WorkspaceNotice): Promise<void> {
    const profile = await this.reader.profileForWorkspace(notice.workspaceId);
    if (!profile.communication.workspaceNotifications) {
      return;
    }

    const rule = profile.communication.notificationRules.find(
      (row) => row.event === notice.event && row.enabled,
    );
    if (rule === undefined) {
      return;
    }

    if (rule.channels.includes('in_app')) {
      await this.notifier.notify(tx, {
        userId: notice.userId,
        workspaceId: notice.workspaceId,
        title: notice.title,
        body: notice.body,
        kind: notice.event,
        actionUrl: notice.actionUrl,
        metadata: notice.metadata,
        actorId: notice.actorId,
      });
    }

    if (
      rule.channels.includes('slack') &&
      profile.communication.slack.enabled &&
      profile.communication.slack.webhookUrl !== null
    ) {
      void this.postSlack(profile.communication.slack.webhookUrl, notice);
    }

    if (rule.channels.includes('email')) {
      const rows = await tx.query<{ email: string }>(
        `SELECT email FROM core_users WHERE id = $1 AND deleted_at IS NULL`,
        [notice.userId],
      );
      const email = rows[0]?.email;
      if (email !== undefined) {
        void this.mailer
          .send({
            to: email,
            subject: notice.title,
            text: notice.body ?? notice.title,
          })
          .catch((error) => {
            this.logger.warn(
              { err: error instanceof Error ? error.message : String(error), event: notice.event },
              'email notification failed',
            );
          });
      }
    }
  }

  private async postSlack(webhookUrl: string, notice: WorkspaceNotice): Promise<void> {
    try {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: `*${notice.title}*\n${notice.body ?? ''}`,
        }),
      });
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), event: notice.event },
        'slack notification failed',
      );
    }
  }
}
