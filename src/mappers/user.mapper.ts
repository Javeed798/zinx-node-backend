import { User } from '../entities/user.js';
import { UserRecord } from '../persistence/user.record.js';
import type { Mapper } from '../ports/mapper.port.js';

export class UserMapper implements Mapper<User, UserRecord> {
  toDomain(row: UserRecord): User {
    return User.rehydrate(
      {
        id: row.id,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        version: row.version,
      },
      {
        email: row.email,
        passwordHash: row.passwordHash,
        firstName: row.firstName,
        lastName: row.lastName,
        phone: row.phone,
        emailVerifiedAt: row.emailVerifiedAt,
        failedLoginCount: row.failedLoginCount,
        lockedUntil: row.lockedUntil,
        lastLoginAt: row.lastLoginAt,
        passwordChangedAt: row.passwordChangedAt,
        timezone: row.timezone,
        locale: row.locale,
        organizationId: row.organizationId,
        lastWorkspaceId: row.lastWorkspaceId,
        isPlatformOwner: row.isPlatformOwner,
        mustChangePassword: row.mustChangePassword,
        loginEnabled: row.loginEnabled ?? true,
      },
    );
  }

  toRow(entity: User): UserRecord {
    const row = new UserRecord();
    row.id = entity.id;
    row.email = entity.email;
    row.passwordHash = entity.passwordHash;
    row.firstName = entity.firstName;
    row.lastName = entity.lastName;
    row.phone = entity.phone;
    row.emailVerifiedAt = entity.emailVerifiedAt;
    row.failedLoginCount = entity.failedLoginCount;
    row.lockedUntil = entity.lockedUntil;
    row.lastLoginAt = entity.lastLoginAt;
    row.passwordChangedAt = entity.passwordChangedAt;
    row.timezone = entity.timezone;
    row.locale = entity.locale;
    row.organizationId = entity.organizationId;
    row.lastWorkspaceId = entity.lastWorkspaceId;
    row.isPlatformOwner = entity.isPlatformOwner;
    row.mustChangePassword = entity.mustChangePassword;
    row.loginEnabled = entity.loginEnabled;
    row.version = entity.version;
    row.createdAt = entity.createdAt;
    row.updatedAt = entity.updatedAt;
    row.deletedAt = entity.deletedAt;
    return row;
  }
}
