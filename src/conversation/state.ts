import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { addMinutes } from '../booking/time';

type Tx = Prisma.TransactionClient;

/** Every saved state (offers, a question, a booking list) is good for this long. */
export const STATE_TTL_MINUTES = 30;

const id = z.number().int().positive();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^\d{2}:\d{2}$/);
const window = z.enum(['morning', 'afternoon', 'evening']);

/** What the customer asked for, kept between messages. */
const request = {
  date: date.optional(),
  time: time.optional(),
  window: window.optional(),
};

export const stateSchema = z.discriminatedUnion('step', [
  /** Asked which service. */
  z.object({ step: z.literal('AWAITING_SERVICE'), ...request }),
  /** Asked which day: for a new booking, or for moving bookingId. */
  z.object({
    step: z.literal('AWAITING_DATE'),
    purpose: z.enum(['book', 'reschedule']),
    serviceId: id,
    bookingId: id.optional(),
    ...request,
  }),
  /** Offered numbered start times (ISO instants) on `date`. */
  z.object({
    step: z.literal('AWAITING_SLOT_CHOICE'),
    purpose: z.enum(['book', 'reschedule']),
    serviceId: id,
    bookingId: id.optional(),
    ...request,
    date,
    offers: z.array(z.iso.datetime()).min(1),
  }),
  /** Listed the customer's bookings and asked which one to cancel or change. */
  z.object({
    step: z.literal('AWAITING_BOOKING_CHOICE'),
    purpose: z.enum(['cancel', 'reschedule']),
    bookingIds: z.array(id).min(1),
    ...request,
  }),
  /** Asked "Cancel ...? Reply yes or no." */
  z.object({ step: z.literal('AWAITING_CANCEL_CONFIRM'), bookingId: id }),
]);

export type State = z.infer<typeof stateSchema>;
export type Step = State['step'];

export interface LoadedState {
  state: State;
  /** Saved more than STATE_TTL_MINUTES ago. */
  expired: boolean;
}

/**
 * The customer's saved state, or null if there is none. A row that no
 * longer matches the schema (e.g. saved by an older version) counts as none.
 */
export async function loadState(tx: Tx, customerId: number, now: Date): Promise<LoadedState | null> {
  const row = await tx.conversationState.findUnique({ where: { customerId } });
  if (!row) return null;

  const data = (row.data ?? {}) as Record<string, unknown>;
  const { expiresAt, ...rest } = data;
  const parsed = stateSchema.safeParse({ ...rest, step: row.step });
  if (!parsed.success || typeof expiresAt !== 'string') return null;

  return { state: parsed.data, expired: new Date(expiresAt).getTime() <= now.getTime() };
}

export async function saveState(tx: Tx, customerId: number, state: State, now: Date): Promise<void> {
  const { step, ...rest } = state;
  // Round-trip through JSON so optional fields left undefined are dropped.
  const data = JSON.parse(
    JSON.stringify({ ...rest, expiresAt: addMinutes(now, STATE_TTL_MINUTES).toISOString() }),
  ) as Prisma.InputJsonObject;
  await tx.conversationState.upsert({
    where: { customerId },
    create: { customerId, step, data },
    update: { step, data },
  });
}

export async function clearState(tx: Tx, customerId: number): Promise<void> {
  await tx.conversationState.deleteMany({ where: { customerId } });
}
