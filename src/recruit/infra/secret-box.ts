import { decryptJson, encryptJson } from '../../services/automation-crypto.js';

/**
 * Encrypts small secrets at rest (AES-256-GCM). The key comes from
 * `RECRUIT_SECRETS_KEY`, or is derived from the access-token secret so development
 * works without extra configuration. Rotating the key requires re-sealing stored secrets.
 */
export class SecretBox {
  private readonly key: string;

  constructor(base: { jwtAccessSecret: string }, override = process.env.RECRUIT_SECRETS_KEY?.trim()) {
    this.key = override || `${base.jwtAccessSecret}:recruit-secrets:v1`;
  }

  seal(secret: string): string {
    return encryptJson(this.key, { s: secret });
  }

  open(ciphertext: string): string {
    const value = decryptJson(this.key, ciphertext).s;
    if (typeof value !== 'string') throw new Error('Sealed secret is malformed');
    return value;
  }
}
