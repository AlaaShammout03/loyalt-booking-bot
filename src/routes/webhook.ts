import type { Customer } from '@prisma/client';
import type { RequestHandler } from 'express';
import type { BackgroundTasks } from '../background';
import type { ChannelAdapter } from '../channels/types';
import { T } from '../conversation/templates';
import { logInbound } from '../messaging/inbound';
import { sendAndLog } from '../messaging/outbound';

/** Works out the reply to one incoming message (the conversation). */
export type ReplyFn = (customer: Customer, text: string) => Promise<string>;

/**
 * Webhook handler for any channel.
 *
 * Status codes, chosen so the channel retries only when a retry can help:
 *   401  not from the channel (bad or missing secret)
 *   200  handled, a duplicate, or nothing to handle (e.g. a group chat)
 *   500  the message could not be logged. Nothing has happened yet, so a
 *        retry is safe, and the duplicate check catches any repeat.
 *
 * The reply runs after the 200 goes out, so a slow reply never makes the
 * channel resend the message. If working it out fails, nothing was saved, and
 * the customer is told to try again rather than left without an answer.
 */
export function channelWebhook(adapter: ChannelAdapter, tasks: BackgroundTasks, reply: ReplyFn): RequestHandler {
  return async (req, res) => {
    if (!adapter.verify(req)) {
      res.sendStatus(401);
      return;
    }

    const incoming = adapter.parseIncoming(req);
    if (!incoming) {
      res.sendStatus(200);
      return;
    }

    let logged;
    try {
      logged = await logInbound(adapter.channel, incoming);
    } catch (err) {
      console.error(`[webhook:${adapter.channel}] could not log incoming message:`, err);
      res.sendStatus(500);
      return;
    }

    res.sendStatus(200);
    if (logged.duplicate) return;

    const { customer } = logged;
    tasks.run(`reply to ${adapter.channel} message ${incoming.externalMessageId}`, async () => {
      const text = incoming.isText
        ? await reply(customer, incoming.text).catch((err: unknown) => {
            console.error(`[webhook:${adapter.channel}] no reply for message ${incoming.externalMessageId}:`, err);
            return T.error();
          })
        : T.textOnly();
      await sendAndLog(adapter, customer, text);
    });
  };
}
