import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';

import { KeyedRateLimiter, TokenBucket } from '../../src/platform/ratelimit/token-bucket.js';
import { attachInterviewRoom, type InterviewRoomGateway } from '../../src/recruit/room/room.gateway.js';
import type { RoomOwnership } from '../../src/recruit/room/room-ownership.js';
import type { InterviewRoomService, RoomMember } from '../../src/recruit/room/room.service.js';

describe('TokenBucket', () => {
  it('allows a burst, then refills at the configured rate', () => {
    let now = 0;
    const bucket = new TokenBucket(3, 2, () => now);
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, true, false]);
    now += 500;
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
    now += 10_000;
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, true, false]);
  });

  it('keys are isolated and unknown keys share the default rule', () => {
    const limiter = new KeyedRateLimiter({ default: { burst: 1, perSecond: 0 }, chat: { burst: 2, perSecond: 0 } }, () => 0);
    expect([limiter.take('chat'), limiter.take('chat'), limiter.take('chat')]).toEqual([true, true, false]);
    expect(limiter.take('a')).toBe(true);
    expect(limiter.take('b')).toBe(false);
    expect(limiter.take('constructor')).toBe(false);
    expect(limiter.droppedCount).toBe(3);
  });
});

const INTERVIEW = '11111111-1111-4111-8111-111111111111';

function member(role: RoomMember['role'], name: string): RoomMember {
  return {
    interviewId: INTERVIEW,
    workspaceId: 'w',
    organizationId: 'o',
    role,
    userId: role === 'candidate' ? null : `u-${name}`,
    candidateId: 'c',
    applicationId: 'a',
    name,
    avatarUrl: null,
  };
}

function fakeService(persisted: unknown[]): InterviewRoomService {
  return {
    resolve: async (identity: { kind: string; token?: string }) => member(identity.kind === 'candidate' ? 'candidate' : 'host', identity.token ?? 'host'),
    workspaceSettings: async () => ({ waitingRoom: false }),
    info: async () => ({}),
    messages: async () => [],
    setRoomStatus: async () => undefined,
    codeSession: async () => ({ id: 'session', ydoc: null, files: [{ path: 'main.js', content: '' }], language: 'javascript', questionId: null }),
    persistCode: async (_id: string, state: unknown) => {
      persisted.push(state);
    },
    addMessage: async (m: RoomMember, channel: string, body: string) => ({ id: `${Date.now()}-${Math.random()}`, channel, body, from: m.name }),
  } as unknown as InterviewRoomService;
}

describe('interview room gateway', () => {
  let http: HttpServer | null = null;
  let ioServer: Server | null = null;
  let gateway: InterviewRoomGateway | null = null;
  const clients: Socket[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) c.disconnect();
    await gateway?.shutdown().catch(() => undefined);
    await new Promise<void>((resolve) => (ioServer ? ioServer.close(() => resolve()) : resolve()));
    http = null;
    ioServer = null;
    gateway = null;
  });

  async function start(ownership?: RoomOwnership, persisted: unknown[] = []) {
    http = createServer();
    ioServer = new Server(http);
    gateway = attachInterviewRoom(ioServer, {
      room: fakeService(persisted),
      authenticate: async () => ({ userId: 'u' }) as never,
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      ownership,
    });
    await new Promise<void>((resolve) => http?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}/interview`;
  }

  function join(url: string, auth: Record<string, unknown>) {
    const socket = connect(url, { auth: { interviewId: INTERVIEW, ...auth }, transports: ['websocket'], reconnection: false, forceNew: true });
    clients.push(socket);
    return socket;
  }

  const once = <T>(socket: Socket, event: string) => new Promise<T>((resolve) => socket.once(event, (payload: T) => resolve(payload)));

  it('refuses rooms owned by another instance with a retryable error', async () => {
    const url = await start({ claim: async () => false, refresh: async () => undefined, release: async () => undefined, close: async () => undefined });
    const err = await once<Error & { data?: { code: string; details: { retryable: boolean } } }>(join(url, { token: 'jwt' }), 'connect_error');
    expect(err.data?.code).toBe('ROOM_ELSEWHERE');
    expect(err.data?.details.retryable).toBe(true);
  });

  it('throttles floods per message type and acks RATE_LIMITED', async () => {
    const url = await start();
    const host = join(url, { token: 'jwt' });
    await once(host, 'room:admitted');
    const acks = await Promise.all(
      Array.from({ length: 14 }, (_, i) => new Promise<{ ok: boolean; code?: string }>((resolve) => host.emit('chat:send', { body: `m${i}` }, resolve))),
    );
    const limited = acks.filter((a) => !a.ok && a.code === 'RATE_LIMITED').length;
    expect(acks.filter((a) => a.ok).length).toBe(10);
    expect(limited).toBe(4);
  });

  it('shutdown persists the code pad and tells clients to reconnect', async () => {
    const persisted: unknown[] = [];
    const url = await start(undefined, persisted);
    const host = join(url, { token: 'jwt' });
    await once(host, 'room:admitted');
    const joined = await new Promise<{ ok: boolean; data?: { update: string } }>((resolve) => host.emit('code:join', {}, resolve));
    expect(joined.ok).toBe(true);

    // A client-side edit, sent as a Yjs update.
    const Y = await import('yjs');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(joined.data?.update ?? '', 'base64'));
    const before = Y.encodeStateVector(doc);
    doc.getMap<InstanceType<typeof Y.Text>>('files').get('main.js')?.insert(0, 'console.log(42)');
    host.emit('code:update', { update: Buffer.from(Y.encodeStateAsUpdate(doc, before)).toString('base64') });
    await new Promise((r) => setTimeout(r, 50));

    const restart = once<{ message: string }>(host, 'room:server-restart');
    await gateway?.shutdown();
    expect((await restart).message).toMatch(/restarting/i);
    const saved = persisted.at(-1) as { files: { path: string; content: string }[] } | undefined;
    expect(saved?.files.find((f) => f.path === 'main.js')?.content).toBe('console.log(42)');

    const late = await once<Error & { data?: { code: string } }>(join(url, { token: 'jwt' }), 'connect_error');
    expect(late.data?.code).toBe('ROOM_RESTARTING');
  });
});
