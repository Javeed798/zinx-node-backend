import { randomUUID } from 'node:crypto';

import type { Namespace, Server, Socket } from 'socket.io';
import * as Y from 'yjs';

import type { Logger } from '../../common/logger.js';
import { AppError } from '../../errors/app-error.js';
import { KeyedRateLimiter, type RateRule } from '../../platform/ratelimit/token-bucket.js';
import type { Actor } from '../../types/actor.js';
import { type ExecutionSummary, redactForCandidate } from '../assessments/code-execution.service.js';
import { languageById } from '../runner/languages.js';
import type { RoomChannel, RoomFilesService } from './room-files.service.js';
import { LocalRoomOwnership, type RoomOwnership } from './room-ownership.js';
import { type InterviewRoomService, memberKey, type RoomIdentity, type RoomMember } from './room.service.js';

/**
 * `/interview` namespace: WebRTC mesh signalling, waiting room, host controls, chat and file sharing,
 * Yjs-backed collaborative code pad and recording consent. Room state lives in the
 * memory of the instance that owns the room (see `RoomOwnership`); other instances
 * refuse joins with a retryable `ROOM_ELSEWHERE` so routing converges on the owner.
 */

/** Per-socket inbound limits. CRDT and ICE traffic is bursty by nature; control messages are not. */
export const ROOM_RATE_RULES: Readonly<Record<string, RateRule>> & { default: RateRule } = {
  default: { burst: 20, perSecond: 10 },
  'code:update': { burst: 300, perSecond: 120 },
  'code:awareness': { burst: 120, perSecond: 60 },
  'rtc:signal': { burst: 400, perSecond: 150 },
  'room:media': { burst: 20, perSecond: 5 },
  'chat:send': { burst: 10, perSecond: 2 },
  'chat:typing': { burst: 5, perSecond: 2 },
  'chat:share': { burst: 5, perSecond: 0.5 },
  'chat:unshare': { burst: 5, perSecond: 0.5 },
  'code:run': { burst: 3, perSecond: 0.5 },
  'code:snapshot': { burst: 3, perSecond: 0.2 },
  'rec:request': { burst: 3, perSecond: 0.2 },
};

/** Sockets that keep flooding after being throttled are disconnected. */
const MAX_DROPPED_MESSAGES = 500;

export type RoomPresence = {
  interviewId: string;
  locked: boolean;
  codingOpen: boolean;
  recording: boolean;
  peers: { name: string; role: string; guest: boolean; admitted: boolean; audio: boolean; video: boolean; screen: boolean; joinedAt: string }[];
};

export type InterviewRoomGateway = {
  /** Persists every code pad, asks clients to reconnect and releases room ownership. */
  shutdown(): Promise<void>;
  /** Who is in which room on this instance (rooms have a single owner, see `RoomOwnership`). */
  presence(interviewIds?: readonly string[]): RoomPresence[];
};

type Media = { audio: boolean; video: boolean; screen: boolean; hand: boolean };

type Peer = {
  peerId: string;
  socket: Socket;
  member: RoomMember;
  admitted: boolean;
  media: Media;
  joinedAt: number;
};

type CodePad = {
  sessionId: string;
  doc: Y.Doc;
  dirty: boolean;
  timer: NodeJS.Timeout | null;
};

type RoomState = {
  id: string;
  peers: Map<string, Peer>;
  admittedKeys: Set<string>;
  locked: boolean;
  codingOpen: boolean;
  waitingRoom: boolean;
  recording: { id: string; status: string } | null;
  pad: Promise<CodePad> | null;
  closeTimer: NodeJS.Timeout | null;
};

type Ack<T = unknown> = (result: { ok: true; data?: T } | { ok: false; code: string; message: string }) => void;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_UPDATE_BYTES = 512 * 1024;

const rooms = new Map<string, RoomState>();

const admittedRoom = (id: string) => `iv:${id}:admitted`;
const staffRoom = (id: string) => `iv:${id}:staff`;
const codeRoom = (id: string) => `iv:${id}:code`;


function publicPeer(p: Peer) {
  return { peerId: p.peerId, name: p.member.name, role: p.member.role, avatarUrl: p.member.avatarUrl, media: p.media, admitted: p.admitted, joinedAt: p.joinedAt };
}

function fail(ack: Ack | undefined, error: unknown) {
  if (error instanceof AppError) ack?.({ ok: false, code: error.code, message: error.message });
  else ack?.({ ok: false, code: 'ROOM_ERROR', message: error instanceof Error ? error.message : 'Something went wrong' });
}

function filesOf(doc: Y.Doc): { path: string; content: string }[] {
  const files = doc.getMap<Y.Text>('files');
  return [...files.entries()].map(([path, text]) => ({ path, content: text.toString() })).sort((a, b) => a.path.localeCompare(b.path));
}

export function attachInterviewRoom(
  io: Server,
  deps: { room: InterviewRoomService; files?: RoomFilesService; authenticate: (token: string) => Promise<Actor>; logger: Logger; ownership?: RoomOwnership },
): InterviewRoomGateway {
  const nsp: Namespace = io.of('/interview');
  const { room: service, logger } = deps;
  const ownership = deps.ownership ?? new LocalRoomOwnership();
  let closing = false;
  const refreshTimer = setInterval(() => void ownership.refresh([...rooms.keys()]), 10_000);
  refreshTimer.unref();

  nsp.use((socket, next) => {
    const auth = (socket.handshake.auth ?? {}) as { token?: unknown; roomToken?: unknown; interviewId?: unknown };
    const interviewId = typeof auth.interviewId === 'string' ? auth.interviewId : '';
    if (!UUID.test(interviewId)) return next(new Error('INVALID_INTERVIEW'));
    void (async () => {
      if (closing) throw new AppError('ROOM_RESTARTING', 'The interview server is restarting — reconnecting…', 503, { retryable: true });
      let identity: RoomIdentity;
      if (typeof auth.roomToken === 'string' && auth.roomToken) identity = { kind: 'candidate', token: auth.roomToken };
      else if (typeof auth.token === 'string' && auth.token) identity = { kind: 'staff', actor: await deps.authenticate(auth.token) };
      else throw new AppError('ROOM_AUTH_REQUIRED', 'Sign in or use your interview link', 401);
      socket.data.member = await service.resolve(identity, interviewId);
      if (!rooms.has(interviewId) && !(await ownership.claim(interviewId))) {
        throw new AppError('ROOM_ELSEWHERE', 'Connecting you to the interview server…', 503, { retryable: true });
      }
      socket.data.peerId = randomUUID();
      if (socket.data.member.guestId) void service.touchGuest(socket.data.member.guestId);
      next();
    })().catch((error: unknown) => {
      const err = new Error(error instanceof AppError ? error.code : 'ROOM_AUTH_FAILED') as Error & { data?: unknown };
      err.data = { code: error instanceof AppError ? error.code : 'ROOM_AUTH_FAILED', message: error instanceof Error ? error.message : 'Unable to join', details: error instanceof AppError ? error.details : {} };
      next(err);
    });
  });

  const getState = async (member: RoomMember): Promise<RoomState> => {
    let state = rooms.get(member.interviewId);
    if (!state) {
      const settings = await service.workspaceSettings(member.workspaceId);
      state = {
        id: member.interviewId,
        peers: new Map(),
        admittedKeys: new Set(),
        locked: false,
        codingOpen: false,
        waitingRoom: settings.waitingRoom,
        recording: null,
        pad: null,
        closeTimer: null,
      };
      rooms.set(member.interviewId, state);
    }
    if (state.closeTimer) {
      clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
    return state;
  };

  const roomState = (s: RoomState) => ({ locked: s.locked, codingOpen: s.codingOpen, recording: s.recording, waitingRoom: s.waitingRoom });
  const admittedPeers = (s: RoomState) => [...s.peers.values()].filter((p) => p.admitted);
  const waitingPeers = (s: RoomState) => [...s.peers.values()].filter((p) => !p.admitted);
  const isStaff = (p: Peer) => p.member.role !== 'candidate';
  const isHost = (p: Peer) => p.member.role === 'host';

  const broadcastWaiting = (s: RoomState) => {
    nsp.to(staffRoom(s.id)).emit('room:waiting-list', { waiting: waitingPeers(s).map(publicPeer) });
  };

  const loadPad = (s: RoomState): Promise<CodePad> => {
    if (!s.pad) {
      s.pad = (async () => {
        const session = await service.codeSession(s.id);
        const doc = new Y.Doc();
        if (session.ydoc && session.ydoc.length) {
          Y.applyUpdate(doc, new Uint8Array(session.ydoc));
        } else {
          const lang = languageById(session.language) ?? languageById('javascript');
          const files = doc.getMap<Y.Text>('files');
          const meta = doc.getMap<unknown>('meta');
          doc.transact(() => {
            const seed = session.files.length ? session.files : [{ path: lang?.file ?? 'main.js', content: lang?.starter ?? '' }];
            for (const f of seed) files.set(f.path, new Y.Text(f.content));
            meta.set('language', session.language);
            meta.set('activeFile', seed[0]?.path ?? 'main.js');
            if (session.questionId) meta.set('questionId', session.questionId);
          });
        }
        return { sessionId: session.id, doc, dirty: false, timer: null };
      })();
      s.pad.catch(() => {
        s.pad = null;
      });
    }
    return s.pad;
  };

  const flushPad = async (s: RoomState) => {
    if (!s.pad) return;
    const pad = await s.pad.catch(() => null);
    if (!pad || !pad.dirty) return;
    pad.dirty = false;
    const meta = pad.doc.getMap<unknown>('meta');
    const language = typeof meta.get('language') === 'string' ? (meta.get('language') as string) : null;
    const questionId = typeof meta.get('questionId') === 'string' && UUID.test(meta.get('questionId') as string) ? (meta.get('questionId') as string) : null;
    await service
      .persistCode(pad.sessionId, { ydoc: Y.encodeStateAsUpdate(pad.doc), files: filesOf(pad.doc), language, questionId })
      .catch((err: unknown) => logger.error({ err, interviewId: s.id }, 'code pad persist failed'));
  };

  const schedulePersist = (s: RoomState, pad: CodePad) => {
    pad.dirty = true;
    if (pad.timer) return;
    pad.timer = setTimeout(() => {
      pad.timer = null;
      void flushPad(s);
    }, 2000);
  };

  const admit = async (s: RoomState, peer: Peer) => {
    if (peer.admitted) return;
    peer.admitted = true;
    s.admittedKeys.add(memberKey(peer.member));
    await peer.socket.join(admittedRoom(s.id));
    if (peer.member.guestId && isStaff(peer)) await peer.socket.join(staffRoom(s.id));
    const others = admittedPeers(s).filter((p) => p.peerId !== peer.peerId);
    peer.socket.emit('room:admitted', { peers: others.map(publicPeer), state: roomState(s) });
    for (const other of others) other.socket.emit('peer:joined', { peer: publicPeer(peer) });
    broadcastWaiting(s);
    const admitted = admittedPeers(s);
    if (admitted.length >= 2 && admitted.some((p) => p.member.role === 'candidate') && admitted.some(isStaff)) {
      void service.setRoomStatus(s.id, 'live', admitted.find(isHost)?.member ?? admitted.find(isStaff)?.member);
    }
  };

  const dropRoom = (id: string) => {
    rooms.delete(id);
    void ownership.release(id);
  };

  const removePeer = (s: RoomState, peer: Peer) => {
    if (closing) return;
    s.peers.delete(peer.peerId);
    if (peer.admitted) nsp.to(admittedRoom(s.id)).emit('peer:left', { peerId: peer.peerId });
    broadcastWaiting(s);
    if (!s.peers.size) {
      s.closeTimer = setTimeout(() => {
        void flushPad(s).finally(() => {
          if (!s.peers.size) dropRoom(s.id);
        });
      }, 60_000);
      s.closeTimer.unref();
    }
  };

  nsp.on('connection', (socket: Socket) => {
    const member = socket.data.member as RoomMember;
    const peerId = socket.data.peerId as string;
    let state: RoomState | null = null;
    let peer: Peer | null = null;
    const limiter = new KeyedRateLimiter(ROOM_RATE_RULES);
    socket.use(([event, ...args], next) => {
      if (limiter.take(String(event))) return next();
      const ack = args.at(-1);
      if (typeof ack === 'function') (ack as Ack)({ ok: false, code: 'RATE_LIMITED', message: 'Slow down — too many requests' });
      if (limiter.droppedCount === MAX_DROPPED_MESSAGES) {
        logger.warn({ interviewId: member.interviewId, role: member.role, event }, 'interview room socket disconnected for flooding');
        socket.emit('room:error', { code: 'RATE_LIMITED', message: 'Disconnected for sending too many messages' });
        socket.disconnect(true);
      }
    });

    const ready = (async () => {
      const s = await getState(member);
      state = s;
      const p: Peer = { peerId, socket, member, admitted: false, media: { audio: false, video: false, screen: false, hand: false }, joinedAt: Date.now() };
      peer = p;
      for (const existing of s.peers.values()) {
        if (memberKey(existing.member) === memberKey(member)) {
          existing.socket.emit('room:replaced', { message: 'You joined from another tab or device' });
          existing.socket.disconnect(true);
        }
      }
      s.peers.set(peerId, p);
      if (isStaff(p) && !member.guestId) await socket.join(staffRoom(s.id));
      const info = await service.info(member);
      // Guests get the shared history only; panel chat reaches them live once admitted.
      const messages = await service.messages(s.id, member.guestId ? 'candidate' : member.role);
      // Candidates and external guests wait for the host; workspace staff walk straight in.
      const mustWait = (member.role === 'candidate' || Boolean(member.guestId)) && (s.locked || (s.waitingRoom && !s.admittedKeys.has(memberKey(member))));
      socket.emit('room:welcome', {
        self: publicPeer(p),
        info,
        messages,
        state: roomState(s),
        waiting: isStaff(p) && !member.guestId ? waitingPeers(s).filter((w) => w.peerId !== peerId).map(publicPeer) : [],
        mustWait,
      });
      if (mustWait) {
        socket.emit('room:waiting', { message: s.locked ? 'The host has locked the room' : 'The interviewer will let you in soon' });
        broadcastWaiting(s);
        void service.setRoomStatus(s.id, 'waiting');
        nsp.to(staffRoom(s.id)).emit('room:knock', { peer: publicPeer(p) });
      } else {
        await admit(s, p);
      }
    })().catch((error: unknown) => {
      logger.error({ err: error, interviewId: member.interviewId }, 'interview room join failed');
      socket.emit('room:error', { code: error instanceof AppError ? error.code : 'ROOM_ERROR', message: error instanceof Error ? error.message : 'Unable to join' });
      socket.disconnect(true);
    });

    const withPeer = <T>(fn: (s: RoomState, p: Peer, payload: T, ack?: Ack) => Promise<void> | void) => {
      return (payload: T, ack?: Ack) => {
        void ready
          .then(async () => {
            if (!state || !peer) throw new AppError('ROOM_NOT_READY', 'Still joining', 409);
            await fn(state, peer, payload, typeof ack === 'function' ? ack : undefined);
          })
          .catch((error: unknown) => fail(typeof ack === 'function' ? ack : undefined, error));
      };
    };
    const requireAdmitted = (p: Peer) => {
      if (!p.admitted) throw new AppError('ROOM_WAITING', 'Waiting to be admitted', 403);
    };
    const requireHost = (p: Peer) => {
      if (!isHost(p)) throw new AppError('ROOM_HOST_ONLY', 'Only the host can do this', 403);
    };
    const requireStaff = (p: Peer) => {
      if (!isStaff(p)) throw new AppError('RECRUIT_FORBIDDEN', 'Interviewers only', 403);
    };
    /** Workspace staff only: external guests never decide who enters the room. */
    const requireInternal = (p: Peer) => {
      if (!isStaff(p) || p.member.guestId) throw new AppError('RECRUIT_FORBIDDEN', 'Only the interview team can do this', 403);
    };

    // --- Presence & media --------------------------------------------------------
    socket.on(
      'room:media',
      withPeer<Partial<Media>>((s, p, payload, ack) => {
        for (const key of ['audio', 'video', 'screen', 'hand'] as const) {
          if (typeof payload?.[key] === 'boolean') p.media[key] = payload[key] as boolean;
        }
        if (p.admitted) socket.to(admittedRoom(s.id)).emit('peer:updated', { peer: publicPeer(p) });
        ack?.({ ok: true });
      }),
    );

    socket.on(
      'rtc:signal',
      withPeer<{ to?: string; data?: unknown }>((s, p, payload) => {
        requireAdmitted(p);
        const target = typeof payload?.to === 'string' ? s.peers.get(payload.to) : undefined;
        if (!target || !target.admitted) return;
        const size = JSON.stringify(payload.data ?? null).length;
        if (size > 64 * 1024) return;
        target.socket.emit('rtc:signal', { from: p.peerId, data: payload.data });
      }),
    );

    // --- Host controls -------------------------------------------------------------
    socket.on(
      'host:admit',
      withPeer<{ peerId?: string; all?: boolean }>(async (s, p, payload, ack) => {
        requireInternal(p);
        const targets = payload?.all ? waitingPeers(s) : [s.peers.get(payload?.peerId ?? '')].filter((x): x is Peer => Boolean(x));
        for (const t of targets) await admit(s, t);
        ack?.({ ok: true });
      }),
    );
    socket.on(
      'host:deny',
      withPeer<{ peerId?: string }>((s, p, payload, ack) => {
        requireInternal(p);
        const target = s.peers.get(payload?.peerId ?? '');
        if (target && !target.admitted) {
          target.socket.emit('room:denied', { message: 'The host declined your request to join' });
          target.socket.disconnect(true);
        }
        ack?.({ ok: true });
      }),
    );
    socket.on(
      'host:mute',
      withPeer<{ peerId?: string; kind?: 'audio' | 'video' }>((s, p, payload, ack) => {
        requireHost(p);
        const target = s.peers.get(payload?.peerId ?? '');
        if (target) target.socket.emit('control:mute', { kind: payload?.kind === 'video' ? 'video' : 'audio', by: p.member.name });
        ack?.({ ok: true });
      }),
    );
    socket.on(
      'host:mute-all',
      withPeer<unknown>((s, p, _payload, ack) => {
        requireHost(p);
        socket.to(admittedRoom(s.id)).emit('control:mute', { kind: 'audio', by: p.member.name });
        ack?.({ ok: true });
      }),
    );
    socket.on(
      'host:remove',
      withPeer<{ peerId?: string }>((s, p, payload, ack) => {
        requireHost(p);
        const target = s.peers.get(payload?.peerId ?? '');
        if (target && target.peerId !== p.peerId) {
          s.admittedKeys.delete(memberKey(target.member));
          target.socket.emit('room:removed', { message: `${p.member.name} removed you from the room` });
          target.socket.disconnect(true);
        }
        ack?.({ ok: true });
      }),
    );
    socket.on(
      'host:lock',
      withPeer<{ locked?: boolean }>((s, p, payload, ack) => {
        requireHost(p);
        s.locked = payload?.locked === true;
        nsp.to(admittedRoom(s.id)).emit('room:state', roomState(s));
        ack?.({ ok: true });
      }),
    );
    socket.on(
      'host:coding',
      withPeer<{ open?: boolean }>((s, p, payload, ack) => {
        requireStaff(p);
        s.codingOpen = payload?.open === true;
        nsp.to(admittedRoom(s.id)).emit('room:state', roomState(s));
        ack?.({ ok: true });
      }),
    );
    socket.on(
      'host:end',
      withPeer<unknown>(async (s, p, _payload, ack) => {
        requireHost(p);
        await flushPad(s);
        await service.setRoomStatus(s.id, 'ended', p.member);
        nsp.to(admittedRoom(s.id)).emit('room:ended', { by: p.member.name });
        for (const w of waitingPeers(s)) w.socket.emit('room:ended', { by: p.member.name });
        ack?.({ ok: true });
        setTimeout(() => {
          for (const other of s.peers.values()) other.socket.disconnect(true);
          dropRoom(s.id);
        }, 1500);
      }),
    );

    // --- Chat -----------------------------------------------------------------------
    socket.on(
      'chat:send',
      withPeer<{ body?: string; channel?: 'all' | 'panel' }>(async (s, p, payload, ack) => {
        requireAdmitted(p);
        const channel = payload?.channel === 'panel' ? 'panel' : 'all';
        const message = await service.addMessage(p.member, channel, String(payload?.body ?? ''));
        if (channel === 'panel') nsp.to(staffRoom(s.id)).emit('chat:message', message);
        else nsp.to(admittedRoom(s.id)).emit('chat:message', message);
        ack?.({ ok: true, data: message });
      }),
    );
    socket.on(
      'chat:typing',
      withPeer<{ channel?: 'all' | 'panel' }>((s, p, payload) => {
        if (!p.admitted) return;
        const target = payload?.channel === 'panel' ? staffRoom(s.id) : admittedRoom(s.id);
        socket.to(target).emit('chat:typing', { peerId: p.peerId, name: p.member.name, channel: payload?.channel === 'panel' ? 'panel' : 'all' });
      }),
    );
    // Files are uploaded over HTTP first; sharing publishes one as a chat message.
    const filesService = () => {
      if (!deps.files) throw new AppError('ROOM_FILES_UNAVAILABLE', 'File sharing is not available', 503);
      return deps.files;
    };
    const channelRoom = (s: RoomState, channel: RoomChannel | null) => (channel === 'panel' ? staffRoom(s.id) : admittedRoom(s.id));
    socket.on(
      'chat:share',
      withPeer<{ fileId?: string; channel?: RoomChannel }>(async (s, p, payload, ack) => {
        requireAdmitted(p);
        const fileId = String(payload?.fileId ?? '');
        if (!UUID.test(fileId)) throw new AppError('INVALID_FILE', 'Invalid file', 422);
        const channel: RoomChannel = payload?.channel === 'panel' ? 'panel' : 'all';
        const message = await filesService().share(p.member, fileId, channel);
        nsp.to(channelRoom(s, channel)).emit('chat:message', message);
        ack?.({ ok: true, data: message });
      }),
    );
    socket.on(
      'chat:unshare',
      withPeer<{ fileId?: string }>(async (s, p, payload, ack) => {
        requireAdmitted(p);
        const fileId = String(payload?.fileId ?? '');
        if (!UUID.test(fileId)) throw new AppError('INVALID_FILE', 'Invalid file', 422);
        const removed = await filesService().remove(p.member, fileId);
        if (removed.messageId) nsp.to(channelRoom(s, removed.channel)).emit('chat:file-removed', { messageId: removed.messageId, fileId });
        ack?.({ ok: true, data: removed });
      }),
    );

    // --- Collaborative code -----------------------------------------------------------
    socket.on(
      'code:join',
      withPeer<unknown>(async (s, p, _payload, ack) => {
        requireAdmitted(p);
        if (!isStaff(p) && !s.codingOpen) throw new AppError('CODING_CLOSED', 'The interviewer has not opened the code editor yet', 409);
        const pad = await loadPad(s);
        await socket.join(codeRoom(s.id));
        ack?.({ ok: true, data: { sessionId: pad.sessionId, update: Buffer.from(Y.encodeStateAsUpdate(pad.doc)).toString('base64') } });
      }),
    );
    socket.on(
      'code:update',
      withPeer<{ update?: string }>(async (s, p, payload) => {
        requireAdmitted(p);
        if (!socket.rooms.has(codeRoom(s.id)) || typeof payload?.update !== 'string') return;
        if (p.member.role === 'observer') return;
        const bytes = Buffer.from(payload.update, 'base64');
        if (!bytes.length || bytes.length > MAX_UPDATE_BYTES) return;
        const pad = await loadPad(s);
        try {
          Y.applyUpdate(pad.doc, new Uint8Array(bytes), 'remote');
        } catch {
          return;
        }
        socket.to(codeRoom(s.id)).emit('code:update', { update: payload.update });
        schedulePersist(s, pad);
      }),
    );
    socket.on(
      'code:awareness',
      withPeer<{ update?: string }>((s, p, payload) => {
        if (!p.admitted || typeof payload?.update !== 'string' || payload.update.length > 64 * 1024) return;
        socket.to(codeRoom(s.id)).emit('code:awareness', { update: payload.update });
      }),
    );
    socket.on(
      'code:run',
      withPeer<{ language?: string; stdin?: string; mode?: 'run' | 'test' | 'submit'; entry?: string }>(async (s, p, payload, ack) => {
        requireAdmitted(p);
        if (p.member.role === 'observer') throw new AppError('RECRUIT_FORBIDDEN', 'Observers cannot run code', 403);
        const pad = await loadPad(s);
        const meta = pad.doc.getMap<unknown>('meta');
        const language = typeof payload?.language === 'string' ? payload.language : String(meta.get('language') ?? 'javascript');
        const questionId = typeof meta.get('questionId') === 'string' ? (meta.get('questionId') as string) : null;
        const files = filesOf(pad.doc);
        if (!files.length) throw new AppError('NO_CODE', 'Nothing to run yet', 422);
        nsp.to(codeRoom(s.id)).emit('code:running', { by: p.member.name, language });
        const mode = payload?.mode === 'test' || payload?.mode === 'submit' ? payload.mode : 'run';
        let result: ExecutionSummary;
        try {
          result = await service.runCode(p.member, pad.sessionId, questionId, {
            language,
            files,
            entry: typeof payload?.entry === 'string' ? payload.entry : (meta.get('activeFile') as string | undefined) ?? null,
            stdin: typeof payload?.stdin === 'string' ? payload.stdin.slice(0, 100_000) : '',
            mode: questionId ? mode : 'run',
          });
        } catch (error) {
          nsp.to(codeRoom(s.id)).emit('code:run-failed', { by: p.member.name, message: error instanceof Error ? error.message : 'Run failed' });
          throw error;
        }
        const event = { by: p.member.name, byRole: p.member.role, language, at: new Date().toISOString() };
        const staffView = { ...event, result };
        const candidateView = { ...event, result: redactForCandidate(result) };
        for (const other of s.peers.values()) {
          if (!other.socket.rooms.has(codeRoom(s.id))) continue;
          other.socket.emit('code:result', isStaff(other) ? staffView : candidateView);
        }
        ack?.({ ok: true, data: isStaff(p) ? result : redactForCandidate(result) });
      }),
    );
    socket.on(
      'code:snapshot',
      withPeer<{ label?: string }>(async (s, p, payload, ack) => {
        requireStaff(p);
        const pad = await loadPad(s);
        const snap = await service.snapshot(pad.sessionId, String(payload?.label ?? `Snapshot ${new Date().toLocaleTimeString('en-GB')}`), filesOf(pad.doc), p.member);
        nsp.to(staffRoom(s.id)).emit('code:snapshot', snap);
        ack?.({ ok: true, data: snap });
      }),
    );

    // --- Recording consent ---------------------------------------------------------------
    socket.on(
      'rec:request',
      withPeer<unknown>(async (s, p, _payload, ack) => {
        requireHost(p);
        const rec = await service.requestRecording(p.member);
        s.recording = { id: rec.id, status: 'pending_consent' };
        nsp.to(admittedRoom(s.id)).emit('rec:consent-request', { recordingId: rec.id, requestedBy: p.member.name });
        nsp.to(admittedRoom(s.id)).emit('room:state', roomState(s));
        ack?.({ ok: true, data: rec });
      }),
    );
    socket.on(
      'rec:consent',
      withPeer<{ recordingId?: string; accept?: boolean }>(async (s, p, payload, ack) => {
        requireAdmitted(p);
        if (!s.recording || s.recording.id !== payload?.recordingId) throw new AppError('NO_RECORDING_REQUEST', 'There is no pending recording request', 409);
        const required = admittedPeers(s).length;
        const result = await service.consent(p.member, s.recording.id, payload?.accept === true, required);
        s.recording = { id: s.recording.id, status: result.status };
        if (result.status === 'recording') nsp.to(admittedRoom(s.id)).emit('rec:started', { recordingId: s.recording.id });
        else if (result.status === 'declined') {
          nsp.to(admittedRoom(s.id)).emit('rec:declined', { recordingId: s.recording.id, by: p.member.name });
          s.recording = null;
        } else nsp.to(staffRoom(s.id)).emit('rec:consents', { recordingId: s.recording.id, consents: result.consents });
        nsp.to(admittedRoom(s.id)).emit('room:state', roomState(s));
        ack?.({ ok: true, data: result });
      }),
    );
    socket.on(
      'rec:stop',
      withPeer<unknown>(async (s, p, _payload, ack) => {
        requireHost(p);
        if (s.recording) {
          await service.stopRecording(p.member, s.recording.id);
          nsp.to(admittedRoom(s.id)).emit('rec:stopped', { recordingId: s.recording.id });
          s.recording = null;
          nsp.to(admittedRoom(s.id)).emit('room:state', roomState(s));
        }
        ack?.({ ok: true });
      }),
    );

    socket.on('disconnect', () => {
      void ready.finally(() => {
        if (state && peer && state.peers.get(peer.peerId) === peer) removePeer(state, peer);
      });
    });
  });

  return {
    presence(interviewIds) {
      const wanted = interviewIds ? new Set(interviewIds) : null;
      return [...rooms.values()]
        .filter((s) => s.peers.size > 0 && (!wanted || wanted.has(s.id)))
        .map((s) => ({
          interviewId: s.id,
          locked: s.locked,
          codingOpen: s.codingOpen,
          recording: s.recording?.status === 'recording',
          peers: [...s.peers.values()].map((p) => ({
            name: p.member.name,
            role: p.member.role,
            guest: Boolean(p.member.guestId),
            admitted: p.admitted,
            audio: p.media.audio,
            video: p.media.video,
            screen: p.media.screen,
            joinedAt: new Date(p.joinedAt).toISOString(),
          })),
        }));
    },
    async shutdown() {
      closing = true;
      clearInterval(refreshTimer);
      const all = [...rooms.values()];
      await Promise.all(
        all.map(async (s) => {
          if (s.closeTimer) clearTimeout(s.closeTimer);
          const pad = s.pad ? await s.pad.catch(() => null) : null;
          if (pad?.timer) clearTimeout(pad.timer);
          await flushPad(s);
          for (const p of s.peers.values()) {
            p.socket.emit('room:server-restart', { message: 'The interview server is restarting — reconnecting…' });
            p.socket.disconnect(true);
          }
          rooms.delete(s.id);
          await ownership.release(s.id);
        }),
      );
      await ownership.close();
      if (all.length) logger.info({ rooms: all.length }, 'interview rooms persisted for shutdown');
    },
  };
}
