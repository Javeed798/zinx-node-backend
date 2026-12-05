import { z } from 'zod';

const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const createChannelSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('CHANNEL'),
    name: z.string().trim().min(1).max(120),
    slug: slugSchema,
    topic: z.string().max(500).optional(),
    isPrivate: z.boolean().optional().default(false),
    teamId: z.string().uuid().optional(),
    memberUserIds: z.array(z.string().uuid()).max(50).optional(),
  }),
  z.object({
    type: z.literal('DIRECT'),
    peerUserId: z.string().uuid(),
  }),
]);

const linkSchema = z.object({
  entityType: z.enum(['TASK', 'PROJECT', 'USER']),
  entityId: z.string().uuid(),
  label: z.string().max(500).optional(),
});

export const postMessageSchema = z
  .object({
    content: z.string().max(16000).optional().default(''),
    contentType: z.enum(['PLAIN', 'POST', 'SYSTEM']).optional().default('PLAIN'),
    title: z.string().max(500).nullable().optional(),
    metadata: z.unknown().nullable().optional(),
    parentId: z.string().uuid().nullable().optional(),
    mentionUserIds: z.array(z.string().uuid()).optional().default([]),
    links: z.array(linkSchema).optional().default([]),
    attachmentFileIds: z.array(z.string().uuid()).max(10).optional().default([]),
  })
  .superRefine((data, ctx) => {
    const text = data.content.trim();
    if (text.length === 0 && data.attachmentFileIds.length === 0 && data.contentType !== 'SYSTEM') {
      ctx.addIssue({
        code: 'custom',
        message: 'Add a message or at least one attachment',
        path: ['content'],
      });
    }
  });

export const patchMessageSchema = z.object({
  content: z.string().min(1).max(16000),
});

export const reactionSchema = z.object({
  emoji: z.string().min(1).max(32),
});

export const markReadSchema = z.object({
  messageId: z.string().uuid().nullable().optional(),
});

export const saveMessageSchema = z.object({
  messageId: z.string().uuid(),
});

export const channelMemberPrefsSchema = z.object({
  pinned: z.boolean().optional(),
  muted: z.boolean().optional(),
});

export const upsertDraftSchema = z.object({
  channelId: z.string().uuid(),
  body: z.string().max(16000),
});

export const patchChannelSchema = z.object({
  topic: z.string().max(500).nullable().optional(),
  isArchived: z.boolean().optional(),
});

export const addChannelMemberSchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(['MEMBER', 'ADMIN']).optional().default('MEMBER'),
});

export const patchChannelMemberSchema = z.object({
  role: z.enum(['MEMBER', 'ADMIN']),
});

export const createFollowUpSchema = z.object({
  title: z.string().trim().min(1).max(500),
  note: z.string().max(8000).nullable().optional(),
  channelId: z.string().uuid(),
  messageId: z.string().uuid().nullable().optional(),
  assigneeUserId: z.string().uuid().optional(),
  dueAt: z.string().datetime().nullable().optional(),
  linkedTaskId: z.string().uuid().nullable().optional(),
  linkedProjectId: z.string().uuid().nullable().optional(),
});

export const patchFollowUpSchema = z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'DONE', 'SNOOZED', 'DISMISSED']).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  note: z.string().max(8000).nullable().optional(),
  dueAt: z.string().datetime().nullable().optional(),
});
