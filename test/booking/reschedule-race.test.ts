import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking, rescheduleBooking } from '../../src/booking';
import { prisma } from '../../src/db';
import { DAY, NOW, at, dubai, resetDb, seedFixtures, type Fixtures } from '../helpers/db';

let f: Fixtures;
const opts = { now: NOW };

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
});
afterAll(() => prisma.$disconnect());

async function bookAli(startsAt: Date, customerId = f.customer.id) {
  const res = await createBooking({ customerId, serviceId: f.haircut.id, startsAt, barberId: f.ali.id }, opts);
  if (!res.ok) throw new Error(`setup booking failed: ${res.reason}`);
  return res.booking;
}

/** Resolves once this many transactions are queued for an advisory lock. */
async function waitForLockQueue(length: number) {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
    if (n >= length) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no ${length} transactions queued for the day lock`);
}

describe('a reschedule racing a new booking for the slot it leaves', () => {
  it('the new booking queued first: both succeed, with no deadlock', async () => {
    const old = await bookAli(at('18:00'));

    // Hold the day lock until both are queued behind it, the create first.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const blocker = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-day:${DAY}`}))`;
      locked();
      await released;
    });
    await isLocked;

    // Any barber: Ali (being moved away from 18:00) is tried first, then Omar.
    const create = createBooking(
      { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('18:00') },
      opts,
    );
    await waitForLockQueue(1);
    const move = rescheduleBooking(old.id, at('19:00'), opts);
    const both = Promise.allSettled([create, move]);
    await waitForLockQueue(2);

    const start = Date.now();
    release();
    await blocker;
    const [created, moved] = await both;
    const elapsed = Date.now() - start;

    expect(created).toMatchObject({ status: 'fulfilled', value: { ok: true, booking: { barberId: f.omar.id } } });
    expect(moved).toMatchObject({ status: 'fulfilled', value: { ok: true, booking: { startsAt: at('19:00') } } });
    expect(elapsed).toBeLessThan(900); // Postgres needs 1s to notice a deadlock
  });

  it('at the same moment, unsynchronised: both always succeed (x20)', async () => {
    let booking = await bookAli(at('10:00'));
    for (let i = 0; i < 20; i++) {
      const from = booking.startsAt;
      const to = i % 2 === 0 ? at('15:00') : at('10:00');
      const move = rescheduleBooking(booking.id, to, opts);
      const create = createBooking({ customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: from }, opts);
      await Promise.allSettled([move, create]); // a failure must not leave the other one running
      const [moved, created] = [await move, await create];
      expect(moved.ok).toBe(true);
      expect(created.ok).toBe(true);
      if (!moved.ok || !created.ok) return;

      booking = moved.booking;
      await prisma.booking.delete({ where: { id: created.booking.id } });
    }
  });

  it('two bookings swapping days at once do not deadlock (x10)', async () => {
    const other = '2027-03-11';
    for (let i = 0; i < 10; i++) {
      const a = await bookAli(at('12:00'));
      const b = await bookAli(dubai(`${other}T12:00`), f.otherCustomer.id);

      const results = await Promise.allSettled([
        rescheduleBooking(a.id, dubai(`${other}T12:00`), opts),
        rescheduleBooking(b.id, at('12:00'), opts),
      ]);
      expect(results).toMatchObject([
        { status: 'fulfilled', value: { ok: true } },
        { status: 'fulfilled', value: { ok: true } },
      ]);
      await prisma.booking.deleteMany();
    }
  });
});
