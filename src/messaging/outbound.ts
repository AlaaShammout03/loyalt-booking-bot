import type { Customer } from '@prisma/client';
import { prisma } from '../db';
import type { ChannelAdapter } from '../channels/types';

/**
 * Sends a message to a customer and logs it (direction OUT).
 *
 * The row is written only after the send succeeds, so the log holds what the
 * customer actually received. If the send throws, the error goes to the caller.
 */
export async function sendAndLog(adapter: ChannelAdapter, customer: Customer, text: string): Promise<void> {
  await adapter.send(customer.externalId, text);
  await prisma.message.create({
    data: { channel: adapter.channel, direction: 'OUT', customerId: customer.id, text },
  });
}
