import { createHmac, timingSafeEqual } from 'node:crypto';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type ApprovalTokenPayload = {
  workspaceId: string;
  executionId: string;
  decision: 'approved' | 'rejected';
  exp: number;
};

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function mintApprovalDecisionToken(
  secret: string,
  input: Omit<ApprovalTokenPayload, 'exp'>,
): string {
  const exp = Date.now() + TTL_MS;
  const body = `${input.workspaceId}:${input.executionId}:${input.decision}:${exp}`;
  return `${body}.${sign(secret, body)}`;
}

export function verifyApprovalDecisionToken(
  secret: string,
  token: string,
): ApprovalTokenPayload | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(secret, body);
  try {
    const a = Buffer.from(sig, 'base64url');
    const b = Buffer.from(expected, 'base64url');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  } catch {
    return null;
  }
  const [workspaceId, executionId, decision, expStr] = body.split(':');
  if (!workspaceId || !executionId || !expStr) return null;
  if (decision !== 'approved' && decision !== 'rejected') return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return null;
  return { workspaceId, executionId, decision, exp };
}
