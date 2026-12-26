import { createHash, randomBytes } from 'node:crypto';

/**
 * Guest room links carry a random token (only its SHA-256 is stored), prefixed so the room can tell it
 * apart from the candidate's HMAC link on the same `?t=` parameter.
 */
const PREFIX = 'g_';

export const GuestTokens = {
  generate(): { token: string; hash: string } {
    const token = `${PREFIX}${randomBytes(24).toString('base64url')}`;
    return { token, hash: GuestTokens.hash(token) };
  },
  hash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  },
  is(token: string): boolean {
    return token.startsWith(PREFIX) && token.length > PREFIX.length + 20;
  },
};
