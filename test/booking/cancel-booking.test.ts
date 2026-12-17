import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelBooking, createBooking, getFreeSlots } from '../../src/booking';
import { prisma } from '../../src/db';
import { DAY, NOW, at, resetDb, seedFixtures, type Fixtures } from '../helpers/db';

let f: Fixtures;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
});
afterAll(() => prisma.$disconnect());

async function bookAli(hhmm: string, customerId = f.customer.id) {
  const res = await createBooking(
    { customerId, serviceId: f.haircut.id, startsAt: at(hhmm), barberId: f.ali.id },
    { now: NOW },
  );
  if (!res.ok) throw new Error(`setup booking failed: ${res.reason}`);
  return res.booking;
}

describe('cancelBooking', () => {
  it('marks the booking cancelled', async () => {
    const booking = await bookAli('10:00');
    const res = await cancelBooking(booking.id);

    expect(res.ok).toBe(true);
    expect(res.ok && res.booking.status).toBe('CANCELLED');
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CANCELLED');
  });

  it('frees the slot for the same barber', async () => {
    const booking = await bookAli('10:00');
    await cancelBooking(booking.id);

    const rebooked = await createBooking(
      { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('10:00'), barberId: f.ali.id },
      { now: NOW },
    );
    expect(rebooked.ok).toBe(true);
  });

  it('frees the slot in free-slot search', async () => {
    const booking = await bookAli('10:00');
    await cancelBooking(booking.id);

    const res = await getFreeSlots(DAY, f.haircut.id, undefined, { now: NOW });
    expect(res.ok && res.slots[0]).toMatchObject({ startsAt: at('10:00'), barberName: 'Ali' });
  });

  it('reports already_cancelled on a second cancel', async () => {
    const booking = await bookAli('10:00');
    await cancelBooking(booking.id);
    expect(await cancelBooking(booking.id)).toEqual({ ok: false, reason: 'already_cancelled' });
  });

  it('two concurrent cancels: exactly one succeeds', async () => {
    const booking = await bookAli('10:00');
    const results = await Promise.all([cancelBooking(booking.id), cancelBooking(booking.id)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'already_cancelled' }]);
  });

  it('reports not_found for an unknown id', async () => {
    expect(await cancelBooking(999)).toEqual({ ok: false, reason: 'not_found' });
  });
});
