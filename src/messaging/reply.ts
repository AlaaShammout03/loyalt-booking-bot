import type { Customer } from '@prisma/client';

export const PLACEHOLDER_REPLY =
  "Thanks, I got your message. Booking by chat is coming soon, so please check back shortly.";

/**
 * What to say back to an incoming message.
 *
 * Placeholder for now: step 5 replaces this with message understanding and
 * the booking conversation.
 */
export async function replyTo(_customer: Customer, _text: string): Promise<string> {
  return PLACEHOLDER_REPLY;
}
