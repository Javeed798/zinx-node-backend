import type { MigrationInterface, QueryRunner } from 'typeorm';

export class NexusWhiteboards1740000011900 implements MigrationInterface {
  name = 'NexusWhiteboards1740000011900';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS work_whiteboards CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS work_whiteboard_folders CASCADE`);

    await queryRunner.query(`
      CREATE TABLE whiteboards (
        id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id       uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        organization_id    uuid NOT NULL REFERENCES core_organizations(id) ON DELETE CASCADE,
        project_id         uuid REFERENCES prj_projects(id) ON DELETE SET NULL,
        title              text NOT NULL,
        slug               text NOT NULL,
        description        text,
        presentation_mode  boolean NOT NULL DEFAULT false,
        document           jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_by_id      uuid NOT NULL REFERENCES core_users(id),
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace_id, slug)
      )
    `);
    await queryRunner.query(`CREATE INDEX whiteboards_workspace_idx ON whiteboards (workspace_id, updated_at DESC)`);
    await queryRunner.query(`CREATE INDEX whiteboards_project_idx ON whiteboards (project_id)`);

    await queryRunner.query(`
      CREATE TABLE whiteboard_comments (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        user_id        uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        parent_id      uuid REFERENCES whiteboard_comments(id) ON DELETE SET NULL,
        body           text NOT NULL,
        anchor         jsonb NOT NULL DEFAULT '{}'::jsonb,
        resolved_at    timestamptz,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`CREATE INDEX whiteboard_comments_board_idx ON whiteboard_comments (whiteboard_id, created_at)`);

    await queryRunner.query(`
      CREATE TABLE whiteboard_share_links (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        token_hash     text NOT NULL UNIQUE,
        role           text NOT NULL DEFAULT 'VIEW',
        label          text,
        expires_at     timestamptz,
        created_by_id  uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        created_at     timestamptz NOT NULL DEFAULT now(),
        last_used_at   timestamptz,
        CONSTRAINT whiteboard_share_role_check CHECK (role IN ('VIEW', 'COMMENT', 'EDIT'))
      )
    `);
    await queryRunner.query(`CREATE INDEX whiteboard_share_links_board_idx ON whiteboard_share_links (whiteboard_id)`);

    await queryRunner.query(`
      CREATE TABLE whiteboard_revisions (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        label          text,
        document       jsonb NOT NULL,
        created_by_id  uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        created_at     timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`CREATE INDEX whiteboard_revisions_board_idx ON whiteboard_revisions (whiteboard_id, created_at DESC)`);

    await queryRunner.query(`
      CREATE TABLE whiteboard_diagram_sources (
        id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id    uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        kind             text NOT NULL,
        title            text,
        source           text NOT NULL,
        syntax_ok        boolean NOT NULL DEFAULT false,
        last_error       text,
        linked_node_ids  jsonb,
        created_by_id    uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT whiteboard_diagram_kind_check CHECK (
          kind IN ('MERMAID', 'PLANTUML', 'SQL_SCHEMA', 'CSV_GRAPH', 'JSON_GRAPH', 'ERASER_DSL')
        )
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_facilitation (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        type           text NOT NULL,
        title          text,
        config         jsonb NOT NULL DEFAULT '{}'::jsonb,
        is_closed      boolean NOT NULL DEFAULT false,
        created_by_id  uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT whiteboard_facilitation_type_check CHECK (type IN ('POLL', 'TIMER', 'DOT_VOTE'))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_facilitation_votes (
        id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        facilitation_id   uuid NOT NULL REFERENCES whiteboard_facilitation(id) ON DELETE CASCADE,
        voter_key         text NOT NULL,
        payload           jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at        timestamptz NOT NULL DEFAULT now(),
        UNIQUE (facilitation_id, voter_key)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_presence (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        user_id        uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        color          text NOT NULL DEFAULT '#6366f1',
        cursor         jsonb,
        viewport       jsonb,
        last_seen_at   timestamptz NOT NULL DEFAULT now(),
        UNIQUE (whiteboard_id, user_id)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_video_sessions (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        provider       text NOT NULL DEFAULT 'JITSI',
        room_name      text NOT NULL,
        started_by_id  uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        started_at     timestamptz NOT NULL DEFAULT now(),
        ended_at       timestamptz
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_import_jobs (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        format         text NOT NULL DEFAULT 'OTHER',
        status         text NOT NULL DEFAULT 'PENDING',
        payload        jsonb,
        result         jsonb,
        error          text,
        created_by_id  uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT whiteboard_import_format_check CHECK (format IN ('MERMAID', 'SVG', 'JSON_SCENE', 'CSV', 'OTHER')),
        CONSTRAINT whiteboard_import_status_check CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'FAILED'))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_export_artifacts (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id  uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        format         text NOT NULL,
        byte_size      integer,
        note           text,
        created_by_id  uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT whiteboard_export_format_check CHECK (format IN ('PNG', 'SVG', 'JSON', 'MARKDOWN_CHRONICLE'))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_assumptions (
        id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        whiteboard_id    uuid NOT NULL REFERENCES whiteboards(id) ON DELETE CASCADE,
        title            text NOT NULL,
        detail           text,
        confidence       text NOT NULL DEFAULT 'MEDIUM',
        status           text NOT NULL DEFAULT 'OPEN',
        owner_user_id    uuid NOT NULL REFERENCES core_users(id) ON DELETE CASCADE,
        linked_node_ids  jsonb,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT whiteboard_assumption_confidence_check CHECK (confidence IN ('LOW', 'MEDIUM', 'HIGH')),
        CONSTRAINT whiteboard_assumption_status_check CHECK (status IN ('OPEN', 'VALIDATED', 'INVALIDATED'))
      )
    `);

    await queryRunner.query(`
      CREATE TABLE whiteboard_templates (
        id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        organization_id      uuid NOT NULL REFERENCES core_organizations(id) ON DELETE CASCADE,
        workspace_id         uuid REFERENCES core_workspaces(id) ON DELETE CASCADE,
        title                text NOT NULL,
        slug                 text NOT NULL,
        category             text NOT NULL,
        description          text,
        thumbnail_data_url   text,
        document             jsonb NOT NULL,
        is_featured          boolean NOT NULL DEFAULT false,
        sort_order           integer NOT NULL DEFAULT 0,
        created_at           timestamptz NOT NULL DEFAULT now(),
        updated_at           timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX whiteboard_templates_org_slug_idx
        ON whiteboard_templates (organization_id, slug)
        WHERE workspace_id IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE workspace_board_integrations (
        id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id) ON DELETE CASCADE,
        whiteboard_id  uuid REFERENCES whiteboards(id) ON DELETE CASCADE,
        provider       text NOT NULL DEFAULT 'GENERIC_JSON',
        name           text NOT NULL,
        target_url     text NOT NULL,
        events         text[] NOT NULL DEFAULT '{}',
        enabled        boolean NOT NULL DEFAULT true,
        created_at     timestamptz NOT NULL DEFAULT now(),
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT workspace_board_provider_check CHECK (provider IN ('GENERIC_JSON', 'SLACK_COMPATIBLE'))
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS workspace_board_integrations`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_templates`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_assumptions`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_export_artifacts`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_import_jobs`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_video_sessions`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_presence`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_facilitation_votes`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_facilitation`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_diagram_sources`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_revisions`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_share_links`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboard_comments`);
    await queryRunner.query(`DROP TABLE IF EXISTS whiteboards`);
  }
}
