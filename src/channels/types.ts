import type { Request } from 'express';

/** One incoming message, in a shape that doesn't depend on the channel. */
export interface IncomingMessage {
  /** Stable id of this message on its channel: the same on every redelivery. */
  externalMessageId: string;
  /** Who sent it, as the channel addresses them (Telegram chat id, phone number). */
  from: string;
  /** What was typed, or a placeholder such as "[voice]" when isText is false. */
  text: string;
  /** False for a photo, voice note, sticker...: logged, but the bot can't read it. */
  isText: boolean;
  name?: string;
}

/**
 * A chat channel (Telegram now, WhatsApp later). The booking and messaging
 * code only talks to this interface, so a new channel is a new adapter and
 * a new webhook route, nothing else.
 */
export interface ChannelAdapter {
  /** Name stored in Message.channel and Customer.channel, e.g. "telegram". */
  readonly channel: string;
  /** Is this request really from the channel? Each channel proves it differently. */
  verify(req: Request): boolean;
  /** The customer's message in the request, or null if there is none to handle. */
  parseIncoming(req: Request): IncomingMessage | null;
  send(to: string, text: string): Promise<void>;
}
