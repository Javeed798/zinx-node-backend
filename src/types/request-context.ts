import type { TraceContext } from '../platform/observability/trace-context.js';
import type { Actor } from './actor.js';

export interface RequestContext {
  requestId: string;
  organizationId: string | null;
  workspaceId: string | null;
  entityId: string | null;
  actor: Actor | null;
  /** W3C trace for this request, set by the trace-context middleware. */
  trace?: TraceContext;
}
