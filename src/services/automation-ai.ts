export type AiModelCred = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

export function aiCredFromSecret(secret: Record<string, unknown> | null): AiModelCred | null {
  if (!secret || secret.type !== 'aiModel') return null;
  const baseUrl = typeof secret.baseUrl === 'string' ? secret.baseUrl.replace(/\/+$/, '') : '';
  const apiKey = typeof secret.apiKey === 'string' ? secret.apiKey : '';
  const model = typeof secret.model === 'string' ? secret.model : '';
  if (!baseUrl || !model) return null;
  return { baseUrl, apiKey, model };
}

/** Calls any chat-completions compatible endpoint (`POST {baseUrl}/chat/completions`). */
export async function chatCompletion(cred: AiModelCred, system: string, user: string): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cred.apiKey) headers.Authorization = `Bearer ${cred.apiKey}`;
  const res = await fetch(`${cred.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cred.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`AI model request failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const body = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
  const content = body.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('AI model returned no message content');
  return content.trim();
}

export async function testAiModel(cred: AiModelCred): Promise<string> {
  const reply = await chatCompletion(cred, 'Reply with the single word: ok', 'ping');
  return reply.slice(0, 80);
}
