import { mintApprovalDecisionToken } from './automation-approval-tokens.js';
import { sendSmtpMail, smtpCredFromSecret } from './automation-email.js';
import {
  telegramApprovalCallbackData,
  telegramSendMessage,
} from './automation-telegram.js';
import type { WorkflowGraph } from '../dtos/automation.schema.js';
import type { ExecutionWaitState } from './automation-executor.js';

function nodeData(graph: WorkflowGraph, nodeId: string): Record<string, unknown> {
  const raw = graph.nodes?.find((n) => n.id === nodeId);
  return (raw?.data ?? {}) as Record<string, unknown>;
}

export async function sendTelegramApprovalRequest(input: {
  botToken: string;
  chatId: string;
  executionId: string;
  prompt: string;
}): Promise<void> {
  await telegramSendMessage(input.botToken, input.chatId, input.prompt, {
    inlineKeyboard: [
      [
        { text: 'Approve', callbackData: telegramApprovalCallbackData('approved', input.executionId) },
        { text: 'Reject', callbackData: telegramApprovalCallbackData('rejected', input.executionId) },
      ],
    ],
  });
}

export async function sendEmailApprovalRequest(input: {
  smtpSecret: Record<string, unknown>;
  to: string;
  executionId: string;
  workspaceId: string;
  prompt: string;
  apiPublicOrigin: string;
  tokenSecret: string;
}): Promise<void> {
  const cred = smtpCredFromSecret(input.smtpSecret);
  if (!cred) throw new Error('SMTP credential is incomplete');
  const approveToken = mintApprovalDecisionToken(input.tokenSecret, {
    workspaceId: input.workspaceId,
    executionId: input.executionId,
    decision: 'approved',
  });
  const rejectToken = mintApprovalDecisionToken(input.tokenSecret, {
    workspaceId: input.workspaceId,
    executionId: input.executionId,
    decision: 'rejected',
  });
  const base = input.apiPublicOrigin.replace(/\/$/, '');
  const approveUrl = `${base}/api/v1/workspaces/${input.workspaceId}/automations/approval-links/${approveToken}`;
  const rejectUrl = `${base}/api/v1/workspaces/${input.workspaceId}/automations/approval-links/${rejectToken}`;
  const text = `${input.prompt}\n\nApprove: ${approveUrl}\nReject: ${rejectUrl}`;
  const html = `<p>${escapeHtml(input.prompt)}</p><p><a href="${approveUrl}">Approve</a> · <a href="${rejectUrl}">Reject</a></p>`;
  await sendSmtpMail(cred, {
    to: input.to,
    subject: 'Workflow approval requested',
    text,
    html,
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function dispatchExternalApprovalNotifications(input: {
  workspaceId: string;
  executionId: string;
  graph: WorkflowGraph;
  waiting: ExecutionWaitState;
  resolveCredential: (id: string) => Promise<Record<string, unknown> | null>;
  apiPublicOrigin: string;
  tokenSecret: string;
}): Promise<void> {
  const data = nodeData(input.graph, input.waiting.nodeId);
  if (input.waiting.nodeType === 'human.telegramApproval') {
    const credId = typeof data.credentialId === 'string' ? data.credentialId : '';
    const chatId = typeof data.chatId === 'string' ? data.chatId.trim() : '';
    if (!credId || !chatId) return;
    const secret = await input.resolveCredential(credId);
    const botToken = secret && secret.type === 'telegramBot' && typeof secret.botToken === 'string' ? secret.botToken : '';
    if (!botToken) return;
    await sendTelegramApprovalRequest({
      botToken,
      chatId,
      executionId: input.executionId,
      prompt: input.waiting.prompt,
    });
    return;
  }
  if (input.waiting.nodeType === 'human.emailApproval') {
    const credId = typeof data.credentialId === 'string' ? data.credentialId : '';
    const to = typeof data.notifyEmail === 'string' ? data.notifyEmail.trim() : '';
    if (!credId || !to) return;
    const secret = await input.resolveCredential(credId);
    if (!secret) return;
    await sendEmailApprovalRequest({
      smtpSecret: secret,
      to,
      executionId: input.executionId,
      workspaceId: input.workspaceId,
      prompt: input.waiting.prompt,
      apiPublicOrigin: input.apiPublicOrigin,
      tokenSecret: input.tokenSecret,
    });
  }
}
