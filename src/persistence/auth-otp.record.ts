import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { AuthOtpPurpose } from '../types/nav.js';

@Entity({ name: 'core_auth_otps' })
export class AuthOtpRecord {
  @PrimaryColumn('uuid')
  id!: string;

  @Column({ type: 'uuid', name: 'user_id' })
  userId!: string;

  @Column({ type: 'text' })
  purpose!: AuthOtpPurpose;

  @Column({ type: 'text', name: 'code_hash' })
  codeHash!: string;

  @Column({ type: 'timestamptz', name: 'expires_at' })
  expiresAt!: Date;

  @Column({ type: 'timestamptz', name: 'consumed_at', nullable: true })
  consumedAt!: Date | null;

  @Column({ type: 'int', name: 'attempt_count' })
  attemptCount!: number;

  @Column({ type: 'timestamptz', name: 'created_at' })
  createdAt!: Date;
}
