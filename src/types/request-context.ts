import type { Actor } from './actor.js';

export interface RequestContext {
  requestId: string;
  organizationId: string | null;
  workspaceId: string | null;
  entityId: string | null;
  actor: Actor | null;
}
