import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelBooking, createBooking, rescheduleBooking } from '../../src/booking';
import { prisma } from '../../src/db';
import { NOW, at, resetDb, seedFixtures, type Fixtures } from '../helpers/db';

let f: Fixtures;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
});
afterAll(() => prisma.$disconnect());

const opts = { now: NOW };

async function book(hhmm: string, barberId: number, serviceId = f.haircut.id, customerId = f.customer.id) {
  const res = await createBooking({ customerId, serviceId, startsAt: at(hhmm), barberId }, opts);
  if (!res.ok) throw new Error(`setup booking failed: ${res.reason}`);
  return res.booking;
}

/** The old booking must be exactly as it was, and no other row may exist. */
async function expectUntouched(original: Awaited<ReturnType<typeof book>>, totalRows: number) {
  const now = await prisma.booking.findUniqueOrThrow({ where: { id: original.id } });
  expect(now.status).toBe('CONFIRMED');
  expect(now.startsAt).toEqual(original.startsAt);
  expect(now.endsAt).toEqual(original.endsAt);
  expect(now.barberId).toBe(original.barberId);
  expect(await prisma.booking.count()).toBe(totalRows);
}

describe('rescheduleBooking', () => {
  it('moves the booking: old one cancelled, new one confirmed with the same barber', async () => {
    const old = await book('10:00', f.ali.id);
    const res = await rescheduleBooking(old.id, at('15:00'), opts);

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.previous).toMatchObject({ id: old.id, status: 'CANCELLED' });
    expect(res.booking).toMatchObject({
      status: 'CONFIRMED',
      barberId: f.ali.id,
      customerId: f.customer.id,
      serviceId: f.haircut.id,
      startsAt: at('15:00'),
      endsAt: at('15:30'),
    });
    expect(res.booking.id).not.toBe(old.id);
  });

  it('switches barber when the original one is busy at the new time', async () => {
    const old = await book('10:00', f.ali.id);
    await book('15:00', f.ali.id, f.haircut.id, f.otherCustomer.id);

    const res = await rescheduleBooking(old.id, at('15:00'), opts);
    expect(res.ok && res.booking.barber.name).toBe('Omar');
  });

  it('can move into a time that overlaps its own current slot', async () => {
    const old = await book('10:00', f.ali.id, f.haircutBeard.id); // 10:00-11:00
    await book('10:00', f.omar.id, f.haircutBeard.id, f.otherCustomer.id); // Omar busy too

    const res = await rescheduleBooking(old.id, at('10:30'), opts); // 10:30-11:30
    expect(res.ok && res.booking.barberId).toBe(f.ali.id);
  });

  describe('keeps the old booking when the new slot fails', () => {
    it('slot taken on every barber', async () => {
      const old = await book('10:00', f.ali.id);
      await book('15:00', f.ali.id, f.haircut.id, f.otherCustomer.id);
      await book('15:00', f.omar.id, f.haircut.id, f.otherCustomer.id);

      expect(await rescheduleBooking(old.id, at('15:00'), opts)).toEqual({ ok: false, reason: 'slot_taken' });
      await expectUntouched(old, 3);
    });

    it('new time outside opening hours', async () => {
      const old = await book('10:00', f.ali.id);
      expect(await rescheduleBooking(old.id, at('22:00'), opts)).toEqual({ ok: false, reason: 'outside_hours' });
      await expectUntouched(old, 1);
    });

    it('60-minute service moved to 21:30', async () => {
      const old = await book('10:00', f.ali.id, f.haircutBeard.id);
      expect(await rescheduleBooking(old.id, at('21:30'), opts)).toEqual({ ok: false, reason: 'outside_hours' });
      await expectUntouched(old, 1);
    });

    it('new time in the past', async () => {
      const old = await book('16:00', f.ali.id);
      const res = await rescheduleBooking(old.id, at('11:00'), { now: at('12:00') });
      expect(res).toEqual({ ok: false, reason: 'in_past' });
      await expectUntouched(old, 1);
    });

    it('new time off the grid', async () => {
      const old = await book('10:00', f.ali.id);
      expect(await rescheduleBooking(old.id, at('15:10'), opts)).toEqual({ ok: false, reason: 'off_grid' });
      await expectUntouched(old, 1);
    });
  });

  it('refuses a booking that has already started', async () => {
    const old = await book('10:00', f.ali.id);
    const res = await rescheduleBooking(old.id, at('15:00'), { now: at('10:10') });
    expect(res).toEqual({ ok: false, reason: 'already_started' });
    await expectUntouched(old, 1);
  });

  it('refuses a cancelled booking', async () => {
    const old = await book('10:00', f.ali.id);
    await cancelBooking(old.id);
    expect(await rescheduleBooking(old.id, at('15:00'), opts)).toEqual({ ok: false, reason: 'not_active' });
  });

  it('reports not_found for an unknown id', async () => {
    expect(await rescheduleBooking(999, at('15:00'), opts)).toEqual({ ok: false, reason: 'not_found' });
  });
});
