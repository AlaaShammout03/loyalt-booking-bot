import { Prisma } from '@prisma/client';

/**
 * The Postgres SQLSTATE behind a failed $queryRaw / $executeRaw, if any.
 *
 * Prisma model calls (booking.create) surface constraint errors it does not
 * know as an untyped PrismaClientUnknownRequestError with the code buried in
 * the message, so bookings are inserted with $queryRaw instead, which reports
 * them as P2010 with the SQLSTATE in meta.code.
 */
function postgresCode(err: unknown): string | undefined {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2010') {
    const code = (err.meta as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/** The booking_no_overlap exclusion constraint refused the insert (23P01). */
export function isExclusionViolation(err: unknown): boolean {
  return postgresCode(err) === '23P01';
}

/**
 * Postgres aborted the statement to break a deadlock (40P01).
 *
 * This happens in the same-second race: each transaction inserts its row,
 * then the exclusion check waits for the other's uncommitted overlapping
 * row. Postgres kills one of them; retrying it lets the other commit first,
 * and the retry then gets a clean 23P01.
 */
export function isDeadlock(err: unknown): boolean {
  return postgresCode(err) === '40P01';
}
