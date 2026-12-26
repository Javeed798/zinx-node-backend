export async function slackIncomingWebhookPost(
  webhookUrl: string,
  input: { text: string; blocks?: unknown[] },
): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: input.text,
      ...(input.blocks ? { blocks: input.blocks } : {}),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Slack webhook failed (${res.status}): ${body.slice(0, 300)}`);
  }
}

export function slackWebhookFromSecret(secret: Record<string, unknown> | null): string | null {
  if (!secret || secret.type !== 'slackWebhook') return null;
  const url = typeof secret.webhookUrl === 'string' ? secret.webhookUrl.trim() : '';
  return url.startsWith('https://') ? url : null;
}

export async function testSlackWebhook(webhookUrl: string): Promise<void> {
  await slackIncomingWebhookPost(webhookUrl, { text: 'Holqen Automations — connection test OK' });
}
