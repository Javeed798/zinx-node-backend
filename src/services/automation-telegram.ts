export async function telegramGetMe(botToken: string): Promise<{ ok: boolean; username?: string }> {
  const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/getMe`, {
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json()) as { ok?: boolean; result?: { username?: string }; description?: string };
  if (!res.ok || !body.ok) {
    throw new Error(body.description ?? 'Telegram bot token check failed');
  }
  return { ok: true, username: body.result?.username };
}

export type TelegramInlineButton = { text: string; callbackData: string };

export async function telegramSendMessage(
  botToken: string,
  chatId: string,
  text: string,
  options?: { inlineKeyboard?: TelegramInlineButton[][] },
): Promise<{ messageId: number }> {
  const replyMarkup =
    options?.inlineKeyboard && options.inlineKeyboard.length > 0
      ? {
          inline_keyboard: options.inlineKeyboard.map((row) =>
            row.map((b) => ({ text: b.text, callback_data: b.callbackData.slice(0, 64) })),
          ),
        }
      : undefined;
  const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as {
    ok?: boolean;
    result?: { message_id?: number };
    description?: string;
  };
  if (!res.ok || !body.ok) {
    throw new Error(body.description ?? 'Telegram send failed');
  }
  return { messageId: body.result?.message_id ?? 0 };
}

export async function telegramAnswerCallbackQuery(
  botToken: string,
  callbackQueryId: string,
  text?: string,
): Promise<void> {
  const res = await fetch(
    `https://api.telegram.org/bot${encodeURIComponent(botToken)}/answerCallbackQuery`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId, text: text?.slice(0, 200) }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const body = (await res.json()) as { ok?: boolean; description?: string };
  if (!res.ok || !body.ok) {
    throw new Error(body.description ?? 'Telegram callback answer failed');
  }
}

export async function telegramSetWebhook(botToken: string, url: string): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, allowed_updates: ['callback_query'] }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as { ok?: boolean; description?: string };
  if (!res.ok || !body.ok) {
    throw new Error(body.description ?? 'Telegram setWebhook failed');
  }
}

/** Callback data: `zinx:aut:{decision}:{executionId}` */
export function parseTelegramApprovalCallback(data: string): {
  decision: 'approved' | 'rejected';
  executionId: string;
} | null {
  const parts = data.split(':');
  if (parts.length !== 4 || parts[0] !== 'zinx' || parts[1] !== 'aut') return null;
  const decision = parts[2];
  const executionId = parts[3];
  if (decision !== 'approved' && decision !== 'rejected') return null;
  if (!executionId || executionId.length < 8) return null;
  return { decision, executionId };
}

export function telegramApprovalCallbackData(decision: 'approved' | 'rejected', executionId: string): string {
  return `zinx:aut:${decision}:${executionId}`;
}
