import { randomUUID } from 'node:crypto';

import type {
  ContactBulkBody,
  ContactImportBody,
  ContactMergeBody,
  ContactNoteBody,
  CreateContactBody,
  CreateContactListBody,
  CrmContactListQuery,
  UpdateContactBody,
  UpdateContactListBody,
} from '../dtos/crm-contact.schema.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { pageOf, type PageQuery } from '../http/page.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import { CrmCompanyRepository } from '../repositories/crm.repository.js';
import {
  CrmContactActivityRepository,
  CrmContactListRepository,
  CrmContactRepository,
  CrmImportJobRepository,
  type ContactListFilterInput,
} from '../repositories/crm-contact.repository.js';
import { CrmLookupRepository } from '../repositories/crm-lookup.repository.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import { csvCell } from '../services/people/workflow-common.js';
import type { Actor } from '../types/actor.js';

const AVATAR_COLORS = ['violet', 'sky', 'emerald', 'amber', 'rose', 'indigo', 'cyan', 'orange'];

function pickAvatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h + name.charCodeAt(i)) % AVATAR_COLORS.length;
  return AVATAR_COLORS[h]!;
}

function normalizeEmail(v: string | null | undefined): string | null {
  if (v === undefined || v === null || v === '') return null;
  return v;
}

function rowToContactBody(row: Record<string, unknown>): CreateContactBody {
  const str = (k: string) => {
    const v = row[k];
    return typeof v === 'string' ? v.trim() : v === undefined || v === null ? undefined : String(v);
  };
  return {
    firstName: str('firstName') ?? str('first_name') ?? '',
    lastName: str('lastName') ?? str('last_name') ?? '',
    email: normalizeEmail(str('email') ?? null),
    phone: str('phone') ?? null,
    mobilePhone: str('mobilePhone') ?? str('mobile_phone') ?? null,
    jobTitle: str('jobTitle') ?? str('job_title') ?? null,
    department: str('department') ?? null,
    leadSource: str('leadSource') ?? str('lead_source') ?? null,
    lifecycleStatus: (str('lifecycleStatus') ?? str('lifecycle_status') ?? 'lead') as CreateContactBody['lifecycleStatus'],
    street: str('street') ?? null,
    city: str('city') ?? null,
    stateRegion: str('stateRegion') ?? str('state_region') ?? null,
    postalCode: str('postalCode') ?? str('postal_code') ?? null,
    countryCode: str('countryCode') ?? str('country_code') ?? null,
    companyId: undefined,
  } as CreateContactBody;
}

export class CrmContactService {
  private readonly contacts = new CrmContactRepository();
  private readonly lists = new CrmContactListRepository();
  private readonly activities = new CrmContactActivityRepository();
  private readonly imports = new CrmImportJobRepository();
  private readonly companies = new CrmCompanyRepository();
  private readonly lookups = new CrmLookupRepository();
  private readonly projects = new ProjectRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async filterOptions(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return this.contacts.listFilterFacets(tx, workspaceId);
    });
  }

  async summary(actor: Actor, workspaceId: string, scope: 'mine' | 'all') {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const ownerUserId = scope === 'mine' ? actor.userId : null;
      const row = await this.contacts.summary(tx, workspaceId, ownerUserId);
      return {
        total: Number(row?.total ?? 0),
        leads: Number(row?.leads ?? 0),
        prospects: Number(row?.prospects ?? 0),
        customers: Number(row?.customers ?? 0),
        partners: Number(row?.partners ?? 0),
        archived: Number(row?.archived ?? 0),
        followUpSoon: Number(row?.withFollowUp ?? 0),
        recentlyAdded: Number(row?.recentlyAdded ?? 0),
      };
    });
  }

  async list(actor: Actor, workspaceId: string, query: CrmContactListQuery, page: PageQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const filter = await this.resolveListFilter(tx, workspaceId, query, actor.userId);
      const found = await this.contacts.list(tx, workspaceId, filter, page.pageSize, page.offset);
      return pageOf(found.items, found.total, page);
    });
  }

  async get(actor: Actor, workspaceId: string, id: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const row = await this.contacts.find(tx, workspaceId, id);
      if (row === null) throw new NotFoundError('Contact', id);
      const stats = await this.contacts.stats(tx, workspaceId, id);
      return { ...row, stats };
    });
  }

  async listConsents(actor: Actor, workspaceId: string, contactId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.contacts.find(tx, workspaceId, contactId)) === null) throw new NotFoundError('Contact', contactId);
      return this.lookups.listConsents(tx, contactId);
    });
  }

  async create(actor: Actor, workspaceId: string, body: CreateContactBody) {
    const id = randomUUID();
    const email = normalizeEmail(body.email ?? null);
    const secondaryEmail = normalizeEmail(body.secondaryEmail ?? null);
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      await this.lookups.ensureDefaults(tx, workspaceId);
      await this.assertEmailUnique(tx, workspaceId, email, null);
      if (body.companyId) await this.assertCompany(tx, workspaceId, body.companyId);
      const lead = body.leadSourceId ? await this.resolveLeadSourceId(tx, workspaceId, body.leadSourceId) : {};
      const displayName = `${body.firstName} ${body.lastName}`;
      await this.contacts.insert(tx, {
        id,
        workspaceId,
        ...body,
        ...lead,
        email,
        secondaryEmail,
        ownerUserId: body.ownerUserId ?? actor.userId,
        tags: body.tags ?? [],
        avatarColor: body.avatarColor ?? pickAvatarColor(displayName),
        createdBy: actor.userId,
        updatedBy: actor.userId,
      });
      await this.recordConsentChanges(tx, id, actor.userId, null, {
        doNotEmail: body.doNotEmail,
        emailOptIn: body.emailOptIn,
      });
    });
    return this.get(actor, workspaceId, id);
  }

  async update(actor: Actor, workspaceId: string, id: string, body: UpdateContactBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const existing = await this.contacts.find(tx, workspaceId, id);
      if (existing === null) throw new NotFoundError('Contact', id);
      const patch: Record<string, unknown> = { ...body };
      delete patch.archived;
      if (body.email !== undefined) patch.email = normalizeEmail(body.email ?? null);
      if (body.secondaryEmail !== undefined) patch.secondaryEmail = normalizeEmail(body.secondaryEmail ?? null);
      if (body.archived !== undefined) patch.archivedAt = body.archived ? new Date().toISOString() : null;
      if (body.companyId) await this.assertCompany(tx, workspaceId, body.companyId);
      if (typeof body.email === 'string' && body.email.length > 0) {
        await this.assertEmailUnique(tx, workspaceId, body.email, id);
      }
      if (body.leadSourceId !== undefined) {
        if (body.leadSourceId) {
          Object.assign(patch, await this.resolveLeadSourceId(tx, workspaceId, body.leadSourceId));
        } else {
          patch.leadSourceId = null;
        }
      }
      patch.updatedBy = actor.userId;
      await this.recordConsentChanges(tx, id, actor.userId, existing, body);
      await this.contacts.update(tx, workspaceId, id, patch);
    });
    return this.get(actor, workspaceId, id);
  }

  async delete(actor: Actor, workspaceId: string, id: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.contacts.find(tx, workspaceId, id)) === null) throw new NotFoundError('Contact', id);
      await this.contacts.softDelete(tx, workspaceId, id);
    });
  }

  async bulk(actor: Actor, workspaceId: string, body: ContactBulkBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      for (const contactId of body.contactIds) {
        if ((await this.contacts.find(tx, workspaceId, contactId)) === null) continue;
        if (body.action === 'archive') {
          await this.contacts.update(tx, workspaceId, contactId, { archivedAt: new Date().toISOString() });
        } else if (body.action === 'restore') {
          await this.contacts.update(tx, workspaceId, contactId, { archivedAt: null });
        } else if (body.action === 'assign_owner' && body.ownerUserId) {
          await this.contacts.update(tx, workspaceId, contactId, { ownerUserId: body.ownerUserId });
        } else if (body.action === 'set_lifecycle' && body.lifecycleStatus) {
          await this.contacts.update(tx, workspaceId, contactId, { lifecycleStatus: body.lifecycleStatus });
        } else if (body.action === 'add_tags' && body.tags?.length) {
          const row = await this.contacts.find(tx, workspaceId, contactId);
          if (!row) continue;
          const merged = [...new Set([...row.tags, ...body.tags])].slice(0, 30);
          await this.contacts.update(tx, workspaceId, contactId, { tags: merged });
        }
      }
    });
    return { updated: body.contactIds.length };
  }

  async merge(actor: Actor, workspaceId: string, body: ContactMergeBody) {
    if (body.winnerId === body.loserId) throw new ConflictError('SAME_CONTACT', 'Cannot merge a contact with itself');
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const winner = await this.contacts.find(tx, workspaceId, body.winnerId);
      const loser = await this.contacts.find(tx, workspaceId, body.loserId);
      if (!winner || !loser) throw new NotFoundError('Contact', !winner ? body.winnerId : body.loserId);
      await this.contacts.reassignRelations(tx, workspaceId, body.loserId, body.winnerId);
      const mergedTags = [...new Set([...winner.tags, ...loser.tags])].slice(0, 30);
      const patch: Record<string, unknown> = {};
      if (!winner.email && loser.email) patch.email = loser.email;
      if (!winner.phone && loser.phone) patch.phone = loser.phone;
      if (!winner.companyId && loser.companyId) patch.companyId = loser.companyId;
      if (mergedTags.length > winner.tags.length) patch.tags = mergedTags;
      if (Object.keys(patch).length > 0) await this.contacts.update(tx, workspaceId, body.winnerId, patch);
      await this.contacts.softDelete(tx, workspaceId, body.loserId);
      await this.activities.insertNote(tx, {
        id: randomUUID(),
        workspaceId,
        contactId: body.winnerId,
        ownerUserId: actor.userId,
        body: `Merged duplicate contact ${loser.firstName} ${loser.lastName} (${body.loserId}).`,
      });
    });
    return this.get(actor, workspaceId, body.winnerId);
  }

  async duplicates(actor: Actor, workspaceId: string, q: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (q.trim().length < 2) return { items: [] };
      return { items: await this.contacts.findDuplicates(tx, workspaceId, q.trim(), 20) };
    });
  }

  async timeline(actor: Actor, workspaceId: string, contactId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.contacts.find(tx, workspaceId, contactId)) === null) throw new NotFoundError('Contact', contactId);
      return { items: await this.activities.timeline(tx, workspaceId, contactId, 50) };
    });
  }

  async addNote(actor: Actor, workspaceId: string, contactId: string, body: ContactNoteBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.contacts.find(tx, workspaceId, contactId)) === null) throw new NotFoundError('Contact', contactId);
      await this.activities.insertNote(tx, {
        id,
        workspaceId,
        contactId,
        ownerUserId: actor.userId,
        body: body.body,
      });
      await this.contacts.update(tx, workspaceId, contactId, { lastContactedAt: new Date().toISOString() });
    });
    return this.timeline(actor, workspaceId, contactId);
  }

  async exportCsv(actor: Actor, workspaceId: string, query: CrmContactListQuery) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const filter = await this.resolveListFilter(tx, workspaceId, query, actor.userId);
      const rows = await this.contacts.exportAll(tx, workspaceId, filter);
      const header = [
        'firstName',
        'lastName',
        'email',
        'phone',
        'mobilePhone',
        'company',
        'jobTitle',
        'department',
        'lifecycleStatus',
        'leadSource',
        'leadScore',
        'city',
        'countryCode',
        'tags',
        'owner',
        'createdAt',
      ];
      const lines = [header.join(',')];
      for (const r of rows) {
        lines.push(
          [
            csvCell(r.firstName),
            csvCell(r.lastName),
            csvCell(r.email),
            csvCell(r.phone),
            csvCell(r.mobilePhone),
            csvCell(r.companyName),
            csvCell(r.jobTitle),
            csvCell(r.department),
            csvCell(r.lifecycleStatus),
            csvCell(r.leadSource),
            csvCell(r.leadScore),
            csvCell(r.city),
            csvCell(r.countryCode),
            csvCell(r.tags.join('|')),
            csvCell(r.ownerName),
            csvCell(r.createdAt),
          ].join(','),
        );
      }
      return { csv: lines.join('\n'), rowCount: rows.length };
    });
  }

  async importContacts(actor: Actor, workspaceId: string, body: ContactImportBody) {
    const errors: { row: number; message: string }[] = [];
    let success = 0;
    const preview: { row: number; action: string; name: string }[] = [];

    await this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
    });

    for (let i = 0; i < body.rows.length; i++) {
      const raw = body.rows[i]!;
      try {
        const parsed = rowToContactBody(raw);
        if (!parsed.firstName || !parsed.lastName) {
          errors.push({ row: i + 1, message: 'First and last name are required' });
          continue;
        }
        const companyName =
          typeof raw.companyName === 'string'
            ? raw.companyName.trim()
            : typeof raw.company === 'string'
              ? raw.company.trim()
              : '';
        if (body.mode === 'preview') {
          preview.push({ row: i + 1, action: 'create', name: `${parsed.firstName} ${parsed.lastName}` });
          success++;
          continue;
        }
        await this.sql.run(async (tx) => {
          let companyId: string | null = null;
          if (companyName.length > 0) {
            const found = await tx.query<{ id: string }>(
              `SELECT id FROM crm_companies WHERE workspace_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL LIMIT 1`,
              [workspaceId, companyName],
            );
            if (found[0]) companyId = found[0].id;
            else {
              companyId = randomUUID();
              await this.companies.insert(tx, { id: companyId, workspaceId, name: companyName, ownerUserId: actor.userId });
            }
          }
          const email = normalizeEmail(parsed.email ?? null);
          if (email) {
            const dup = await this.contacts.findByEmail(tx, workspaceId, email);
            if (dup) {
              if (body.duplicateStrategy === 'skip') return;
              await this.contacts.update(tx, workspaceId, dup.id, { ...parsed, companyId: companyId ?? dup.companyId });
              success++;
              return;
            }
          }
          const id = randomUUID();
          await this.contacts.insert(tx, {
            id,
            workspaceId,
            ...parsed,
            companyId,
            email,
            ownerUserId: actor.userId,
            tags: [],
            avatarColor: pickAvatarColor(`${parsed.firstName} ${parsed.lastName}`),
          });
          success++;
        });
      } catch (e) {
        errors.push({ row: i + 1, message: e instanceof Error ? e.message : 'Import failed' });
      }
    }

    if (body.mode === 'commit') {
      await this.sql.run(async (tx) => {
        await this.imports.insert(tx, {
          id: randomUUID(),
          workspaceId,
          entity: 'contact',
          fileName: body.fileName ?? null,
          status: errors.length === 0 ? 'completed' : 'completed_with_errors',
          totalRows: body.rows.length,
          successRows: success,
          errorRows: errors.length,
          errors,
          createdBy: actor.userId,
        });
      });
    }

    return {
      mode: body.mode,
      totalRows: body.rows.length,
      successRows: success,
      errorRows: errors.length,
      errors,
      preview: body.mode === 'preview' ? preview.slice(0, 50) : undefined,
    };
  }

  async importHistory(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return { items: await this.imports.list(tx, workspaceId, 'contact', 25) };
    });
  }

  async listSegments(actor: Actor, workspaceId: string) {
    return this.sql.read(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      return { items: await this.lists.list(tx, workspaceId) };
    });
  }

  async createSegment(actor: Actor, workspaceId: string, body: CreateContactListBody) {
    const id = randomUUID();
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if (body.kind === 'dynamic' && !body.filter) {
        throw new ConflictError('FILTER_REQUIRED', 'Dynamic lists require a filter');
      }
      await this.lists.insert(tx, {
        id,
        workspaceId,
        name: body.name,
        description: body.description,
        kind: body.kind,
        filter: body.filter,
        color: body.color,
        createdBy: actor.userId,
      });
      if (body.kind === 'static' && body.contactIds?.length) {
        await this.lists.setMembers(tx, id, body.contactIds);
      }
    });
    return this.sql.read(async (tx) => {
      const row = await this.lists.find(tx, workspaceId, id);
      if (!row) throw new NotFoundError('ContactList', id);
      return row;
    });
  }

  async updateSegment(actor: Actor, workspaceId: string, listId: string, body: UpdateContactListBody) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.lists.find(tx, workspaceId, listId)) === null) throw new NotFoundError('ContactList', listId);
      await this.lists.update(tx, workspaceId, listId, body);
      if (body.contactIds) await this.lists.setMembers(tx, listId, body.contactIds);
    });
    return this.sql.read(async (tx) => {
      const row = await this.lists.find(tx, workspaceId, listId);
      if (!row) throw new NotFoundError('ContactList', listId);
      return row;
    });
  }

  async deleteSegment(actor: Actor, workspaceId: string, listId: string) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      if ((await this.lists.find(tx, workspaceId, listId)) === null) throw new NotFoundError('ContactList', listId);
      await this.lists.softDelete(tx, workspaceId, listId);
    });
  }

  async addToSegment(actor: Actor, workspaceId: string, listId: string, contactIds: string[]) {
    await this.sql.run(async (tx) => {
      await this.requireMember(tx, actor, workspaceId);
      const list = await this.lists.find(tx, workspaceId, listId);
      if (!list) throw new NotFoundError('ContactList', listId);
      if (list.kind !== 'static') throw new ConflictError('NOT_STATIC', 'Only static lists support manual membership');
      await this.lists.addMembers(tx, listId, contactIds);
    });
    return { added: contactIds.length };
  }

  /** Used by overview metrics. */
  async countActive(workspaceId: string, tx: SqlExecutor): Promise<number> {
    return this.contacts.count(tx, workspaceId);
  }

  async insertFromLead(tx: SqlExecutor, row: Record<string, unknown>): Promise<void> {
    await this.contacts.insert(tx, row);
  }

  private async resolveListFilter(
    tx: SqlExecutor,
    workspaceId: string,
    query: CrmContactListQuery,
    actorUserId: string,
  ): Promise<ContactListFilterInput> {
    const filter: ContactListFilterInput = {
      q: query.q,
      ownerUserId: query.ownerUserId ?? (query.scope === 'mine' ? actorUserId : null),
      lifecycle: query.lifecycle,
      archived: query.archived,
      sort: query.sort,
      leadSource: query.leadSource,
      department: query.department,
      countryCode: query.countryCode,
      tag: query.tag,
      minScore: query.minScore,
      hasEmail: query.hasEmail,
      doNotEmail: query.doNotEmail,
      companyId: query.companyId,
      lastActivity: query.lastActivity,
    };
    if (query.listId) {
      const list = await this.lists.find(tx, workspaceId, query.listId);
      if (list?.kind === 'dynamic' && list.filter) {
        filter.dynamicFilter = list.filter;
      } else {
        filter.listId = query.listId;
      }
    }
    return filter;
  }

  private async assertCompany(tx: SqlExecutor, workspaceId: string, companyId: string) {
    if ((await this.companies.find(tx, workspaceId, companyId)) === null) {
      throw new NotFoundError('Company', companyId);
    }
  }

  private async assertEmailUnique(tx: SqlExecutor, workspaceId: string, email: string | null, exceptId: string | null) {
    if (!email) return;
    const dup = await this.contacts.findByEmail(tx, workspaceId, email);
    if (dup && dup.id !== exceptId) throw new ConflictError('DUPLICATE_EMAIL', 'A contact with this email already exists');
  }

  private async resolveLeadSourceId(tx: SqlExecutor, workspaceId: string, leadSourceId: string) {
    const source = await this.lookups.findLeadSource(tx, workspaceId, leadSourceId);
    if (source === null) throw new NotFoundError('Lead source', leadSourceId);
    return { leadSourceId, leadSource: source.name };
  }

  private async recordConsentChanges(
    tx: SqlExecutor,
    contactId: string,
    actorUserId: string,
    existing: { doNotEmail: boolean; emailOptIn: boolean } | null,
    body: { doNotEmail?: boolean; emailOptIn?: boolean },
  ) {
    if (body.doNotEmail !== undefined && (existing === null || existing.doNotEmail !== body.doNotEmail)) {
      await this.lookups.insertConsent(tx, {
        contactId,
        channel: 'email',
        purpose: 'marketing',
        consentStatus: body.doNotEmail ? 'denied' : 'granted',
        recordedBy: actorUserId,
      });
    }
    if (body.emailOptIn !== undefined && (existing === null || existing.emailOptIn !== body.emailOptIn)) {
      await this.lookups.insertConsent(tx, {
        contactId,
        channel: 'email',
        purpose: 'marketing',
        consentStatus: body.emailOptIn ? 'granted' : 'withdrawn',
        recordedBy: actorUserId,
        withdrawnAt: body.emailOptIn ? null : new Date().toISOString(),
      });
    }
  }

  private async requireMember(tx: SqlExecutor, actor: Actor, workspaceId: string) {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    if (!row.sameOrganization) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !actor.isOrgAdmin) throw new NotFoundError('Workspace', workspaceId);
  }
}
