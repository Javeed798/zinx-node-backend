import { DomainError } from '../errors/domain-error.js';

export interface BaseEntityProps<TId> {
  readonly id: TId;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly deletedAt: Date | null;
  readonly version: number;
}

export abstract class BaseEntity<TId> {
  readonly id: TId;
  protected _createdAt: Date;
  protected _updatedAt: Date;
  protected _deletedAt: Date | null;
  protected _version: number;
  private _storedVersion: number;

  protected constructor(props: BaseEntityProps<TId>) {
    this.id = props.id;
    this._createdAt = props.createdAt;
    this._updatedAt = props.updatedAt;
    this._deletedAt = props.deletedAt;
    this._version = props.version;
    this._storedVersion = props.version;
  }

  get createdAt(): Date {
    return this._createdAt;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  get deletedAt(): Date | null {
    return this._deletedAt;
  }

  get version(): number {
    return this._version;
  }

  get storedVersion(): number {
    return this._storedVersion;
  }

  markStored(): void {
    this._storedVersion = this._version;
  }

  get isDeleted(): boolean {
    return this._deletedAt !== null;
  }

  equals(other: BaseEntity<TId> | null | undefined): boolean {
    if (other === this) {
      return true;
    }

    if (other === null || other === undefined) {
      return false;
    }

    if (other.constructor !== this.constructor) {
      return false;
    }

    return other.id === this.id;
  }

  protected touch(now: Date): void {
    this._updatedAt = now;
    this._version += 1;
  }

  protected markDeleted(now: Date): void {
    if (this._deletedAt !== null) {
      throw new DomainError('ALREADY_DELETED', 'Record is already deleted', {
        id: this.id,
      });
    }

    this._deletedAt = now;
    this.touch(now);
  }

  protected markRestored(now: Date): void {
    if (this._deletedAt === null) {
      throw new DomainError('NOT_DELETED', 'Record is not deleted', {
        id: this.id,
      });
    }

    this._deletedAt = null;
    this.touch(now);
  }
}
