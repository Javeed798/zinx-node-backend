import { randomBytes } from 'node:crypto';

import type {
  AuditQuery,
  DeviceBody,
  DevicePatch,
  SettingsBody,
} from '../../../dtos/people/time/attendance.schema.js';
import { ConflictError } from '../../../errors/conflict-error.js';
import { DomainError } from '../../../errors/domain-error.js';
import { NotFoundError } from '../../../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../../../http/page.js';
import type { UnitOfWork } from '../../../platform/sql/unit-of-work.js';
import { AttendanceSettingsRepository } from '../../../repositories/people/time/attendance-settings.repository.js';
import type { Actor } from '../../../types/actor.js';
import { ATTENDANCE_SLUG, type TimeAccess } from './time-access.js';

function qrToken(): string {
  return randomBytes(18).toString('base64url');
}

/** Attendance settings, QR stations / biometric readers, and the audit trail. */
export class AttendanceSettingsService {
  private readonly repo = new AttendanceSettingsRepository();

  constructor(
    private readonly sql: UnitOfWork,
    private readonly access: TimeAccess,
  ) {}

  async getSettings(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      const settings = await this.repo.get(tx, workspaceId);
      const locations = await this.access.employees.locations(tx, workspaceId);
      return { settings, locations };
    });
  }

  async updateSettings(actor: Actor, workspaceId: string, body: SettingsBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
      const current = await this.repo.get(tx, workspaceId);
      const next = { ...current, ...body };

      if (next.geofencingEnabled) {
        const locations = await this.access.employees.locations(tx, workspaceId);
        const hasCenter = next.geofenceCenterLat !== null && next.geofenceCenterLng !== null;
        if (locations.length === 0 && !hasCenter) {
          throw new DomainError(
            'GEOFENCE_NOT_CONFIGURED',
            'Add an attendance-enabled work location (with coordinates) or a geofence centre before turning geofencing on',
          );
        }
      }
      if ((next.geofenceCenterLat === null) !== (next.geofenceCenterLng === null)) {
        throw new DomainError('GEOFENCE_CENTER_INCOMPLETE', 'Set both latitude and longitude for the geofence centre');
      }

      const settings = await this.repo.upsert(tx, workspaceId, actor.userId, body);
      await this.repo.audit(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'SETTINGS_UPDATE',
        metadata: { changed: Object.keys(body) },
      });
      return { settings };
    });
  }

  // --- Devices ---------------------------------------------------------------------------

  async listDevices(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
      return { items: await this.repo.listDevices(tx, workspaceId) };
    });
  }

  async createDevice(actor: Actor, workspaceId: string, body: DeviceBody) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
      const code = body.code ?? (body.kind === 'qr' ? qrToken() : undefined);
      if (code === undefined) {
        throw new DomainError('DEVICE_CODE_REQUIRED', 'Biometric readers need the device id printed on the reader');
      }
      if ((await this.repo.findDeviceByCode(tx, workspaceId, body.kind, code)) !== null) {
        throw new ConflictError('DEVICE_CODE_TAKEN', 'A device with this code already exists');
      }
      const id = await this.repo.insertDevice(tx, {
        workspaceId,
        kind: body.kind,
        name: body.name,
        code,
        locationId: body.locationId ?? null,
        createdBy: actor.userId,
      });
      await this.repo.audit(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'DEVICE_CREATE',
        metadata: { deviceId: id, kind: body.kind, name: body.name },
      });
      return { device: await this.repo.findDevice(tx, workspaceId, id) };
    });
  }

  async updateDevice(actor: Actor, workspaceId: string, id: string, body: DevicePatch) {
    return this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
      const device = await this.repo.findDevice(tx, workspaceId, id);
      if (device === null) throw new NotFoundError('Device', id);
      await this.repo.updateDevice(tx, id, {
        name: body.name,
        locationId: body.locationId,
        isActive: body.isActive,
        code: body.rotateCode && device.kind === 'qr' ? qrToken() : undefined,
      });
      await this.repo.audit(tx, {
        workspaceId,
        actorId: actor.userId,
        action: 'DEVICE_UPDATE',
        metadata: { deviceId: id, changed: Object.keys(body) },
      });
      return { device: await this.repo.findDevice(tx, workspaceId, id) };
    });
  }

  async deleteDevice(actor: Actor, workspaceId: string, id: string): Promise<void> {
    await this.sql.run(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
      if ((await this.repo.findDevice(tx, workspaceId, id)) === null) throw new NotFoundError('Device', id);
      await this.repo.deleteDevice(tx, id);
      await this.repo.audit(tx, { workspaceId, actorId: actor.userId, action: 'DEVICE_DELETE', metadata: { deviceId: id } });
    });
  }

  // --- Audit -----------------------------------------------------------------------------

  async audit(actor: Actor, workspaceId: string, query: AuditQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      const scope = await this.access.access.scope(tx, actor, workspaceId, ATTENDANCE_SLUG);
      this.access.access.requireHr(scope);
      const found = await this.repo.listAudit(tx, workspaceId, query, page);
      return pageOf(found.items, found.total, page);
    });
  }
}
