import { Redis } from 'ioredis';

const CHANNEL = 'zinx:realtime';

export type RealtimeEnvelope = {
  room: string;
  event: string;
  payload: unknown;
};

let publisher: Redis | null = null;

export function bindRealtimeBus(redisUrl: string): void {
  if (publisher || !redisUrl) return;
  publisher = new Redis(redisUrl, {
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
    lazyConnect: false,
  });
  publisher.on('error', () => {
    /* The collab process still serves clients that are connected to it directly. */
  });
}

export function publishRealtime(envelope: RealtimeEnvelope): void {
  if (!publisher) return;
  void publisher.publish(CHANNEL, JSON.stringify(envelope)).catch(() => undefined);
}

export function subscribeRealtime(
  redisUrl: string,
  onEnvelope: (envelope: RealtimeEnvelope) => void,
): Redis | null {
  if (!redisUrl) return null;
  const subscriber = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
  });
  subscriber.on('error', () => undefined);
  subscriber.on('message', (_channel, raw) => {
    try {
      const envelope = JSON.parse(raw) as RealtimeEnvelope;
      if (typeof envelope?.room === 'string' && typeof envelope?.event === 'string') {
        onEnvelope(envelope);
      }
    } catch {
      /* ignore malformed payloads */
    }
  });
  void subscriber.subscribe(CHANNEL);
  return subscriber;
}
