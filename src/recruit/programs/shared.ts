import { ValidationError } from '../../errors/validation-error.js';
import type { SqlExecutor } from '../../platform/sql/sql-session.js';

/** Staff ids must belong to the workspace (no assigning outsiders as approvers or owners). */
export async function requireMembers(tx: SqlExecutor, workspaceId: string, ids: readonly string[], field: string): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const rows = await tx.query<{ id: string }>(
    `SELECT user_id AS id FROM core_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
    [workspaceId, unique],
  );
  if (rows.length !== unique.length) throw new ValidationError({ [field]: 'Choose people from this workspace' });
}

/** Builds `WHERE` clauses with positional parameters. */
export class Filters {
  readonly where: string[] = [];
  readonly params: unknown[];

  constructor(...initial: unknown[]) {
    this.params = [...initial];
  }

  add(clause: string, value: unknown): void {
    this.params.push(value);
    this.where.push(clause.replaceAll('$?', `$${this.params.length}`));
  }

  raw(clause: string): void {
    this.where.push(clause);
  }

  sql(): string {
    return this.where.join(' AND ');
  }
}

export function pageOf(query: { page?: number; pageSize?: number }, fallback = 50) {
  const pageSize = Math.min(Math.max(query.pageSize ?? fallback, 1), 200);
  const page = Math.max(query.page ?? 1, 1);
  return { page, pageSize, limit: pageSize, offset: (page - 1) * pageSize };
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
