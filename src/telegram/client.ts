import { getEnv } from "../config.js";
import { getLogger } from "../logger.js";
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

export interface SendTelegramResult {
  ok: boolean;
  messageId?: number;
  error?: string;
  raw?: unknown;
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

function getDispatcher(): { token: string; chatId: string; dispatcher: Dispatcher; proxyUrl: string } {
  const env = getEnv();
  const token = env.telegramBotToken;
  const chatId = env.telegramChatId;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN пуст");
  if (!chatId) throw new Error("TELEGRAM_CHAT_ID пуст");
  const proxyUrl = env.openclawProxyUrl || env.httpProxy || "http://127.0.0.1:10809";
  return { token, chatId, dispatcher: new ProxyAgent(proxyUrl), proxyUrl };
}

async function tgApi<T>(
  method: string,
  body?: Record<string, unknown>,
  tokenOverride?: string,
): Promise<T> {
  const { token, dispatcher } = getDispatcher();
  const url = `https://api.telegram.org/bot${tokenOverride ?? token}/${method}`;
  const res = await undiciFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    dispatcher,
  });
  const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
  if (!data.ok) {
    throw new Error(data.description ?? `Telegram ${method} failed`);
  }
  return data.result as T;
}

export async function sendTelegramMessage(
  text: string,
  opts?: {
    chatId?: string | number;
    parseMode?: "HTML" | "Markdown" | "MarkdownV2";
    buttons?: InlineButton[][];
  },
): Promise<SendTelegramResult> {
  const log = getLogger("telegram");
  try {
    const { token, chatId: defaultChat, dispatcher } = getDispatcher();
    const chatId = opts?.chatId ?? defaultChat;
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    };
    if (opts?.parseMode) body.parse_mode = opts.parseMode;
    if (opts?.buttons?.length) {
      body.reply_markup = { inline_keyboard: opts.buttons };
    }

    const res = await undiciFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      dispatcher,
    });
    const data = (await res.json()) as {
      ok: boolean;
      result?: { message_id?: number };
      description?: string;
    };
    if (!data.ok) {
      log.warn({ description: data.description }, "telegram send failed");
      return { ok: false, error: data.description ?? `HTTP ${res.status}`, raw: data };
    }
    log.info({ messageId: data.result?.message_id }, "telegram sent");
    return { ok: true, messageId: data.result?.message_id, raw: data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error({ err: message }, "telegram request error");
    return { ok: false, error: message };
  }
}

export async function answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
  await tgApi("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text: text ?? "OK",
    show_alert: false,
  });
}

export async function editMessageReplyMarkup(
  chatId: string | number,
  messageId: number,
  buttons: InlineButton[][] | null,
): Promise<void> {
  await tgApi("editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: buttons ? { inline_keyboard: buttons } : { inline_keyboard: [] },
  });
}

export async function editMessageText(
  chatId: string | number,
  messageId: number,
  text: string,
  opts?: { parseMode?: string; buttons?: InlineButton[][] },
): Promise<void> {
  const body: Record<string, unknown> = {
    chat_id: chatId,
    message_id: messageId,
    text,
    disable_web_page_preview: true,
  };
  if (opts?.parseMode) body.parse_mode = opts.parseMode;
  if (opts?.buttons) body.reply_markup = { inline_keyboard: opts.buttons };
  else body.reply_markup = { inline_keyboard: [] };
  await tgApi("editMessageText", body);
}

export interface TgUpdate {
  update_id: number;
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; username?: string };
    message?: {
      message_id: number;
      chat: { id: number };
      text?: string;
    };
  };
  message?: {
    message_id: number;
    chat: { id: number };
    text?: string;
    from?: { id: number; username?: string };
    reply_to_message?: { message_id: number };
  };
}

export async function getUpdates(offset: number, timeoutSec = 25): Promise<TgUpdate[]> {
  return tgApi<TgUpdate[]>("getUpdates", {
    offset,
    timeout: timeoutSec,
    allowed_updates: ["callback_query", "message"],
  });
}

export async function telegramPing(): Promise<SendTelegramResult> {
  return sendTelegramMessage("yt-bot: Telegram OK.");
}
