export async function discordWebhookPost(
  webhookUrl: string,
  input: { content: string },
): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: input.content.slice(0, 2000) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Discord webhook failed (${res.status}): ${body.slice(0, 300)}`);
  }
}

export function discordWebhookFromSecret(secret: Record<string, unknown> | null): string | null {
  if (!secret || secret.type !== 'discordWebhook') return null;
  const url = typeof secret.webhookUrl === 'string' ? secret.webhookUrl.trim() : '';
  return url.startsWith('https://discord.com/api/webhooks/') ||
    url.startsWith('https://canary.discord.com/api/webhooks/')
    ? url
    : null;
}

export async function testDiscordWebhook(webhookUrl: string): Promise<void> {
  await discordWebhookPost(webhookUrl, { content: 'Holqen Automations — connection test OK' });
}
