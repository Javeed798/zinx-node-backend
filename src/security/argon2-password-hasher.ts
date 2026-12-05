import { argon2id, hash, verify } from 'argon2';

import type { Logger } from '../common/logger.js';
import { AppError } from '../errors/app-error.js';
import type { PasswordHasher } from '../ports/password-hasher.port.js';

const DUMMY_PLAIN = 'zinx-timing-dummy-not-a-real-password';

export class Argon2PasswordHasher implements PasswordHasher {
  private dummyHash: string | null = null;

  constructor(private readonly logger: Logger) {}

  async hash(plain: string): Promise<string> {
    try {
      return await hash(plain, {
        type: argon2id,
        memoryCost: 19456,
        timeCost: 2,
        parallelism: 1,
      });
    } catch (error) {
      this.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'password hash failed',
      );
      throw new AppError('PASSWORD_HASH_FAILED', 'Could not hash password', 500);
    }
  }

  async verify(storedHash: string | null, plain: string): Promise<boolean> {
    const target = storedHash ?? (await this.dummy());

    try {
      return await verify(target, plain);
    } catch {
      return false;
    }
  }

  private async dummy(): Promise<string> {
    if (this.dummyHash === null) {
      this.dummyHash = await this.hash(DUMMY_PLAIN);
    }

    return this.dummyHash;
  }
}
