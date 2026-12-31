import 'reflect-metadata';
import { createServer } from 'node:http';
import { config as loadEnv } from 'dotenv';
import pg from 'pg';

import { AppConfig } from '../config/app-config.js';
import { createRuntimeDataSource } from '../database/data-source.js';
import { postgresSsl } from '../database/postgres-ssl.js';
import { bindOrm } from '../database/orm.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { WhiteboardRepository } from '../repositories/whiteboard.repository.js';
import { SheetRepository } from '../repositories/sheet.repository.js';
import { JwtAccessToken } from '../security/jwt-access-token.js';
import { WorkspaceChatRepository } from '../repositories/workspace-chat.repository.js';
import { attachWorkspaceChatRealtime } from './chat-gateway.js';
import { subscribeRealtime } from './realtime-bus.js';
import { attachWhiteboardRealtime } from './whiteboard-gateway.js';
import { attachSheetRealtime } from './sheet-gateway.js';

loadEnv();

const config = AppConfig.load();
const pool = new pg.Pool({ connectionString: config.databaseUrl, ssl: postgresSsl() });

// Chat repositories read through TypeORM (`orm()`), so this process needs its own bound data source.
const dataSource = createRuntimeDataSource(config);
await dataSource.initialize();
bindOrm(dataSource);

// Socket handlers are async; one failed lookup must not take down every live call and board.
process.on('unhandledRejection', (reason) => {
  console.error(JSON.stringify({ service: 'zinx-collab', event: 'unhandled_rejection', error: reason instanceof Error ? reason.stack ?? reason.message : String(reason) }));
});
const boards = new WhiteboardRepository();
const sheets = new SheetRepository();
const chatRepo = new WorkspaceChatRepository();
const tokens = new JwtAccessToken(config);
const sql: SqlExecutor = {
  async query<T extends Record<string, unknown>>(text: string, params?: readonly unknown[]) {
    const result = await pool.query(text, params ? [...params] : []);
    return result.rows as T[];
  },
};

const port = Number(process.env.COLLAB_PORT ?? 3041);
const httpServer = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, service: 'zinx-collab' }));
});

const io = attachWhiteboardRealtime(httpServer, {
  corsOrigin: config.corsOrigin,
  authenticate: async (token) => {
    const claims = await tokens.verify(token);
    const rows = await pool.query(
      `SELECT id FROM core_sessions
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()`,
      [claims.sessionId, claims.userId],
    );
    if (rows.rowCount === 0) {
      throw new Error('session');
    }
    return claims;
  },
  canJoin: async (userId, workspaceId, boardId) =>
    (await boards.collabRole(sql, userId, workspaceId, boardId)) !== null,
  roleFor: (userId, workspaceId, boardId) => boards.collabRole(sql, userId, workspaceId, boardId),
  displayName: (userId) => boards.displayName(sql, userId),
});

attachSheetRealtime(io, {
  canJoin: async (userId, workspaceId, bookId) =>
    (await sheets.collabRole(sql, userId, workspaceId, bookId)) !== null,
  roleFor: (userId, workspaceId, bookId) => sheets.collabRole(sql, userId, workspaceId, bookId),
  displayName: (userId) => sheets.displayName(sql, userId),
});

attachWorkspaceChatRealtime(io, {
  isWorkspaceMember: (workspaceId, userId) => chatRepo.isWorkspaceMember(sql, workspaceId, userId),
  isChannelMember: (workspaceId, channelId, userId) =>
    chatRepo.isChannelMember(sql, workspaceId, channelId, userId),
  displayName: (userId) => chatRepo.displayName(sql, userId),
  channelAudience: (channelId) => chatRepo.channelAudience(sql, channelId),
});

subscribeRealtime(config.redisUrl, (envelope) => {
  io.to(envelope.room).emit(envelope.event, envelope.payload);
});

httpServer.listen(port, () => {
  console.log(JSON.stringify({ service: 'zinx-collab', port }));
});
