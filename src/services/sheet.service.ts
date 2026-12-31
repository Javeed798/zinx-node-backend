import { randomBytes, randomUUID } from 'node:crypto';

import type {
  CreateSheetBookBody,
  CreateSheetCommentBody,
  CreateSheetFolderBody,
  CreateSheetInviteBody,
  CreateSheetShareLinkBody,
  SaveWorkbookBody,
  SheetListQuery,
  SheetPresenceBody,
  UpdateSheetBookBody,
  UpdateSheetFolderBody,
} from '../dtos/sheet.schema.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { ConflictError } from '../errors/conflict-error.js';
import { NotFoundError } from '../errors/not-found-error.js';
import { ValidationError } from '../errors/validation-error.js';
import { pageOf, type Page, type PageQuery } from '../http/page.js';
import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { SqlExecutor } from '../platform/sql/sql-session.js';
import { ProjectRepository } from '../repositories/project.repository.js';
import {
  SheetRepository,
  type SheetActivityRow,
  type SheetBookDetail,
  type SheetBookRow,
  type SheetCommentRow,
  type SheetFolderRow,
  type SheetVersionRow,
} from '../repositories/sheet.repository.js';
import { evaluateWorkbook } from '../sheets/formula.js';
import { countCells, sanitizeWorkbook, type LiveSnapshot, type WorkbookModel } from '../sheets/model.js';
import { workbookFromTemplate } from '../sheets/templates.js';
import { workbookFromUpload, workbookToCsv, workbookToXlsx } from '../sheets/xlsx.js';
import type { Actor } from '../types/actor.js';
import { SHEET_LIMITS } from '../sheets/address.js';

const FOLDER_COLORS = ['#3B82F6', '#8B5CF6', '#F43F5E', '#22C55E', '#F59E0B', '#14B8A6', '#6366F1', '#94A3B8'];

export class SheetService {
  private readonly sheets = new SheetRepository();
  private readonly projects = new ProjectRepository();

  constructor(private readonly sql: UnitOfWork) {}

  async desk(
    actor: Actor,
    workspaceId: string,
    filter: SheetListQuery,
    page: PageQuery,
  ): Promise<{
    folders: SheetFolderRow[];
    books: Page<SheetBookRow>;
    activity: SheetActivityRow[];
  }> {
    return this.sql.read(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const found = await this.sheets.listBooks(tx, workspaceId, actor.userId, filter, page);
      return {
        folders: await this.sheets.listFolders(tx, workspaceId),
        books: pageOf(found.items, found.total, page),
        activity: await this.sheets.listActivity(tx, workspaceId),
      };
    });
  }

  async get(actor: Actor, workspaceId: string, bookId: string): Promise<SheetBookDetail & { live: LiveSnapshot; computed: Record<string, string | number | boolean | null>; collabRole: 'VIEW' | 'EDIT' }> {
    return this.sql.read(async (tx) => {
      const role = await this.bookRole(tx, actor, workspaceId, bookId);
      const book = await this.requireBook(tx, workspaceId, bookId);
      const live = await this.sheets.liveSnapshot(tx, workspaceId);
      const computed = Object.fromEntries(evaluateWorkbook(book.workbook, live));
      return { ...book, workbook: sanitizeWorkbook(book.workbook), live, computed, collabRole: role };
    });
  }

  async createFolder(actor: Actor, workspaceId: string, input: CreateSheetFolderBody): Promise<SheetFolderRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const id = randomUUID();
      await this.sheets.insertFolder(tx, {
        id,
        workspaceId,
        name: input.name,
        color: input.color ?? FOLDER_COLORS[Math.floor(Math.random() * FOLDER_COLORS.length)]!,
        createdBy: actor.userId,
      });
      await this.event(tx, workspaceId, null, actor.userId, 'folder', input.name);
      const folders = await this.sheets.listFolders(tx, workspaceId);
      return folders.find((folder) => folder.id === id)!;
    });
  }

  async updateFolder(actor: Actor, workspaceId: string, folderId: string, input: UpdateSheetFolderBody): Promise<SheetFolderRow> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const ok = await this.sheets.updateFolder(tx, workspaceId, folderId, input);
      if (!ok) throw new NotFoundError('Folder', folderId);
      const folders = await this.sheets.listFolders(tx, workspaceId);
      return folders.find((folder) => folder.id === folderId)!;
    });
  }

  async archiveFolder(actor: Actor, workspaceId: string, folderId: string): Promise<void> {
    await this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const ok = await this.sheets.archiveFolder(tx, workspaceId, folderId);
      if (!ok) throw new NotFoundError('Folder', folderId);
    });
  }

  async createBook(actor: Actor, workspaceId: string, input: CreateSheetBookBody): Promise<SheetBookDetail> {
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      if (input.folderId) await this.requireFolder(tx, workspaceId, input.folderId);
      const workbook = workbookFromTemplate(input.template);
      const id = randomUUID();
      await this.sheets.insertBook(tx, {
        id,
        workspaceId,
        folderId: input.folderId ?? null,
        name: input.name,
        workbook,
        cellCount: countCells(workbook),
        createdBy: actor.userId,
      });
      await this.event(tx, workspaceId, id, actor.userId, 'created', input.name);
      return (await this.sheets.findBook(tx, workspaceId, id))!;
    });
  }

  async importBook(
    actor: Actor,
    workspaceId: string,
    file: { buffer: Buffer; mimetype: string; originalname: string },
    name?: string,
  ): Promise<SheetBookDetail> {
    const workbook = sanitizeWorkbook(await workbookFromUpload(file.buffer, file.mimetype, file.originalname));
    this.assertSize(workbook);
    return this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const id = randomUUID();
      const title = (name?.trim() || file.originalname.replace(/\.(xlsx|csv)$/i, '') || 'Imported workbook').slice(0, 180);
      await this.sheets.insertBook(tx, {
        id,
        workspaceId,
        folderId: null,
        name: title,
        workbook,
        cellCount: countCells(workbook),
        createdBy: actor.userId,
      });
      await this.event(tx, workspaceId, id, actor.userId, 'imported', title);
      return (await this.sheets.findBook(tx, workspaceId, id))!;
    });
  }

  async updateBook(actor: Actor, workspaceId: string, bookId: string, input: UpdateSheetBookBody): Promise<SheetBookRow> {
    return this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      await this.requireBook(tx, workspaceId, bookId);
      if (input.folderId) await this.requireFolder(tx, workspaceId, input.folderId);
      const ok = await this.sheets.updateBook(tx, workspaceId, bookId, actor.userId, input);
      if (!ok) throw new NotFoundError('Workbook', bookId);
      return (await this.sheets.findBook(tx, workspaceId, bookId))!;
    });
  }

  async save(actor: Actor, workspaceId: string, bookId: string, input: SaveWorkbookBody): Promise<{ version: number; live: LiveSnapshot }> {
    const workbook = sanitizeWorkbook(input.workbook);
    this.assertSize(workbook);
    return this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      const current = await this.requireBook(tx, workspaceId, bookId);
      const version = await this.sheets.saveWorkbook(tx, workspaceId, bookId, actor.userId, input.version, workbook, countCells(workbook));
      if (version === null) {
        throw new ConflictError('SHEET_VERSION', 'This workbook was saved by someone else. Reload and try again.', {
          version: current.version,
        });
      }
      if (input.snapshot) {
        await this.sheets.insertVersion(tx, {
          id: randomUUID(),
          workspaceId,
          bookId,
          version,
          name: current.name,
          workbook,
          createdBy: actor.userId,
        });
      }
      return { version, live: await this.sheets.liveSnapshot(tx, workspaceId) };
    });
  }

  async setTrash(actor: Actor, workspaceId: string, bookId: string, trash: boolean): Promise<void> {
    await this.sql.run(async (tx) => {
      await this.visible(tx, actor, workspaceId);
      const ok = await this.sheets.setTrash(tx, workspaceId, bookId, trash);
      if (!ok) throw new NotFoundError('Workbook', bookId);
      await this.event(tx, workspaceId, bookId, actor.userId, trash ? 'trashed' : 'restored', bookId);
    });
  }

  async comments(actor: Actor, workspaceId: string, bookId: string): Promise<{ items: SheetCommentRow[] }> {
    return this.sql.read(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      await this.requireBook(tx, workspaceId, bookId);
      return { items: await this.sheets.listComments(tx, bookId) };
    });
  }

  async addComment(actor: Actor, workspaceId: string, bookId: string, input: CreateSheetCommentBody): Promise<{ items: SheetCommentRow[] }> {
    return this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      await this.requireBook(tx, workspaceId, bookId);
      await this.sheets.insertComment(tx, {
        id: randomUUID(),
        workspaceId,
        bookId,
        sheetId: input.sheetId,
        cell: input.cell,
        body: input.body,
        createdBy: actor.userId,
      });
      return { items: await this.sheets.listComments(tx, bookId) };
    });
  }

  async versions(actor: Actor, workspaceId: string, bookId: string): Promise<{ items: SheetVersionRow[] }> {
    return this.sql.read(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      await this.requireBook(tx, workspaceId, bookId);
      return { items: await this.sheets.listVersions(tx, bookId) };
    });
  }

  async restoreVersion(actor: Actor, workspaceId: string, bookId: string, versionId: string): Promise<SheetBookDetail> {
    return this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      const current = await this.requireBook(tx, workspaceId, bookId);
      const found = await this.sheets.findVersion(tx, bookId, versionId);
      if (!found) throw new NotFoundError('Version', versionId);
      const workbook = sanitizeWorkbook(found.workbook);
      const version = await this.sheets.saveWorkbook(tx, workspaceId, bookId, actor.userId, current.version, workbook, countCells(workbook));
      if (version === null) throw new ConflictError('SHEET_VERSION', 'This workbook changed while the version was restored.');
      await this.event(tx, workspaceId, bookId, actor.userId, 'restored-version', current.name);
      return (await this.sheets.findBook(tx, workspaceId, bookId))!;
    });
  }

  async exportFile(
    actor: Actor,
    workspaceId: string,
    bookId: string,
    format: 'xlsx' | 'csv',
  ): Promise<{ body: Buffer | string; contentType: string; fileName: string }> {
    return this.sql.read(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      const book = await this.requireBook(tx, workspaceId, bookId);
      const live = await this.sheets.liveSnapshot(tx, workspaceId);
      const safe = book.name.replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'workbook';
      if (format === 'csv') {
        const active = book.workbook.sheets.find((sheet) => sheet.id === book.workbook.activeSheetId) ?? book.workbook.sheets[0];
        return { body: workbookToCsv(book.workbook, active?.name, live), contentType: 'text/csv; charset=utf-8', fileName: `${safe}.csv` };
      }
      return {
        body: await workbookToXlsx(book.workbook, book.name, live),
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        fileName: `${safe}.xlsx`,
      };
    });
  }

  private assertSize(workbook: WorkbookModel): void {
    if (workbook.sheets.length > SHEET_LIMITS.maxSheets) throw new ValidationError({ workbook: 'Too many sheets' });
    if (countCells(workbook) > SHEET_LIMITS.maxCells) throw new ValidationError({ workbook: 'This workbook has too many filled cells' });
  }

  private async requireBook(tx: SqlExecutor, workspaceId: string, bookId: string): Promise<SheetBookDetail> {
    const book = await this.sheets.findBook(tx, workspaceId, bookId);
    if (book === null) throw new NotFoundError('Workbook', bookId);
    return book;
  }

  private async requireFolder(tx: SqlExecutor, workspaceId: string, folderId: string): Promise<void> {
    const folder = await this.sheets.findFolder(tx, workspaceId, folderId);
    if (folder === null) throw new NotFoundError('Folder', folderId);
  }

  private async event(tx: SqlExecutor, workspaceId: string, bookId: string | null, actorId: string, action: string, subject: string): Promise<void> {
    await this.sheets.insertEvent(tx, { id: randomUUID(), workspaceId, bookId, actorId, action, subject });
  }

  private async visible(tx: SqlExecutor, actor: Actor, workspaceId: string): Promise<void> {
    const row = await this.projects.workspaceAccess(tx, workspaceId, actor.userId);
    const privileged = actor.isSuper || actor.isOrgAdmin || row.memberRole === 'admin';
    if (!row.sameOrganization && !actor.isSuper) throw new NotFoundError('Workspace', workspaceId);
    if (row.memberRole === null && !privileged) throw new NotFoundError('Workspace', workspaceId);
  }

  private async bookRole(tx: SqlExecutor, actor: Actor, workspaceId: string, bookId: string): Promise<'VIEW' | 'EDIT'> {
    const role = await this.sheets.collabRole(tx, actor.userId, workspaceId, bookId);
    if (role) return role;
    if (actor.isSuper || actor.isOrgAdmin) {
      await this.requireBook(tx, workspaceId, bookId);
      return 'EDIT';
    }
    throw new NotFoundError('Workbook', bookId);
  }

  private async requireEdit(tx: SqlExecutor, actor: Actor, workspaceId: string, bookId: string): Promise<void> {
    const role = await this.bookRole(tx, actor, workspaceId, bookId);
    if (role !== 'EDIT') throw new AuthorizationError('FORBIDDEN', 'This workbook is view only');
  }

  async collabRole(userId: string, workspaceId: string, bookId: string): Promise<'VIEW' | 'EDIT' | null> {
    return this.sql.read((tx) => this.sheets.collabRole(tx, userId, workspaceId, bookId));
  }

  async canJoin(userId: string, workspaceId: string, bookId: string): Promise<boolean> {
    return (await this.collabRole(userId, workspaceId, bookId)) !== null;
  }

  async displayName(userId: string): Promise<string | null> {
    return this.sql.read((tx) => this.sheets.displayName(tx, userId));
  }

  async invites(actor: Actor, workspaceId: string, bookId: string) {
    const invites = await this.sql.read(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      return this.sheets.listInvites(tx, bookId);
    });
    return { invites };
  }

  async addInvite(actor: Actor, workspaceId: string, bookId: string, input: CreateSheetInviteBody) {
    const email = input.email.trim().toLowerCase();
    await this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      const user = await this.sheets.findUserByEmail(tx, email);
      await this.sheets.insertInvite(tx, {
        id: randomUUID(),
        workspaceId,
        bookId,
        email,
        userId: user?.id ?? null,
        role: input.role ?? 'EDIT',
        status: user ? 'accepted' : 'pending',
        invitedBy: actor.userId,
      });
    });
    return this.invites(actor, workspaceId, bookId);
  }

  async removeInvite(actor: Actor, workspaceId: string, bookId: string, inviteId: string) {
    await this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      if (!(await this.sheets.deleteInvite(tx, bookId, inviteId))) throw new NotFoundError('Invite', inviteId);
    });
    return { ok: true as const };
  }

  async presence(actor: Actor, workspaceId: string, bookId: string) {
    const presence = await this.sql.read(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      return this.sheets.listPresence(tx, bookId);
    });
    return { presence };
  }

  async upsertPresence(actor: Actor, workspaceId: string, bookId: string, input: SheetPresenceBody) {
    await this.sql.run(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      await this.sheets.upsertPresence(tx, {
        id: randomUUID(),
        bookId,
        userId: actor.userId,
        color: input.color,
        sheetId: input.sheetId,
        cell: input.cell,
        editing: input.editing,
      });
    });
    return this.presence(actor, workspaceId, bookId);
  }

  async session(actor: Actor, workspaceId: string, bookId: string) {
    return this.sql.run(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      let session = await this.sheets.openSession(tx, bookId);
      if (!session) {
        try {
          await this.sheets.insertSession(tx, { id: randomUUID(), workspaceId, bookId, startedBy: actor.userId });
        } catch {
          /* another collaborator opened the session first */
        }
        session = await this.sheets.openSession(tx, bookId);
      }
      return { session };
    });
  }

  async startSession(actor: Actor, workspaceId: string, bookId: string) {
    return this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      const open = await this.sheets.openSession(tx, bookId);
      if (!open) {
        await this.sheets.insertSession(tx, { id: randomUUID(), workspaceId, bookId, startedBy: actor.userId });
        await this.event(tx, workspaceId, bookId, actor.userId, 'session-started', bookId);
      }
      return { session: await this.sheets.openSession(tx, bookId) };
    });
  }

  async endSession(actor: Actor, workspaceId: string, bookId: string) {
    await this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      await this.sheets.endSession(tx, bookId);
      await this.event(tx, workspaceId, bookId, actor.userId, 'session-ended', bookId);
    });
    return { session: null };
  }

  async shareLinks(actor: Actor, workspaceId: string, bookId: string) {
    const links = await this.sql.read(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      return this.sheets.listShareLinks(tx, bookId);
    });
    return {
      links: links.map((link) => ({
        ...link,
        shareUrl: `/work/sheets/${bookId}?share=${link.token}`,
      })),
    };
  }

  async addShareLink(actor: Actor, workspaceId: string, bookId: string, input: CreateSheetShareLinkBody) {
    const token = randomBytes(24).toString('hex');
    await this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      await this.sheets.insertShareLink(tx, {
        id: randomUUID(),
        workspaceId,
        bookId,
        token,
        role: input.role ?? 'VIEW',
        createdBy: actor.userId,
      });
    });
    return this.shareLinks(actor, workspaceId, bookId);
  }

  async removeShareLink(actor: Actor, workspaceId: string, bookId: string, linkId: string) {
    await this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      if (!(await this.sheets.revokeShareLink(tx, bookId, linkId))) throw new NotFoundError('Share link', linkId);
    });
    return { ok: true as const };
  }

  async currentVideo(actor: Actor, workspaceId: string, bookId: string) {
    const session = await this.sql.read(async (tx) => {
      await this.bookRole(tx, actor, workspaceId, bookId);
      return this.sheets.openVideo(tx, bookId);
    });
    return { session, active: Boolean(session) };
  }

  async startVideo(actor: Actor, workspaceId: string, bookId: string) {
    const roomName = `sheet-${bookId}`;
    const session = await this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      const open = await this.sheets.openVideo(tx, bookId);
      if (open) return open;
      return this.sheets.insertVideo(tx, { id: randomUUID(), bookId, roomName, startedBy: actor.userId });
    });
    return { session, active: Boolean(session) };
  }

  async endVideo(actor: Actor, workspaceId: string, bookId: string) {
    await this.sql.run(async (tx) => {
      await this.requireEdit(tx, actor, workspaceId, bookId);
      await this.sheets.endVideo(tx, bookId);
    });
    return { ok: true as const, session: null, active: false };
  }
}
