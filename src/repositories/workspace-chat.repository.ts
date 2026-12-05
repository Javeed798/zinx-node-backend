import { IsNull } from 'typeorm';

import { orm } from '../database/orm.js';
import { MemberRecord } from '../persistence/member.record.js';
import { TeamMemberRecord } from '../persistence/team-member.record.js';
import { TeamRecord } from '../persistence/team.record.js';
import { WorkspaceChatChannelMemberRecord } from '../persistence/workspace-chat-channel-member.record.js';
import { WorkspaceChatChannelRecord } from '../persistence/workspace-chat-channel.record.js';
import { WorkspaceChatDraftRecord } from '../persistence/workspace-chat-draft.record.js';
import { WorkspaceChatMessageRecord } from '../persistence/workspace-chat-message.record.js';
import { WorkspaceChatSavedMessageRecord } from '../persistence/workspace-chat-saved-message.record.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';

function userJson(alias: string): string {
  return `json_build_object(
    'id', ${alias}.id,
    'name', NULLIF(btrim(concat_ws(' ', ${alias}.first_name, ${alias}.last_name)), ''),
    'image', NULL
  )`;
}

export type ChatChannelRow = {
  id: string;
  type: 'CHANNEL' | 'DIRECT';
  name: string;
  slug: string;
  topic: string | null;
  isPrivate: boolean;
  teamId: string | null;
  teamName: string | null;
  lastActivityAt: string;
  pinned: boolean;
  muted: boolean;
  lastReadAt: string | null;
  lastMessage: {
    id: string;
    content: string;
    createdAt: string;
    author: { id: string; name: string | null; image: string | null };
  } | null;
  unreadApprox: number;
};

export class WorkspaceChatRepository {
  async isWorkspaceMember(tx: SqlExecutor, workspaceId: string, userId: string): Promise<boolean> {
    // const rows = await tx.query<{ ok: number }>(
    //   `SELECT 1 AS ok FROM core_members
    //     WHERE workspace_id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    //   [workspaceId, userId],
    // );
    return orm().exists(MemberRecord, {
      where: { workspaceId, userId, deletedAt: IsNull() },
    });
  }

  async memberRole(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
  ): Promise<{ memberRole: string | null; isOrgAdmin: boolean }> {
    const rows = await tx.query<{ memberRole: string | null; isOrgAdmin: boolean }>(
      `SELECT m.role AS "memberRole", false AS "isOrgAdmin"
         FROM core_members m
        WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.deleted_at IS NULL`,
      [workspaceId, userId],
    );
    return rows[0] ?? { memberRole: null, isOrgAdmin: false };
  }

  async isChannelMember(
    tx: SqlExecutor,
    workspaceId: string,
    channelId: string,
    userId: string,
  ): Promise<boolean> {
    const rows = await tx.query<{ ok: number }>(
      `SELECT 1 AS ok
         FROM workspace_chat_channels c
         JOIN workspace_chat_channel_members m ON m.channel_id = c.id
        WHERE c.id = $1 AND c.workspace_id = $2 AND m.user_id = $3 AND c.is_archived = false`,
      [channelId, workspaceId, userId],
    );
    return rows.length > 0;
  }

  async channelAudience(
    tx: SqlExecutor,
    channelId: string,
  ): Promise<{ type: 'CHANNEL' | 'DIRECT'; name: string; members: { userId: string; muted: boolean }[] } | null> {
    // const channels = await tx.query<{ type: 'CHANNEL' | 'DIRECT'; name: string }>(
    //   `SELECT type, name FROM workspace_chat_channels WHERE id = $1 AND is_archived = false`,
    //   [channelId],
    // );
    const channel = await orm().findOne(WorkspaceChatChannelRecord, {
      where: { id: channelId, isArchived: false },
    });
    if (channel === null) return null;
    // const members = await tx.query<{ userId: string; muted: boolean }>(
    //   `SELECT user_id AS "userId", muted FROM workspace_chat_channel_members WHERE channel_id = $1`,
    //   [channelId],
    // );
    const members = await orm().find(WorkspaceChatChannelMemberRecord, {
      where: { channelId },
    });
    return {
      type: channel.type as 'CHANNEL' | 'DIRECT',
      name: channel.name,
      members: members.map((member) => ({ userId: member.userId, muted: member.muted })),
    };
  }

  async displayName(tx: SqlExecutor, userId: string): Promise<string | null> {
    const rows = await tx.query<{ name: string | null }>(
      `SELECT NULLIF(btrim(concat_ws(' ', first_name, last_name)), '') AS name
         FROM core_users WHERE id = $1 AND deleted_at IS NULL`,
      [userId],
    );
    return rows[0]?.name ?? null;
  }

  async listWorkspaceMemberIds(tx: SqlExecutor, workspaceId: string): Promise<string[]> {
    // const rows = await tx.query<{ userId: string }>(
    //   `SELECT user_id AS "userId" FROM core_members
    //     WHERE workspace_id = $1 AND deleted_at IS NULL`,
    //   [workspaceId],
    // );
    const rows = await orm().find(MemberRecord, {
      where: { workspaceId, deletedAt: IsNull() },
    });
    return rows.map((r) => r.userId);
  }

  async countChannels(tx: SqlExecutor, workspaceId: string): Promise<number> {
    // const rows = await tx.query<{ n: string }>(
    //   `SELECT count(*)::text AS n FROM workspace_chat_channels WHERE workspace_id = $1`,
    //   [workspaceId],
    // );
    return orm().count(WorkspaceChatChannelRecord, { where: { workspaceId } });
  }

  async insertGeneralChannel(
    tx: SqlExecutor,
    workspaceId: string,
    channelId: string,
    createdById: string,
    memberUserIds: string[],
  ): Promise<void> {
    await tx.query(
      `INSERT INTO workspace_chat_channels
         (id, workspace_id, type, name, slug, topic, created_by_id)
       VALUES ($1, $2, 'CHANNEL', 'General', 'general', 'Workspace-wide conversation', $3)`,
      [channelId, workspaceId, createdById],
    );
    for (const userId of memberUserIds) {
      await tx.query(
        `INSERT INTO workspace_chat_channel_members (id, channel_id, user_id, role)
         VALUES (gen_random_uuid(), $1, $2, $3)`,
        [channelId, userId, userId === createdById ? 'ADMIN' : 'MEMBER'],
      );
    }
  }

  async listChannelsForUser(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
  ): Promise<Omit<ChatChannelRow, 'unreadApprox'>[]> {
    const rows = await tx.query<{
      id: string;
      type: 'CHANNEL' | 'DIRECT';
      name: string;
      slug: string;
      topic: string | null;
      isPrivate: boolean;
      teamId: string | null;
      teamName: string | null;
      lastActivityAt: string;
      pinned: boolean;
      muted: boolean;
      lastReadAt: string | null;
      lastMsgId: string | null;
      lastMsgContent: string | null;
      lastMsgCreatedAt: string | null;
      lastMsgAuthor: { id: string; name: string | null; image: string | null } | null;
    }>(
      `SELECT
         c.id,
         c.type,
         c.name,
         c.slug,
         c.topic,
         c.is_private AS "isPrivate",
         c.team_id AS "teamId",
         t.name AS "teamName",
         c.last_activity_at AS "lastActivityAt",
         cm.pinned,
         cm.muted,
         cm.last_read_at AS "lastReadAt",
         lm.id AS "lastMsgId",
         lm.content AS "lastMsgContent",
         lm.created_at AS "lastMsgCreatedAt",
         CASE WHEN lm.id IS NULL THEN NULL ELSE ${userJson('au')} END AS "lastMsgAuthor"
       FROM workspace_chat_channels c
       JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
       LEFT JOIN wrk_teams t ON t.id = c.team_id
       LEFT JOIN LATERAL (
         SELECT m.id, m.content, m.created_at, m.author_id
           FROM workspace_chat_messages m
          WHERE m.channel_id = c.id AND m.deleted_at IS NULL AND m.parent_id IS NULL
          ORDER BY m.created_at DESC
          LIMIT 1
       ) lm ON true
       LEFT JOIN core_users au ON au.id = lm.author_id
      WHERE c.workspace_id = $1 AND c.is_archived = false
      ORDER BY cm.pinned DESC, c.last_activity_at DESC`,
      [workspaceId, userId],
    );

    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      name: r.name,
      slug: r.slug,
      topic: r.topic,
      isPrivate: r.isPrivate,
      teamId: r.teamId,
      teamName: r.teamName,
      lastActivityAt: r.lastActivityAt,
      pinned: r.pinned,
      muted: r.muted,
      lastReadAt: r.lastReadAt,
      lastMessage:
        r.lastMsgId && r.lastMsgCreatedAt
          ? {
              id: r.lastMsgId,
              content: r.lastMsgContent ?? '',
              createdAt: r.lastMsgCreatedAt,
              author: r.lastMsgAuthor ?? { id: '', name: null, image: null },
            }
          : null,
    }));
  }

  async countUnread(
    tx: SqlExecutor,
    channelId: string,
    userId: string,
    since: Date,
  ): Promise<number> {
    const rows = await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n
         FROM workspace_chat_messages
        WHERE channel_id = $1
          AND deleted_at IS NULL
          AND parent_id IS NULL
          AND created_at > $2
          AND author_id <> $3`,
      [channelId, since.toISOString(), userId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async slugExists(tx: SqlExecutor, workspaceId: string, slug: string): Promise<boolean> {
    // const rows = await tx.query<{ ok: number }>(
    //   `SELECT 1 AS ok FROM workspace_chat_channels WHERE workspace_id = $1 AND slug = $2`,
    //   [workspaceId, slug],
    // );
    return orm().exists(WorkspaceChatChannelRecord, { where: { workspaceId, slug } });
  }

  async findChannelBySlug(
    tx: SqlExecutor,
    workspaceId: string,
    slug: string,
  ): Promise<{ id: string; slug: string; type: string } | null> {
    // const rows = await tx.query<{ id: string; slug: string; type: string }>(
    //   `SELECT id, slug, type FROM workspace_chat_channels
    //     WHERE workspace_id = $1 AND slug = $2`,
    //   [workspaceId, slug],
    // );
    const row = await orm().findOne(WorkspaceChatChannelRecord, {
      where: { workspaceId, slug },
    });
    if (row === null) return null;
    return { id: row.id, slug: row.slug, type: row.type };
  }

  async createChannel(
    tx: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      type: 'CHANNEL' | 'DIRECT';
      name: string;
      slug: string;
      topic: string | null;
      createdById: string;
      isPrivate?: boolean;
      teamId?: string | null;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO workspace_chat_channels
         (id, workspace_id, type, name, slug, topic, created_by_id, is_private, team_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        row.id,
        row.workspaceId,
        row.type,
        row.name,
        row.slug,
        row.topic,
        row.createdById,
        row.isPrivate ?? false,
        row.teamId ?? null,
      ],
    );
  }

  async teamInWorkspace(tx: SqlExecutor, workspaceId: string, teamId: string): Promise<boolean> {
    // const rows = await tx.query<{ ok: number }>(
    //   `SELECT 1 AS ok FROM wrk_teams WHERE id = $1 AND workspace_id = $2`,
    //   [teamId, workspaceId],
    // );
    return orm().exists(TeamRecord, { where: { id: teamId, workspaceId } });
  }

  async listTeamMemberUserIds(tx: SqlExecutor, teamId: string): Promise<string[]> {
    // const rows = await tx.query<{ userId: string }>(
    //   `SELECT user_id AS "userId" FROM wrk_team_members WHERE team_id = $1`,
    //   [teamId],
    // );
    const rows = await orm().find(TeamMemberRecord, { where: { teamId } });
    return rows.map((r) => r.userId);
  }

  async patchChannel(
    tx: SqlExecutor,
    workspaceId: string,
    channelId: string,
    patch: { topic?: string | null; isArchived?: boolean },
  ): Promise<boolean> {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [workspaceId, channelId];
    if (patch.topic !== undefined) {
      params.push(patch.topic);
      sets.push(`topic = $${params.length}`);
    }
    if (patch.isArchived !== undefined) {
      params.push(patch.isArchived);
      sets.push(`is_archived = $${params.length}`);
    }
    const rows = await tx.query<{ id: string }>(
      `UPDATE workspace_chat_channels SET ${sets.join(', ')}
        WHERE workspace_id = $1 AND id = $2
        RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async channelAdmin(
    tx: SqlExecutor,
    channelId: string,
    userId: string,
  ): Promise<boolean> {
    // const rows = await tx.query<{ ok: number }>(
    //   `SELECT 1 AS ok FROM workspace_chat_channel_members
    //     WHERE channel_id = $1 AND user_id = $2 AND role = 'ADMIN'`,
    //   [channelId, userId],
    // );
    return orm().exists(WorkspaceChatChannelMemberRecord, {
      where: { channelId, userId, role: 'ADMIN' },
    });
  }

  async addChannelMember(
    tx: SqlExecutor,
    channelId: string,
    userId: string,
    role: 'MEMBER' | 'ADMIN',
  ): Promise<void> {
    await tx.query(
      `INSERT INTO workspace_chat_channel_members (id, channel_id, user_id, role)
       VALUES (gen_random_uuid(), $1, $2, $3)
       ON CONFLICT (channel_id, user_id) DO NOTHING`,
      [channelId, userId, role],
    );
  }

  async getChannelMeta(
    tx: SqlExecutor,
    workspaceId: string,
    channelId: string,
  ): Promise<{ type: string; isPrivate: boolean } | null> {
    // const rows = await tx.query<{ type: string; isPrivate: boolean }>(
    //   `SELECT type, is_private AS "isPrivate"
    //      FROM workspace_chat_channels
    //     WHERE workspace_id = $1 AND id = $2`,
    //   [workspaceId, channelId],
    // );
    const row = await orm().findOne(WorkspaceChatChannelRecord, {
      where: { workspaceId, id: channelId },
    });
    if (row === null) return null;
    return { type: row.type, isPrivate: row.isPrivate };
  }

  async listChannelMembers(
    tx: SqlExecutor,
    channelId: string,
  ): Promise<{ userId: string; role: string; name: string | null; email: string }[]> {
    return tx.query(
      `SELECT cm.user_id AS "userId",
              cm.role,
              NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS name,
              u.email
         FROM workspace_chat_channel_members cm
         JOIN core_users u ON u.id = cm.user_id AND u.deleted_at IS NULL
        WHERE cm.channel_id = $1
        ORDER BY cm.role DESC, u.first_name, u.last_name`,
      [channelId],
    );
  }

  async removeChannelMember(tx: SqlExecutor, channelId: string, userId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `DELETE FROM workspace_chat_channel_members
        WHERE channel_id = $1 AND user_id = $2
        RETURNING id`,
      [channelId, userId],
    );
    return rows.length > 0;
  }

  async countChannelAdmins(tx: SqlExecutor, channelId: string): Promise<number> {
    // const rows = await tx.query<{ n: string }>(
    //   `SELECT count(*)::text AS n FROM workspace_chat_channel_members
    //     WHERE channel_id = $1 AND role = 'ADMIN'`,
    //   [channelId],
    // );
    return orm().count(WorkspaceChatChannelMemberRecord, {
      where: { channelId, role: 'ADMIN' },
    });
  }

  async touchChannelActivity(tx: SqlExecutor, channelId: string): Promise<void> {
    await tx.query(
      `UPDATE workspace_chat_channels SET last_activity_at = now(), updated_at = now() WHERE id = $1`,
      [channelId],
    );
  }

  async markRead(
    tx: SqlExecutor,
    channelId: string,
    userId: string,
    messageId: string | null,
  ): Promise<void> {
    await tx.query(
      `UPDATE workspace_chat_channel_members
          SET last_read_at = now(), last_read_message_id = COALESCE($3, last_read_message_id)
        WHERE channel_id = $1 AND user_id = $2`,
      [channelId, userId, messageId],
    );
  }

  async listMessages(
    tx: SqlExecutor,
    channelId: string,
    opts: {
      limit: number;
      cursor: string | null;
      threadRootId: string | null;
      contentType: string | null;
    },
  ): Promise<{ id: string; createdAt: string }[]> {
    if (opts.threadRootId) {
      return tx.query(
        `SELECT id, created_at AS "createdAt"
           FROM workspace_chat_messages
          WHERE channel_id = $1 AND deleted_at IS NULL
            AND (id = $2 OR thread_root_id = $2)
          ORDER BY created_at ASC`,
        [channelId, opts.threadRootId],
      );
    }

    const params: unknown[] = [channelId];
    let cursorSql = '';
    if (opts.cursor) {
      params.push(opts.cursor);
      cursorSql = `AND created_at < (SELECT created_at FROM workspace_chat_messages WHERE id = $${params.length})`;
    }
    let typeSql = '';
    if (opts.contentType) {
      params.push(opts.contentType);
      typeSql = `AND content_type = $${params.length}`;
    }
    params.push(opts.limit);

    return tx.query(
      `SELECT id, created_at AS "createdAt"
         FROM workspace_chat_messages
        WHERE channel_id = $1 AND deleted_at IS NULL AND parent_id IS NULL
          ${cursorSql}
          ${typeSql}
        ORDER BY created_at DESC
        LIMIT $${params.length}`,
      params,
    );
  }

  async loadMessagesByIds(tx: SqlExecutor, messageIds: string[]): Promise<Record<string, unknown>[]> {
    if (messageIds.length === 0) return [];
    const rows = await tx.query<Record<string, unknown>>(
      `SELECT
         m.id,
         m.channel_id AS "channelId",
         m.author_id AS "authorId",
         m.content,
         m.content_type AS "contentType",
         m.title,
         m.metadata,
         m.parent_id AS "parentId",
         m.thread_root_id AS "threadRootId",
         m.last_reply_at AS "lastReplyAt",
         m.edited_at AS "editedAt",
         m.deleted_at AS "deletedAt",
         m.created_at AS "createdAt",
         ${userJson('u')} AS author,
         (SELECT count(*)::int FROM workspace_chat_messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL) AS "replyCount"
       FROM workspace_chat_messages m
       JOIN core_users u ON u.id = m.author_id
      WHERE m.id = ANY($1::uuid[])
      ORDER BY array_position($1::uuid[], m.id)`,
      [messageIds],
    );
    return rows;
  }

  async loadReactionsForMessages(
    tx: SqlExecutor,
    messageIds: string[],
  ): Promise<Map<string, { emoji: string; count: number; userIds: string[] }[]>> {
    const out = new Map<string, { emoji: string; count: number; userIds: string[] }[]>();
    if (messageIds.length === 0) return out;
    const rows = await tx.query<{ messageId: string; emoji: string; userId: string }>(
      `SELECT message_id AS "messageId", emoji, user_id AS "userId"
         FROM workspace_chat_message_reactions
        WHERE message_id = ANY($1::uuid[])`,
      [messageIds],
    );
    const byMsg = new Map<string, Map<string, { emoji: string; count: number; userIds: string[] }>>();
    for (const r of rows) {
      let emojis = byMsg.get(r.messageId);
      if (!emojis) {
        emojis = new Map();
        byMsg.set(r.messageId, emojis);
      }
      const cur = emojis.get(r.emoji) ?? { emoji: r.emoji, count: 0, userIds: [] as string[] };
      cur.count += 1;
      cur.userIds.push(r.userId);
      emojis.set(r.emoji, cur);
    }
    for (const [msgId, emojis] of byMsg) {
      out.set(msgId, [...emojis.values()]);
    }
    return out;
  }

  async loadMentionsForMessages(
    tx: SqlExecutor,
    messageIds: string[],
  ): Promise<Map<string, { userId: string; user: { id: string; name: string | null; image: string | null } }[]>> {
    const out = new Map<
      string,
      { userId: string; user: { id: string; name: string | null; image: string | null } }[]
    >();
    if (messageIds.length === 0) return out;
    const rows = await tx.query<{
      messageId: string;
      userId: string;
      user: { id: string; name: string | null; image: string | null };
    }>(
      `SELECT
         mn.message_id AS "messageId",
         mn.user_id AS "userId",
         ${userJson('u')} AS user
       FROM workspace_chat_message_mentions mn
       JOIN core_users u ON u.id = mn.user_id
      WHERE mn.message_id = ANY($1::uuid[])`,
      [messageIds],
    );
    for (const r of rows) {
      const list = out.get(r.messageId) ?? [];
      list.push({ userId: r.userId, user: r.user });
      out.set(r.messageId, list);
    }
    return out;
  }

  async loadLinksForMessages(
    tx: SqlExecutor,
    messageIds: string[],
  ): Promise<
    Map<string, { entityType: string; entityId: string; label: string | null; projectId?: string | null }[]>
  > {
    const out = new Map<
      string,
      { entityType: string; entityId: string; label: string | null; projectId?: string | null }[]
    >();
    if (messageIds.length === 0) return out;
    const rows = await tx.query<{
      messageId: string;
      entityType: string;
      entityId: string;
      label: string | null;
    }>(
      `SELECT message_id AS "messageId", entity_type AS "entityType", entity_id AS "entityId", label
         FROM workspace_chat_message_links
        WHERE message_id = ANY($1::uuid[])`,
      [messageIds],
    );
    const taskIds = new Set<string>();
    for (const r of rows) {
      if (r.entityType === 'TASK') taskIds.add(r.entityId);
    }
    const projectByTask = new Map<string, string | null>();
    if (taskIds.size > 0) {
      const tasks = await tx.query<{ id: string; projectId: string | null }>(
        `SELECT id, project_id AS "projectId" FROM prj_tasks WHERE id = ANY($1::uuid[])`,
        [[...taskIds]],
      );
      for (const t of tasks) projectByTask.set(t.id, t.projectId);
    }
    for (const r of rows) {
      const list = out.get(r.messageId) ?? [];
      list.push({
        entityType: r.entityType,
        entityId: r.entityId,
        label: r.label,
        projectId: r.entityType === 'TASK' ? (projectByTask.get(r.entityId) ?? null) : undefined,
      });
      out.set(r.messageId, list);
    }
    return out;
  }

  async insertMessage(
    tx: SqlExecutor,
    row: {
      id: string;
      channelId: string;
      authorId: string;
      content: string;
      contentType: string;
      title: string | null;
      metadata: unknown;
      parentId: string | null;
      threadRootId: string | null;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO workspace_chat_messages
         (id, channel_id, author_id, content, content_type, title, metadata, parent_id, thread_root_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        row.id,
        row.channelId,
        row.authorId,
        row.content,
        row.contentType,
        row.title,
        row.metadata == null ? null : JSON.stringify(row.metadata),
        row.parentId,
        row.threadRootId,
      ],
    );
  }

  async updateThreadRootLastReply(tx: SqlExecutor, threadRootId: string): Promise<void> {
    await tx.query(
      `UPDATE workspace_chat_messages SET last_reply_at = now() WHERE id = $1`,
      [threadRootId],
    );
  }

  async insertMentions(tx: SqlExecutor, messageId: string, userIds: string[]): Promise<void> {
    for (const userId of userIds) {
      await tx.query(
        `INSERT INTO workspace_chat_message_mentions (id, message_id, user_id)
         VALUES (gen_random_uuid(), $1, $2) ON CONFLICT (message_id, user_id) DO NOTHING`,
        [messageId, userId],
      );
    }
  }

  async insertLinks(
    tx: SqlExecutor,
    messageId: string,
    links: { entityType: string; entityId: string; label: string }[],
  ): Promise<void> {
    for (const link of links) {
      await tx.query(
        `INSERT INTO workspace_chat_message_links (id, message_id, entity_type, entity_id, label)
         VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
        [messageId, link.entityType, link.entityId, link.label],
      );
    }
  }

  async getParentMessage(
    tx: SqlExecutor,
    channelId: string,
    parentId: string,
  ): Promise<{ id: string; threadRootId: string | null; parentId: string | null } | null> {
    // const rows = await tx.query<{ id: string; threadRootId: string | null; parentId: string | null }>(
    //   `SELECT id, thread_root_id AS "threadRootId", parent_id AS "parentId"
    //      FROM workspace_chat_messages
    //     WHERE id = $1 AND channel_id = $2 AND deleted_at IS NULL`,
    //   [parentId, channelId],
    // );
    const row = await orm().findOne(WorkspaceChatMessageRecord, {
      where: { id: parentId, channelId, deletedAt: IsNull() },
    });
    if (row === null) return null;
    return { id: row.id, threadRootId: row.threadRootId, parentId: row.parentId };
  }

  async toggleReaction(
    tx: SqlExecutor,
    messageId: string,
    userId: string,
    emoji: string,
  ): Promise<'added' | 'removed'> {
    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM workspace_chat_message_reactions
        WHERE message_id = $1 AND user_id = $2 AND emoji = $3`,
      [messageId, userId, emoji],
    );
    if (existing.length > 0) {
      await tx.query(
        `DELETE FROM workspace_chat_message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`,
        [messageId, userId, emoji],
      );
      return 'removed';
    }
    await tx.query(
      `INSERT INTO workspace_chat_message_reactions (id, message_id, user_id, emoji)
       VALUES (gen_random_uuid(), $1, $2, $3)`,
      [messageId, userId, emoji],
    );
    return 'added';
  }

  async messageChannel(
    tx: SqlExecutor,
    workspaceId: string,
    messageId: string,
  ): Promise<{ channelId: string; authorId: string } | null> {
    const rows = await tx.query<{ channelId: string; authorId: string }>(
      `SELECT m.channel_id AS "channelId", m.author_id AS "authorId"
         FROM workspace_chat_messages m
         JOIN workspace_chat_channels c ON c.id = m.channel_id
        WHERE m.id = $1 AND c.workspace_id = $2 AND m.deleted_at IS NULL`,
      [messageId, workspaceId],
    );
    return rows[0] ?? null;
  }

  async softDeleteMessage(tx: SqlExecutor, messageId: string, authorId: string): Promise<boolean> {
    const rows = await tx.query<{ id: string; threadRootId: string | null; parentId: string | null }>(
      `UPDATE workspace_chat_messages
          SET deleted_at = now(), content = '[deleted]'
        WHERE id = $1 AND author_id = $2 AND deleted_at IS NULL
        RETURNING id, thread_root_id AS "threadRootId", parent_id AS "parentId"`,
      [messageId, authorId],
    );
    return rows.length > 0;
  }

  async patchMessage(
    tx: SqlExecutor,
    messageId: string,
    authorId: string,
    content: string,
  ): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE workspace_chat_messages
          SET content = $3, edited_at = now()
        WHERE id = $1 AND author_id = $2 AND deleted_at IS NULL
        RETURNING id`,
      [messageId, authorId, content],
    );
    return rows.length > 0;
  }

  async listWorkspaceMembers(
    tx: SqlExecutor,
    workspaceId: string,
  ): Promise<{ id: string; name: string | null; email: string }[]> {
    return tx.query(
      `SELECT u.id,
              NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS name,
              u.email
         FROM core_members m
         JOIN core_users u ON u.id = m.user_id AND u.deleted_at IS NULL
        WHERE m.workspace_id = $1 AND m.deleted_at IS NULL
        ORDER BY u.first_name, u.last_name`,
      [workspaceId],
    );
  }

  async inboxUnreadChannelCount(tx: SqlExecutor, workspaceId: string, userId: string): Promise<number> {
    const rows = await tx.query<{ n: string }>(
      `SELECT count(DISTINCT c.id)::text AS n
         FROM workspace_chat_channels c
         JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
        WHERE c.workspace_id = $1 AND c.is_archived = false
          AND EXISTS (
            SELECT 1 FROM workspace_chat_messages m
             WHERE m.channel_id = c.id
               AND m.deleted_at IS NULL
               AND m.parent_id IS NULL
               AND m.author_id <> $2
               AND m.created_at > COALESCE(cm.last_read_at, '1970-01-01'::timestamptz)
          )`,
      [workspaceId, userId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async loadStorageFilesForChat(
    tx: SqlExecutor,
    workspaceId: string,
    fileIds: string[],
  ): Promise<
    {
      id: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      category: string;
    }[]
  > {
    if (fileIds.length === 0) return [];
    const rows = await tx.query<{
      id: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      category: string;
    }>(
      `SELECT id,
              file_name AS "fileName",
              mime_type AS "mimeType",
              size_bytes AS "sizeBytes",
              category
         FROM storage_files
        WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [workspaceId, fileIds],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    return fileIds.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r));
  }

  async updateMemberPrefs(
    tx: SqlExecutor,
    channelId: string,
    userId: string,
    prefs: { pinned?: boolean; muted?: boolean },
  ): Promise<boolean> {
    const sets: string[] = [];
    const params: unknown[] = [channelId, userId];
    if (prefs.pinned !== undefined) {
      params.push(prefs.pinned);
      sets.push(`pinned = $${params.length}`);
    }
    if (prefs.muted !== undefined) {
      params.push(prefs.muted);
      sets.push(`muted = $${params.length}`);
    }
    if (sets.length === 0) return false;
    const rows = await tx.query<{ id: string }>(
      `UPDATE workspace_chat_channel_members SET ${sets.join(', ')}
        WHERE channel_id = $1 AND user_id = $2
        RETURNING channel_id AS id`,
      params,
    );
    return rows.length > 0;
  }

  async savedIdsForUser(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    messageIds: string[],
  ): Promise<Set<string>> {
    if (messageIds.length === 0) return new Set();
    const rows = await tx.query<{ messageId: string }>(
      `SELECT message_id AS "messageId" FROM workspace_chat_saved_messages
        WHERE workspace_id = $1 AND user_id = $2 AND message_id = ANY($3::uuid[])`,
      [workspaceId, userId, messageIds],
    );
    return new Set(rows.map((r) => r.messageId));
  }

  async upsertSavedMessage(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    messageId: string,
    id: string,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO workspace_chat_saved_messages (id, workspace_id, user_id, message_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, message_id) DO UPDATE SET saved_at = now()`,
      [id, workspaceId, userId, messageId],
    );
  }

  async deleteSavedMessage(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    messageId: string,
  ): Promise<void> {
    await tx.query(
      `DELETE FROM workspace_chat_saved_messages
        WHERE workspace_id = $1 AND user_id = $2 AND message_id = $3`,
      [workspaceId, userId, messageId],
    );
  }

  async listSavedMessageIds(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    limit: number,
  ): Promise<{ messageId: string; savedAt: string }[]> {
    // return tx.query(
    //   `SELECT message_id AS "messageId", saved_at AS "savedAt"
    //      FROM workspace_chat_saved_messages
    //     WHERE workspace_id = $1 AND user_id = $2
    //     ORDER BY saved_at DESC
    //     LIMIT $3`,
    //   [workspaceId, userId, limit],
    // );
    const rows = await orm().find(WorkspaceChatSavedMessageRecord, {
      where: { workspaceId, userId },
      order: { savedAt: 'DESC' },
      take: limit,
    });
    return rows.map(
      (row) => ({ messageId: row.messageId, savedAt: row.savedAt }) as unknown as { messageId: string; savedAt: string },
    );
  }

  async listSavedInbox(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    limit: number,
  ): Promise<
    {
      messageId: string;
      savedAt: string;
      channelId: string;
      channelName: string;
      channelSlug: string;
    }[]
  > {
    return tx.query(
      `SELECT
         s.message_id AS "messageId",
         s.saved_at AS "savedAt",
         c.id AS "channelId",
         c.name AS "channelName",
         c.slug AS "channelSlug"
       FROM workspace_chat_saved_messages s
       JOIN workspace_chat_messages m ON m.id = s.message_id AND m.deleted_at IS NULL
       JOIN workspace_chat_channels c ON c.id = m.channel_id
       JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
      WHERE s.workspace_id = $1 AND s.user_id = $2
      ORDER BY s.saved_at DESC
      LIMIT $3`,
      [workspaceId, userId, limit],
    );
  }

  async countDrafts(tx: SqlExecutor, workspaceId: string, userId: string): Promise<number> {
    // const rows = await tx.query<{ n: string }>(
    //   `SELECT count(*)::text AS n FROM workspace_chat_drafts
    //     WHERE workspace_id = $1 AND user_id = $2 AND status = 'DRAFT'`,
    //   [workspaceId, userId],
    // );
    return orm().count(WorkspaceChatDraftRecord, {
      where: { workspaceId, userId, status: 'DRAFT' },
    });
  }

  async updateChannelMemberRole(
    tx: SqlExecutor,
    channelId: string,
    userId: string,
    role: 'MEMBER' | 'ADMIN',
  ): Promise<boolean> {
    const rows = await tx.query<{ id: string }>(
      `UPDATE workspace_chat_channel_members SET role = $3
        WHERE channel_id = $1 AND user_id = $2
        RETURNING id`,
      [channelId, userId, role],
    );
    return rows.length > 0;
  }

  async listMentionInbox(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    limit: number,
  ): Promise<{ messageId: string; mentionedAt: string; channelId: string; channelName: string; channelSlug: string }[]> {
    return tx.query(
      `SELECT
         mn.message_id AS "messageId",
         mn.created_at AS "mentionedAt",
         c.id AS "channelId",
         c.name AS "channelName",
         c.slug AS "channelSlug"
       FROM workspace_chat_message_mentions mn
       JOIN workspace_chat_messages m ON m.id = mn.message_id AND m.deleted_at IS NULL
       JOIN workspace_chat_channels c ON c.id = m.channel_id
       JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
      WHERE c.workspace_id = $1 AND mn.user_id = $2
      ORDER BY mn.created_at DESC
      LIMIT $3`,
      [workspaceId, userId, limit],
    );
  }

  async listReactionsInbox(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    limit: number,
  ): Promise<
    {
      messageId: string;
      reactedAt: string;
      emoji: string;
      reactorId: string;
      reactorName: string | null;
      channelId: string;
      channelName: string;
      channelSlug: string;
    }[]
  > {
    return tx.query(
      `SELECT
         x."messageId",
         x."reactedAt",
         x.emoji,
         x."reactorId",
         x."reactorName",
         x."channelId",
         x."channelName",
         x."channelSlug"
       FROM (
         SELECT
           r.message_id AS "messageId",
           r.created_at AS "reactedAt",
           r.emoji,
           r.user_id AS "reactorId",
           NULLIF(btrim(concat_ws(' ', ru.first_name, ru.last_name)), '') AS "reactorName",
           c.id AS "channelId",
           c.name AS "channelName",
           c.slug AS "channelSlug",
           row_number() OVER (PARTITION BY r.message_id ORDER BY r.created_at DESC) AS rn
         FROM workspace_chat_message_reactions r
         JOIN workspace_chat_messages m ON m.id = r.message_id AND m.deleted_at IS NULL
         JOIN workspace_chat_channels c ON c.id = m.channel_id
         JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
         JOIN core_users ru ON ru.id = r.user_id
        WHERE c.workspace_id = $1
          AND m.author_id = $2
          AND r.user_id <> $2
       ) x
      WHERE x.rn = 1
      ORDER BY x."reactedAt" DESC
      LIMIT $3`,
      [workspaceId, userId, limit],
    );
  }

  async countUnreadMentions(tx: SqlExecutor, workspaceId: string, userId: string): Promise<number> {
    const rows = await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n
         FROM workspace_chat_message_mentions mn
         JOIN workspace_chat_messages m ON m.id = mn.message_id AND m.deleted_at IS NULL
         JOIN workspace_chat_channels c ON c.id = m.channel_id
         JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
        WHERE c.workspace_id = $1 AND mn.user_id = $2
          AND m.created_at > COALESCE(cm.last_read_at, '1970-01-01'::timestamptz)`,
      [workspaceId, userId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async countUnreadReactionsOnMyMessages(tx: SqlExecutor, workspaceId: string, userId: string): Promise<number> {
    const rows = await tx.query<{ n: string }>(
      `SELECT count(DISTINCT r.message_id)::text AS n
         FROM workspace_chat_message_reactions r
         JOIN workspace_chat_messages m ON m.id = r.message_id AND m.deleted_at IS NULL
         JOIN workspace_chat_channels c ON c.id = m.channel_id
         JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
        WHERE c.workspace_id = $1
          AND m.author_id = $2
          AND r.user_id <> $2
          AND r.created_at > COALESCE(cm.last_read_at, '1970-01-01'::timestamptz)`,
      [workspaceId, userId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async searchMessages(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    query: string,
    limit: number,
  ): Promise<{ messageId: string; channelId: string; channelName: string; channelSlug: string; snippet: string; createdAt: string }[]> {
    const safe = query.replace(/[%_]/g, ' ').trim();
    const pattern = `%${safe}%`;
    return tx.query(
      `SELECT
         m.id AS "messageId",
         c.id AS "channelId",
         c.name AS "channelName",
         c.slug AS "channelSlug",
         m.content AS "snippet",
         m.created_at AS "createdAt"
       FROM workspace_chat_messages m
       JOIN workspace_chat_channels c ON c.id = m.channel_id
       JOIN workspace_chat_channel_members cm ON cm.channel_id = c.id AND cm.user_id = $2
      WHERE c.workspace_id = $1
        AND m.deleted_at IS NULL
        AND m.content ILIKE $3
      ORDER BY m.created_at DESC
      LIMIT $4`,
      [workspaceId, userId, pattern, limit],
    );
  }

  async upsertChannelDraft(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    channelId: string,
    body: string,
    draftId: string,
  ): Promise<string> {
    const existing = await tx.query<{ id: string }>(
      `SELECT id FROM workspace_chat_drafts
        WHERE workspace_id = $1 AND user_id = $2 AND channel_id = $3 AND status = 'DRAFT'
        ORDER BY updated_at DESC LIMIT 1`,
      [workspaceId, userId, channelId],
    );
    if (existing[0]?.id) {
      await tx.query(
        `UPDATE workspace_chat_drafts SET body = $2, updated_at = now() WHERE id = $1`,
        [existing[0].id, body],
      );
      return existing[0].id;
    }
    await tx.query(
      `INSERT INTO workspace_chat_drafts (id, workspace_id, user_id, channel_id, body, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [draftId, workspaceId, userId, channelId, body],
    );
    return draftId;
  }

  async getChannelDraft(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    channelId: string,
  ): Promise<{ id: string; body: string } | null> {
    // const rows = await tx.query<{ id: string; body: string }>(
    //   `SELECT id, body FROM workspace_chat_drafts
    //     WHERE workspace_id = $1 AND user_id = $2 AND channel_id = $3 AND status = 'DRAFT'
    //     ORDER BY updated_at DESC LIMIT 1`,
    //   [workspaceId, userId, channelId],
    // );
    const row = await orm().findOne(WorkspaceChatDraftRecord, {
      where: { workspaceId, userId, channelId, status: 'DRAFT' },
      order: { updatedAt: 'DESC' },
    });
    if (row === null) return null;
    return { id: row.id, body: row.body };
  }

  async deleteChannelDraft(tx: SqlExecutor, draftId: string, userId: string): Promise<void> {
    await tx.query(`DELETE FROM workspace_chat_drafts WHERE id = $1 AND user_id = $2`, [draftId, userId]);
  }

  async insertFollowUp(
    tx: SqlExecutor,
    row: {
      id: string;
      workspaceId: string;
      userId: string;
      createdById: string;
      channelId: string;
      messageId: string | null;
      title: string;
      note: string | null;
      dueAt: string | null;
      linkedTaskId: string | null;
      linkedProjectId: string | null;
    },
  ): Promise<void> {
    await tx.query(
      `INSERT INTO workspace_chat_follow_ups
         (id, workspace_id, user_id, created_by_id, channel_id, message_id, title, note, due_at, linked_task_id, linked_project_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        row.id,
        row.workspaceId,
        row.userId,
        row.createdById,
        row.channelId,
        row.messageId,
        row.title,
        row.note,
        row.dueAt,
        row.linkedTaskId,
        row.linkedProjectId,
      ],
    );
  }

  async listFollowUps(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    scope: 'assigned' | 'created',
    status: string | null,
    limit: number,
  ): Promise<
    {
      id: string;
      title: string;
      note: string | null;
      status: string;
      dueAt: string | null;
      userId: string;
      createdById: string;
      channelId: string;
      channelName: string;
      channelSlug: string;
      messageId: string | null;
      linkedTaskId: string | null;
      linkedProjectId: string | null;
      createdAt: string;
      updatedAt: string;
    }[]
  > {
    const scopeSql = scope === 'assigned' ? 'f.user_id = $2' : 'f.created_by_id = $2';
    const params: unknown[] = [workspaceId, userId];
    let statusSql = '';
    if (status) {
      params.push(status);
      statusSql = `AND f.status = $${params.length}`;
    }
    params.push(limit);
    const limitIdx = params.length;
    return tx.query(
      `SELECT
         f.id,
         f.title,
         f.note,
         f.status,
         f.due_at AS "dueAt",
         f.user_id AS "userId",
         f.created_by_id AS "createdById",
         f.channel_id AS "channelId",
         c.name AS "channelName",
         c.slug AS "channelSlug",
         f.message_id AS "messageId",
         f.linked_task_id AS "linkedTaskId",
         f.linked_project_id AS "linkedProjectId",
         f.created_at AS "createdAt",
         f.updated_at AS "updatedAt"
       FROM workspace_chat_follow_ups f
       JOIN workspace_chat_channels c ON c.id = f.channel_id
      WHERE f.workspace_id = $1 AND ${scopeSql} ${statusSql}
      ORDER BY
        CASE f.status WHEN 'OPEN' THEN 0 WHEN 'IN_PROGRESS' THEN 1 WHEN 'SNOOZED' THEN 2 ELSE 3 END,
        f.due_at NULLS LAST,
        f.created_at DESC
      LIMIT $${limitIdx}`,
      params,
    );
  }

  async patchFollowUp(
    tx: SqlExecutor,
    workspaceId: string,
    followUpId: string,
    userId: string,
    patch: { status?: string; title?: string; note?: string | null; dueAt?: string | null },
  ): Promise<boolean> {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [workspaceId, followUpId, userId];
    if (patch.status !== undefined) {
      params.push(patch.status);
      sets.push(`status = $${params.length}`);
    }
    if (patch.title !== undefined) {
      params.push(patch.title);
      sets.push(`title = $${params.length}`);
    }
    if (patch.note !== undefined) {
      params.push(patch.note);
      sets.push(`note = $${params.length}`);
    }
    if (patch.dueAt !== undefined) {
      params.push(patch.dueAt);
      sets.push(`due_at = $${params.length}`);
    }
    const rows = await tx.query<{ id: string }>(
      `UPDATE workspace_chat_follow_ups SET ${sets.join(', ')}
        WHERE workspace_id = $1 AND id = $2
          AND (user_id = $3 OR created_by_id = $3)
        RETURNING id`,
      params,
    );
    return rows.length > 0;
  }

  async countOpenFollowUps(tx: SqlExecutor, workspaceId: string, userId: string): Promise<number> {
    const rows = await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM workspace_chat_follow_ups
        WHERE workspace_id = $1 AND user_id = $2 AND status IN ('OPEN', 'IN_PROGRESS')`,
      [workspaceId, userId],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async countPostMessages(tx: SqlExecutor, workspaceId: string, channelId: string): Promise<number> {
    // const rows = await tx.query<{ n: string }>(
    //   `SELECT count(*)::text AS n FROM workspace_chat_messages
    //     WHERE channel_id = $1 AND deleted_at IS NULL AND content_type = 'POST' AND parent_id IS NULL`,
    //   [channelId],
    // );
    return orm().count(WorkspaceChatMessageRecord, {
      where: { channelId, deletedAt: IsNull(), contentType: 'POST', parentId: IsNull() },
    });
  }

  async searchLinkTargets(
    tx: SqlExecutor,
    workspaceId: string,
    query: string,
    limit: number,
  ): Promise<{ entityType: 'TASK' | 'PROJECT'; entityId: string; label: string }[]> {
    const safe = query.replace(/[%_]/g, ' ').trim();
    if (safe.length < 1) return [];
    const pattern = `%${safe}%`;
    const tasks = await tx.query<{ id: string; label: string }>(
      `SELECT t.id, t.title AS label
         FROM prj_tasks t
         JOIN prj_projects p ON p.id = t.project_id
        WHERE p.workspace_id = $1 AND t.deleted_at IS NULL AND t.title ILIKE $2
        ORDER BY t.updated_at DESC
        LIMIT $3`,
      [workspaceId, pattern, limit],
    );
    const projects = await tx.query<{ id: string; label: string }>(
      `SELECT id, name AS label FROM prj_projects
        WHERE workspace_id = $1 AND deleted_at IS NULL AND name ILIKE $2
        ORDER BY updated_at DESC
        LIMIT $3`,
      [workspaceId, pattern, limit],
    );
    return [
      ...projects.map((p) => ({ entityType: 'PROJECT' as const, entityId: p.id, label: p.label })),
      ...tasks.map((t) => ({ entityType: 'TASK' as const, entityId: t.id, label: t.label })),
    ].slice(0, limit);
  }

  async listDrafts(
    tx: SqlExecutor,
    workspaceId: string,
    userId: string,
    limit: number,
  ): Promise<
    {
      id: string;
      channelId: string | null;
      channelName: string | null;
      channelSlug: string | null;
      body: string;
      updatedAt: string;
    }[]
  > {
    return tx.query(
      `SELECT
         d.id,
         d.channel_id AS "channelId",
         c.name AS "channelName",
         c.slug AS "channelSlug",
         d.body,
         d.updated_at AS "updatedAt"
       FROM workspace_chat_drafts d
       LEFT JOIN workspace_chat_channels c ON c.id = d.channel_id
      WHERE d.workspace_id = $1 AND d.user_id = $2 AND d.status = 'DRAFT'
      ORDER BY d.updated_at DESC
      LIMIT $3`,
      [workspaceId, userId, limit],
    );
  }
}
