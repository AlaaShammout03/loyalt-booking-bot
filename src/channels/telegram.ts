import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import type { ChannelAdapter, IncomingMessage } from './types';

export const TELEGRAM_SECRET_HEADER = 'x-telegram-bot-api-secret-token';
const API_BASE = 'https://api.telegram.org';
const SEND_TIMEOUT_MS = 10_000;

/**
 * Message content the bot can't read, by the field Telegram puts it in. The
 * first match names it: an animation also has "document", a venue "location".
 */
const NON_TEXT_KINDS = [
  'photo', 'voice', 'sticker', 'video', 'video_note', 'audio', 'animation', 'document',
  'venue', 'location', 'contact', 'poll', 'dice', 'story',
] as const;

/**
 * The part of a Telegram Update we use. Other fields are only looked at by
 * name. Private chats only: in a group, everyone would share one customer.
 */
const updateSchema = z.object({
  message: z.looseObject({
    message_id: z.number().int(),
    chat: z.object({ id: z.number().int(), type: z.literal('private') }),
    from: z
      .object({
        first_name: z.string().optional(),
        last_name: z.string().optional(),
      })
      .optional(),
    text: z.string().optional(),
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
   * A new message in a private chat, or null for anything else (groups,
   * edited messages, button presses, service messages such as "pinned").
   * Photos, voice notes and so on come back as "[photo]", with isText false.
   *
   * message_id is unique only within one chat, so the id is "<chat>:<message>".
   */
  parseIncoming(req: Request): IncomingMessage | null {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) return null;

    const { message } = parsed.data;
    const kind = message.text === undefined ? NON_TEXT_KINDS.find((k) => message[k] !== undefined) : undefined;
    const text = message.text ?? (kind && `[${kind}]`);
    if (text === undefined) return null;

    const chatId = String(message.chat.id);
    const name = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(' ');
    return {
      externalMessageId: `${chatId}:${message.message_id}`,
      from: chatId,
      text,
      isText: message.text !== undefined,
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
