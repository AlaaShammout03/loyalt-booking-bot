import type { Customer } from '@prisma/client';
import { respond, respondToUnavailable, respondToUnreadable, type Ctx } from '../conversation/flow';
import { matchShortcut, type Shortcut } from '../conversation/shortcuts';
import { clearState, loadState, saveState } from '../conversation/state';
import { prisma } from '../db';
import { ParseError, type MessageParser } from '../understanding/parser';

export interface ReplyDeps {
  parser: MessageParser;
  /** The clock, injectable for tests. Defaults to the real one. */
  now?: () => Date;
}

/**
 * Generous on purpose: the transaction stays open while the LLM reads the
 * message (10s at most), and further messages from the same customer wait for
 * the earlier ones to finish.
 */
const TRANSACTION_OPTIONS = { timeout: 60_000, maxWait: 10_000 };

/**
 * What to say back to an incoming message.
 *
 * Messages from one customer are handled one at a time: each takes a
 * transaction-scoped advisory lock on the customer first, so two quick
 * messages can't both read and change the conversation state. Everything
 * after that (reading the state, the LLM call, the booking, saving the new
 * state) happens inside that one transaction, so a booking and the state
 * change that goes with it commit together.
 *
 * The caller sends the reply after this returns, i.e. after the commit.
 */
export async function replyTo(customer: Customer, text: string, deps: ReplyDeps): Promise<string> {
  return prisma.$transaction(async (tx) => {
    const lockKey = `conversation:${customer.id}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

    // Read the clock after the lock: a message that waited gets the real time.
    const now = deps.now?.() ?? new Date();
    const loaded = await loadState(tx, customer.id, now);
    const ctx: Ctx = { tx, customer, now, text };

    let input: Shortcut | null = matchShortcut(text, loaded?.state.step === 'AWAITING_CANCEL_CONFIRM');
    if (!input) {
      try {
        input = { kind: 'intent', intent: await deps.parser.parse(text, { now }) };
      } catch (err) {
        // The saved state is left alone, so pending offers survive.
        console.error(`[conversation] could not read message from customer ${customer.id}:`, err);
        const outcome =
          err instanceof ParseError ? await respondToUnreadable(ctx, loaded) : await respondToUnavailable(ctx, loaded);
        return outcome.reply;
      }
    }

    const outcome = await respond(ctx, input, loaded);

    if (outcome.next === null) await clearState(tx, customer.id);
    else if (outcome.next) await saveState(tx, customer.id, outcome.next, now);
    return outcome.reply;
  }, TRANSACTION_OPTIONS);
}
