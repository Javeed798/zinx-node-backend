import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signs values that travel in public links (unsubscribe, email open/click tracking), so the
 * links cannot be forged for other candidates or turned into an open redirect.
 * The purpose is part of the MAC: a token minted for one use is useless for another.
 */
export class LinkSigner {
  readonly #secret: string;

  constructor(secret: string) {
    if (secret.length < 16) throw new Error('LinkSigner needs a secret of at least 16 characters');
    this.#secret = secret;
  }

  mac(purpose: string, value: string): string {
    return createHmac('sha256', this.#secret).update(`${purpose}\n${value}`).digest('base64url').slice(0, 32);
  }

  /** `value.mac`, for values without dots (ids). */
  sign(purpose: string, value: string): string {
    return `${value}.${this.mac(purpose, value)}`;
  }

  verify(purpose: string, token: string): string | null {
    const at = token.lastIndexOf('.');
    if (at <= 0) return null;
    const value = token.slice(0, at);
    return this.check(purpose, value, token.slice(at + 1)) ? value : null;
  }

  check(purpose: string, value: string, mac: string): boolean {
    const expected = Buffer.from(this.mac(purpose, value));
    const given = Buffer.from(mac);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}
