import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WorkspaceChat1740000012100 implements MigrationInterface {
  name = 'WorkspaceChat1740000012100';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE workspace_chat_channels (
        id               uuid PRIMARY KEY,
        workspace_id     uuid NOT NULL REFERENCES core_workspaces(id),
        type             text NOT NULL,
        name             text NOT NULL,
        slug             text NOT NULL,
        topic            text,
        is_archived      boolean NOT NULL DEFAULT false,
        is_private       boolean NOT NULL DEFAULT false,
        created_by_id    uuid NOT NULL REFERENCES core_users(id),
        last_activity_at timestamptz NOT NULL DEFAULT now(),
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_channels_type_check CHECK (type IN ('CHANNEL', 'DIRECT')),
        CONSTRAINT workspace_chat_channels_slug_unique UNIQUE (workspace_id, slug)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX workspace_chat_channels_workspace_activity_idx
        ON workspace_chat_channels (workspace_id, last_activity_at DESC)
        WHERE is_archived = false
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_channel_members (
        id                   uuid PRIMARY KEY,
        channel_id           uuid NOT NULL REFERENCES workspace_chat_channels(id) ON DELETE CASCADE,
        user_id              uuid NOT NULL REFERENCES core_users(id),
        role                 text NOT NULL DEFAULT 'MEMBER',
        last_read_at         timestamptz,
        last_read_message_id uuid,
        muted                boolean NOT NULL DEFAULT false,
        pinned               boolean NOT NULL DEFAULT false,
        joined_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_channel_members_role_check CHECK (role IN ('MEMBER', 'ADMIN')),
        CONSTRAINT workspace_chat_channel_members_unique UNIQUE (channel_id, user_id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX workspace_chat_channel_members_user_idx ON workspace_chat_channel_members (user_id)
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_messages (
        id             uuid PRIMARY KEY,
        channel_id     uuid NOT NULL REFERENCES workspace_chat_channels(id) ON DELETE CASCADE,
        author_id      uuid NOT NULL REFERENCES core_users(id),
        content        text NOT NULL,
        content_type   text NOT NULL DEFAULT 'PLAIN',
        title          text,
        metadata       jsonb,
        parent_id      uuid REFERENCES workspace_chat_messages(id) ON DELETE SET NULL,
        thread_root_id uuid,
        last_reply_at  timestamptz,
        edited_at      timestamptz,
        deleted_at     timestamptz,
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_messages_content_type_check
          CHECK (content_type IN ('PLAIN', 'POST', 'SYSTEM'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX workspace_chat_messages_channel_created_idx
        ON workspace_chat_messages (channel_id, created_at)
    `);
    await queryRunner.query(`
      CREATE INDEX workspace_chat_messages_thread_idx ON workspace_chat_messages (thread_root_id)
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_message_mentions (
        id         uuid PRIMARY KEY,
        message_id uuid NOT NULL REFERENCES workspace_chat_messages(id) ON DELETE CASCADE,
        user_id    uuid NOT NULL REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_message_mentions_unique UNIQUE (message_id, user_id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX workspace_chat_message_mentions_user_idx ON workspace_chat_message_mentions (user_id)
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_message_links (
        id          uuid PRIMARY KEY,
        message_id  uuid NOT NULL REFERENCES workspace_chat_messages(id) ON DELETE CASCADE,
        entity_type text NOT NULL,
        entity_id   uuid NOT NULL,
        label       text,
        created_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_message_links_entity_check
          CHECK (entity_type IN ('TASK', 'PROJECT', 'USER'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX workspace_chat_message_links_message_idx ON workspace_chat_message_links (message_id)
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_message_reactions (
        id         uuid PRIMARY KEY,
        message_id uuid NOT NULL REFERENCES workspace_chat_messages(id) ON DELETE CASCADE,
        user_id    uuid NOT NULL REFERENCES core_users(id),
        emoji      text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_message_reactions_unique UNIQUE (message_id, user_id, emoji)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX workspace_chat_message_reactions_message_idx
        ON workspace_chat_message_reactions (message_id)
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_saved_messages (
        id           uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        user_id      uuid NOT NULL REFERENCES core_users(id),
        message_id   uuid NOT NULL REFERENCES workspace_chat_messages(id) ON DELETE CASCADE,
        saved_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_saved_messages_unique UNIQUE (user_id, message_id)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_drafts (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        user_id       uuid NOT NULL REFERENCES core_users(id),
        channel_id    uuid REFERENCES workspace_chat_channels(id) ON DELETE SET NULL,
        subject       text,
        body          text NOT NULL,
        status        text NOT NULL DEFAULT 'DRAFT',
        scheduled_for timestamptz,
        compose_state jsonb,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_drafts_status_check CHECK (status IN ('DRAFT', 'SCHEDULED'))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_chat_follow_ups (
        id                uuid PRIMARY KEY,
        workspace_id      uuid NOT NULL REFERENCES core_workspaces(id),
        user_id           uuid NOT NULL REFERENCES core_users(id),
        created_by_id     uuid NOT NULL REFERENCES core_users(id),
        channel_id        uuid NOT NULL REFERENCES workspace_chat_channels(id) ON DELETE CASCADE,
        message_id        uuid REFERENCES workspace_chat_messages(id) ON DELETE SET NULL,
        title             text NOT NULL,
        note              text,
        status            text NOT NULL DEFAULT 'OPEN',
        due_at            timestamptz,
        linked_task_id    uuid,
        linked_project_id uuid,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_chat_follow_ups_status_check
          CHECK (status IN ('OPEN', 'IN_PROGRESS', 'DONE', 'SNOOZED', 'DISMISSED'))
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_follow_ups`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_drafts`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_saved_messages`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_message_reactions`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_message_links`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_message_mentions`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_messages`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_channel_members`);
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_chat_channels`);
  }
}
