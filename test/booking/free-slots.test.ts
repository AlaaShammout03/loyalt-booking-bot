import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelBooking, createBooking, getFreeSlots, type Slot } from '../../src/booking';
import { prisma } from '../../src/db';
import { DAY, NOW, at, resetDb, seedFixtures, type Fixtures } from '../helpers/db';

let f: Fixtures;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
});
afterAll(() => prisma.$disconnect());

async function book(hhmm: string, barberId: number, serviceId = f.haircut.id) {
  const res = await createBooking(
    { customerId: f.customer.id, serviceId, startsAt: at(hhmm), barberId },
    { now: NOW },
  );
  if (!res.ok) throw new Error(`setup booking failed: ${res.reason}`);
  return res.booking;
}

async function slots(serviceId: number, opts: { window?: 'morning' | 'afternoon' | 'evening'; now?: Date } = {}) {
  const res = await getFreeSlots(DAY, serviceId, opts.window, { now: opts.now ?? NOW });
  if (!res.ok) throw new Error(`getFreeSlots failed: ${res.reason}`);
  return res.slots;
}

const slotAt = (list: Slot[], hhmm: string) => list.find((s) => s.startsAt.getTime() === at(hhmm).getTime());

describe('getFreeSlots', () => {
  it('offers the full grid on an empty day: 24 haircut slots, 10:00 to 21:30', async () => {
    const list = await slots(f.haircut.id);
    expect(list).toHaveLength(24);
    expect(list[0]).toEqual({ startsAt: at('10:00'), endsAt: at('10:30'), barberId: f.ali.id, barberName: 'Ali' });
    expect(list.at(-1)).toMatchObject({ startsAt: at('21:30'), endsAt: at('22:00') });
  });

  it('offers 23 slots for a 60-minute service, the last at 21:00', async () => {
    const list = await slots(f.haircutBeard.id);
    expect(list).toHaveLength(23);
    expect(list.at(-1)).toMatchObject({ startsAt: at('21:00'), endsAt: at('22:00') });
  });

  it('gives the slot to the other barber when one is busy', async () => {
    await book('10:00', f.ali.id);
    const list = await slots(f.haircut.id);
    expect(slotAt(list, '10:00')).toMatchObject({ barberId: f.omar.id, barberName: 'Omar' });
    expect(slotAt(list, '10:30')).toMatchObject({ barberName: 'Ali' });
  });

  it('skips a slot when both barbers are busy', async () => {
    await book('10:00', f.ali.id);
    await book('10:00', f.omar.id);
    const list = await slots(f.haircut.id);
    expect(slotAt(list, '10:00')).toBeUndefined();
    expect(list).toHaveLength(23);
  });

  it('skips a 60-minute slot that would run into a later booking', async () => {
    await book('11:00', f.ali.id);
    await book('11:00', f.omar.id);
    const list = await slots(f.haircutBeard.id);
    expect(slotAt(list, '10:00')).toBeDefined(); // 10:00-11:00 ends as 11:00 starts
    expect(slotAt(list, '10:30')).toBeUndefined(); // 10:30-11:30 overlaps
    expect(slotAt(list, '11:00')).toBeUndefined();
    expect(slotAt(list, '11:30')).toBeDefined();
  });

  it('a 60-minute booking blocks both half-hour slots it covers', async () => {
    await book('14:00', f.ali.id, f.haircutBeard.id);
    await book('14:00', f.omar.id, f.haircutBeard.id);
    const list = await slots(f.haircut.id);
    expect(slotAt(list, '14:00')).toBeUndefined();
    expect(slotAt(list, '14:30')).toBeUndefined();
    expect(slotAt(list, '15:00')).toBeDefined();
  });

  it('drops slots that are not in the future', async () => {
    const list = await slots(f.haircut.id, { now: at('14:10') });
    expect(list[0].startsAt).toEqual(at('14:30'));
  });

  it('drops a slot starting exactly now', async () => {
    const list = await slots(f.haircut.id, { now: at('14:00') });
    expect(list[0].startsAt).toEqual(at('14:30'));
  });

  it('returns nothing for a past day', async () => {
    expect(await slots(f.haircut.id, { now: at('23:00') })).toEqual([]);
  });

  it.each([
    ['morning', '10:00', '11:30', 4],
    ['afternoon', '12:00', '16:30', 10],
    ['evening', '17:00', '21:30', 10],
  ] as const)('limits to the %s window (%s to %s)', async (window, first, last, count) => {
    const list = await slots(f.haircut.id, { window });
    expect(list).toHaveLength(count);
    expect(list[0].startsAt).toEqual(at(first));
    expect(list.at(-1)!.startsAt).toEqual(at(last));
  });

  it('ignores cancelled bookings', async () => {
    const a = await book('10:00', f.ali.id);
    const b = await book('10:00', f.omar.id);
    await cancelBooking(a.id);
    await cancelBooking(b.id);
    expect(slotAt(await slots(f.haircut.id), '10:00')).toMatchObject({ barberName: 'Ali' });
  });

  it('ignores bookings on other days', async () => {
    await createBooking(
      { customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('10:00'), barberId: f.ali.id },
      { now: NOW },
    );
    const res = await getFreeSlots('2027-03-11', f.haircut.id, undefined, { now: NOW });
    expect(res.ok && res.slots[0]).toMatchObject({ barberName: 'Ali' });
  });

  it('reports a bad date or unknown service', async () => {
    expect(await getFreeSlots('2027-02-30', f.haircut.id, undefined, { now: NOW })).toEqual({
      ok: false,
      reason: 'invalid_date',
    });
    expect(await getFreeSlots('tomorrow', f.haircut.id, undefined, { now: NOW })).toEqual({
      ok: false,
      reason: 'invalid_date',
    });
    expect(await getFreeSlots(DAY, 999, undefined, { now: NOW })).toEqual({ ok: false, reason: 'unknown_service' });
  });
});
