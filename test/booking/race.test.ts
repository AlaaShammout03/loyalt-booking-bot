import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking } from '../../src/booking';
import { prisma } from '../../src/db';
import { NOW, dubai, resetDb, seedFixtures, type Fixtures } from '../helpers/db';

let f: Fixtures;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
});
afterAll(() => prisma.$disconnect());

// 24 half-hour slots, 10:00 to 21:30, on one day.
const slotStarts = Array.from({ length: 24 }, (_, i) => {
  const minutes = 10 * 60 + i * 30;
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return dubai(`2027-03-10T${hh}:${mm}`);
});

describe('same-second race', () => {
  it('two concurrent bookings for the same barber and slot: exactly one succeeds (x20)', async () => {
    for (const startsAt of slotStarts.slice(0, 20)) {
      const results = await Promise.all([
        createBooking(
          { customerId: f.customer.id, serviceId: f.haircut.id, startsAt, barberId: f.ali.id },
          { now: NOW },
        ),
        createBooking(
          { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt, barberId: f.ali.id },
          { now: NOW },
        ),
      ]);

      const won = results.filter((r) => r.ok);
      const lost = results.filter((r) => !r.ok);
      expect(won).toHaveLength(1);
      expect(lost).toEqual([{ ok: false, reason: 'slot_taken' }]);
    }

    expect(await prisma.booking.count({ where: { barberId: f.ali.id, status: 'CONFIRMED' } })).toBe(20);
  });

  it('without our code or its lock, the constraint alone still lets only one concurrent insert through', async () => {
    const data = {
      barberId: f.ali.id,
      serviceId: f.haircut.id,
      startsAt: slotStarts[0],
      endsAt: slotStarts[1],
    };
    const results = await Promise.allSettled([
      prisma.booking.create({ data: { ...data, customerId: f.customer.id } }),
      prisma.booking.create({ data: { ...data, customerId: f.otherCustomer.id } }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [rejected] = results.filter((r) => r.status === 'rejected');
    // 23P01 (exclusion) or, if both inserts were mid-check, 40P01 (deadlock).
    expect(String(rejected.reason)).toMatch(/23P01|40P01/);
    expect(await prisma.booking.count()).toBe(1);
  });

  it('three concurrent "any barber" bookings for one slot: two succeed on different barbers (x10)', async () => {
    for (const startsAt of slotStarts.slice(0, 10)) {
      const results = await Promise.all(
        [f.customer, f.otherCustomer, f.customer].map((c) =>
          createBooking({ customerId: c.id, serviceId: f.haircut.id, startsAt }, { now: NOW }),
        ),
      );

      const barbers = results.flatMap((r) => (r.ok ? [r.booking.barberId] : []));
      expect(barbers.sort()).toEqual([f.ali.id, f.omar.id]);
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'slot_taken' }]);
    }

    expect(await prisma.booking.count()).toBe(20);
  });
});
