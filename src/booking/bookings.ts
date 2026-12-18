import type { BookingSource, Prisma, Service } from '@prisma/client';
import { prisma } from '../db';
import { isDeadlock, isExclusionViolation } from './errors';
import {
  fail,
  type CancelBookingResult,
  type ClockOptions,
  type CreateBookingResult,
  type Failure,
  type RescheduleBookingFailure,
  type RescheduleBookingResult,
} from './results';
import { addMinutes, checkStart, toShopTime } from './time';

type Tx = Prisma.TransactionClient;

const withDetails = { barber: true, service: true } as const;

/** How often one barber is retried after losing a deadlock before giving up. */
const MAX_DEADLOCK_RETRIES = 5;

/**
 * Runs `fn` as one unit of work. With no `db`, that is a new transaction.
 * Inside a caller's transaction it is a savepoint instead (Prisma has no
 * nested transactions): if `fn` throws, only its own writes are undone and
 * the caller's transaction carries on.
 */
async function inTransaction<T>(db: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!db) return prisma.$transaction(fn);

  await db.$executeRaw`SAVEPOINT nested_unit`;
  try {
    const result = await fn(db);
    await db.$executeRaw`RELEASE SAVEPOINT nested_unit`;
    return result;
  } catch (err) {
    await db.$executeRaw`ROLLBACK TO SAVEPOINT nested_unit`;
    throw err;
  }
}

/**
 * Takes a transaction-scoped advisory lock on the shop-local day of each
 * start time. Everything that inserts a booking takes it first.
 *
 * Without it, concurrent inserts for the same barber and time can deadlock
 * inside the constraint check (see isDeadlock), and Postgres takes
 * deadlock_timeout (1s) to notice. With it, same-day inserts queue up and the
 * later one gets a clean 23P01 straight away. A booking never spans two days.
 *
 * Two rules keep the locks themselves from deadlocking:
 *  - take them before changing any Booking row: an insert holding the day lock
 *    waits for an uncommitted change to a row it overlaps;
 *  - take every day needed in one call: they are locked in sorted order.
 */
async function lockDays(tx: Tx, starts: Date[]): Promise<void> {
  const days = new Set(starts.map((s) => toShopTime(s).toISODate()));
  for (const day of [...days].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-day:${day}`}))`;
  }
}

/**
 * Inserts the booking with the first barber the database accepts.
 *
 * There is deliberately no "is it free?" read first: the booking_no_overlap
 * exclusion constraint is the check, so two concurrent requests cannot both
 * pass. Each attempt runs inside a savepoint, because an error would otherwise
 * abort the surrounding transaction and stop us trying the next barber (or
 * rolling back a reschedule cleanly).
 *
 * The caller must already hold the day lock (see lockDays). The constraint is
 * the guarantee; the lock only makes a clash fast. The deadlock retry stays
 * as a backstop for writers that skip the lock.
 */
async function placeBooking(
  tx: Tx,
  args: {
    customerId: number;
    service: Service;
    startsAt: Date;
    barberIds: number[];
    source: BookingSource;
  },
): Promise<{ ok: true; bookingId: number } | Failure<'slot_taken'>> {
  const endsAt = addMinutes(args.startsAt, args.service.durationMin);

  for (const barberId of args.barberIds) {
    for (let attempt = 0; ; attempt++) {
      await tx.$executeRaw`SAVEPOINT place_booking`;
      try {
        const rows = await tx.$queryRaw<{ id: number }[]>`
          INSERT INTO "Booking" ("barberId", "customerId", "serviceId", "startsAt", "endsAt", "source")
          VALUES (${barberId}, ${args.customerId}, ${args.service.id}, ${args.startsAt}, ${endsAt},
                  ${args.source}::"BookingSource")
          RETURNING id`;
        await tx.$executeRaw`RELEASE SAVEPOINT place_booking`;
        return { ok: true, bookingId: rows[0].id };
      } catch (err) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT place_booking`;
        if (isExclusionViolation(err)) break; // taken: try the next barber
        if (isDeadlock(err) && attempt < MAX_DEADLOCK_RETRIES) continue; // same barber again
        throw err;
      }
    }
  }
  return fail('slot_taken');
}

export interface CreateBookingInput {
  customerId: number;
  serviceId: number;
  startsAt: Date;
  /** Omit to take any barber who is free (lowest id first). */
  barberId?: number;
  source?: BookingSource;
}

/**
 * Books a service. endsAt comes from the service length. Business outcomes
 * (closed, past, taken, ...) come back as typed failures; only unexpected
 * errors (database down, unknown customer) throw.
 */
export async function createBooking(
  input: CreateBookingInput,
  opts: ClockOptions = {},
): Promise<CreateBookingResult> {
  const now = opts.now ?? new Date();
  const db = opts.db ?? prisma;

  const service = await db.service.findUnique({ where: { id: input.serviceId } });
  if (!service) return fail('unknown_service');

  const problem = checkStart(input.startsAt, service.durationMin, now);
  if (problem) return fail(problem);

  let barberIds: number[];
  if (input.barberId !== undefined) {
    const barber = await db.barber.findUnique({ where: { id: input.barberId } });
    if (!barber) return fail('unknown_barber');
    barberIds = [barber.id];
  } else {
    const barbers = await db.barber.findMany({ orderBy: { id: 'asc' }, select: { id: true } });
    barberIds = barbers.map((b) => b.id);
  }

  return inTransaction(opts.db, async (tx) => {
    await lockDays(tx, [input.startsAt]);
    const placed = await placeBooking(tx, {
      customerId: input.customerId,
      service,
      startsAt: input.startsAt,
      barberIds,
      source: input.source ?? 'CHAT',
    });
    if (!placed.ok) return placed;

    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: placed.bookingId },
      include: withDetails,
    });
    return { ok: true as const, booking };
  });
}

/**
 * Cancels a confirmed booking, which frees its slot. The conditional update
 * means two concurrent cancels cannot both report success.
 */
export async function cancelBooking(
  bookingId: number,
  opts: Pick<ClockOptions, 'db'> = {},
): Promise<CancelBookingResult> {
  const db = opts.db ?? prisma;
  const { count } = await db.booking.updateMany({
    where: { id: bookingId, status: 'CONFIRMED' },
    data: { status: 'CANCELLED' },
  });

  if (count === 0) {
    const exists = await db.booking.findUnique({ where: { id: bookingId }, select: { id: true } });
    return fail(exists ? 'already_cancelled' : 'not_found');
  }

  const booking = await db.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: withDetails,
  });
  return { ok: true, booking };
}

/** Thrown inside the reschedule transaction to roll back the cancel. */
class RescheduleAborted extends Error {
  constructor(readonly result: Failure<RescheduleBookingFailure>) {
    super(`reschedule aborted: ${result.reason}`);
  }
}

/**
 * Moves a booking to a new start time, same service and customer, preferring
 * the same barber. In one transaction: lock the old and new days, lock the old
 * booking, cancel it, place the new one. If the new one cannot be placed,
 * everything rolls back and the old booking stays exactly as it was.
 *
 * The old booking is cancelled first so it can move into a time that overlaps
 * its own current slot (e.g. a 60-minute booking from 10:00 to 10:30).
 */
export async function rescheduleBooking(
  bookingId: number,
  newStartsAt: Date,
  opts: ClockOptions = {},
): Promise<RescheduleBookingResult> {
  const now = opts.now ?? new Date();

  try {
    return await inTransaction(opts.db, async (tx): Promise<RescheduleBookingResult> => {
      // Day locks come before the row lock and the cancel (see lockDays). A
      // booking's startsAt never changes, so reading it unlocked is safe; the
      // status can change, so it is read again below, under the row lock.
      const found = await tx.booking.findUnique({ where: { id: bookingId }, select: { startsAt: true } });
      if (!found) return fail('not_found');
      await lockDays(tx, [found.startsAt, newStartsAt]);
      await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;

      const old = await tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: withDetails,
      });
      if (old.status !== 'CONFIRMED') return fail('not_active');
      if (old.startsAt.getTime() <= now.getTime()) return fail('already_started');

      const problem = checkStart(newStartsAt, old.service.durationMin, now);
      if (problem) return fail(problem);

      await tx.booking.update({ where: { id: old.id }, data: { status: 'CANCELLED' } });

      const barbers = await tx.barber.findMany({ orderBy: { id: 'asc' }, select: { id: true } });
      const barberIds = [old.barberId, ...barbers.map((b) => b.id).filter((id) => id !== old.barberId)];

      const placed = await placeBooking(tx, {
        customerId: old.customerId,
        service: old.service,
        startsAt: newStartsAt,
        barberIds,
        source: old.source,
      });
      if (!placed.ok) throw new RescheduleAborted(placed);

      const [booking, previous] = await Promise.all([
        tx.booking.findUniqueOrThrow({ where: { id: placed.bookingId }, include: withDetails }),
        tx.booking.findUniqueOrThrow({ where: { id: old.id }, include: withDetails }),
      ]);
      return { ok: true, booking, previous };
    });
  } catch (err) {
    if (err instanceof RescheduleAborted) return err.result;
    throw err;
  }
}
