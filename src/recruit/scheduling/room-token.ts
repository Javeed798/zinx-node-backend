import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { AppConfig } from '../../config/app-config.js';

/**
 * Candidate room links are HMAC(secret, interviewId:salt). The salt lives in `ats_interviews.join_token_hash`,
 * so every email (invite, reminder, reschedule) carries the same link, and rotating the salt revokes it.
 */
export class RoomTokens {
  private readonly secret: string;

  constructor(config: AppConfig) {
    this.secret = process.env.CANDIDATE_JWT_SECRET?.trim() || `${config.jwtAccessSecret}:interview-room`;
  }

  newSalt(): string {
    return randomBytes(12).toString('hex');
  }

  token(interviewId: string, salt: string): string {
    return createHmac('sha256', this.secret).update(`${interviewId}:${salt}`).digest('base64url').slice(0, 40);
  }

  verify(interviewId: string, salt: string | null, token: string): boolean {
    if (!salt || !token) return false;
    const expected = Buffer.from(this.token(interviewId, salt));
    const given = Buffer.from(token);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}
