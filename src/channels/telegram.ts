import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import type { ChannelAdapter, IncomingMessage } from './types';

export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';
const API_BASE = 'https://api.telegram.org';
const SEND_TIMEOUT_MS = 10_000;

/** The part of a Telegram Update we use. Other fields are ignored. */
const updateSchema = z.object({
  message: z.object({
    message_id: z.number().int(),
    chat: z.object({ id: z.number().int() }),
    from: z
      .object({
        first_name: z.string().optional(),
        last_name: z.string().optional(),
      })
      .optional(),
    text: z.string(),
  }),
});

export interface TelegramAdapterOptions {
  botToken: string;
  webhookSecret: string;
}

export class TelegramAdapter implements ChannelAdapter {
  readonly channel = 'telegram';
  private readonly botToken: string;
  private readonly webhookSecret: Buffer;

  constructor(options: TelegramAdapterOptions) {
    this.botToken = options.botToken;
    this.webhookSecret = Buffer.from(options.webhookSecret);
  }

  /** Telegram sends back the secret_token we gave setWebhook in this header. */
  verify(req: Request): boolean {
    const header = req.get(TELEGRAM_SECRET_HEADER);
    if (!header) return false;
    const given = Buffer.from(header);
    return given.length === this.webhookSecret.length && timingSafeEqual(given, this.webhookSecret);
  }

  /**
   * A new text message, or null for anything else (stickers, photos, edited
   * messages, button presses...).
   *
   * message_id is unique only within one chat, so the id is "<chat>:<message>".
   */
  parseIncoming(req: Request): IncomingMessage | null {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) return null;

    const { message } = parsed.data;
    const chatId = String(message.chat.id);
    const name = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ');
    return {
      externalMessageId: `${chatId}:${message.message_id}`,
      from: chatId,
      text: message.text,
      name: name || undefined,
    };
  }

  async send(to: string, text: string): Promise<void> {
    // The URL holds the bot token, so it never goes into an error message.
    let res: Response;
    try {
      res = await fetch(`${API_BASE}/bot${this.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: to, text }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.name : 'unknown error';
      throw new Error(`Telegram sendMessage failed: ${reason}`);
    }

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { description?: string } | null;
      throw new Error(`Telegram sendMessage failed: ${res.status} ${body?.description ?? ''}`.trim());
    }
  }
}
