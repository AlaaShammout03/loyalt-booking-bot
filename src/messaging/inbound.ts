import { Prisma, type Customer } from '@prisma/client';
import { prisma } from '../db';
import type { IncomingMessage } from '../channels/types';

export type InboundResult =
  | { duplicate: true }
  | { duplicate: false; customer: Customer; messageId: number };

/**
 * Logs an incoming message, the first thing that happens to it.
 *
 * The (channel, externalMessageId) unique constraint is the duplicate check:
 * if the message was logged before, the insert fails with P2002 and the
 * caller must do nothing else. Customer and message are written in one
 * transaction, so a duplicate rolls back and leaves no trace.
 */
export async function logInbound(channel: string, incoming: IncomingMessage): Promise<InboundResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      // Raw ON CONFLICT so two first messages from a new chat at the same
      // moment can't both try to create the customer.
      const [customer] = await tx.$queryRaw<Customer[]>`
        INSERT INTO "Customer" ("channel", "externalId", "name")
        VALUES (${channel}, ${incoming.from}, ${incoming.name ?? null})
        ON CONFLICT ("channel", "externalId")
        DO UPDATE SET "name" = COALESCE(EXCLUDED."name", "Customer"."name")
        RETURNING "id", "channel", "externalId", "name"`;

      const message = await tx.message.create({
        data: {
          channel,
          externalMessageId: incoming.externalMessageId,
          direction: 'IN',
          customerId: customer.id,
          text: incoming.text,
        },
      });

      return { duplicate: false as const, customer, messageId: message.id };
    });
  } catch (err) {
    if (isUniqueViolation(err)) return { duplicate: true };
    throw err;
  }
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
