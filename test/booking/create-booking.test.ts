import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking } from '../../src/booking';
import { prisma } from '../../src/db';
import { NOW, at, resetDb, seedFixtures, type Fixtures } from '../helpers/db';

let f: Fixtures;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
});
afterAll(() => prisma.$disconnect());

const opts = { now: NOW };

describe('createBooking', () => {
  it('books a slot, computes endsAt from the service, and stores UTC', async () => {
    const res = await createBooking(
      { customerId: f.customer.id, serviceId: f.haircutBeard.id, startsAt: at('10:00'), barberId: f.ali.id },
      opts,
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.booking.barber.name).toBe('Ali');
    expect(res.booking.service.name).toBe('Haircut + beard');
    expect(res.booking.status).toBe('CONFIRMED');
    expect(res.booking.source).toBe('CHAT');
    // 10:00 in Dubai (UTC+4) is 06:00 UTC; 60 minutes later is 07:00 UTC.
    expect(res.booking.startsAt.toISOString()).toBe('2027-03-10T06:00:00.000Z');
    expect(res.booking.endsAt.toISOString()).toBe('2027-03-10T07:00:00.000Z');

    const [row] = await prisma.$queryRaw<{ utc: string }[]>`
      SELECT to_char("startsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS utc
      FROM "Booking" WHERE id = ${res.booking.id}`;
    expect(row.utc).toBe('2027-03-10 06:00');
  });

  it('records the source', async () => {
    const res = await createBooking(
      { customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('10:00'), source: 'STAFF' },
      opts,
    );
    expect(res.ok && res.booking.source).toBe('STAFF');
  });

  describe('overlaps', () => {
    it('rejects the same slot on the same barber', async () => {
      const input = { serviceId: f.haircut.id, startsAt: at('11:00'), barberId: f.ali.id };
      expect((await createBooking({ ...input, customerId: f.customer.id }, opts)).ok).toBe(true);

      const second = await createBooking({ ...input, customerId: f.otherCustomer.id }, opts);
      expect(second).toEqual({ ok: false, reason: 'slot_taken' });
    });

    it('rejects a partial overlap (60 min at 10:00, then 30 min at 10:30)', async () => {
      await createBooking(
        { customerId: f.customer.id, serviceId: f.haircutBeard.id, startsAt: at('10:00'), barberId: f.ali.id },
        opts,
      );
      const res = await createBooking(
        { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('10:30'), barberId: f.ali.id },
        opts,
      );
      expect(res).toEqual({ ok: false, reason: 'slot_taken' });
    });

    it('allows back-to-back bookings (10:00-10:30, then 10:30)', async () => {
      const first = await createBooking(
        { customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('10:00'), barberId: f.ali.id },
        opts,
      );
      const second = await createBooking(
        { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('10:30'), barberId: f.ali.id },
        opts,
      );
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
    });

    it('allows the same slot on a different barber', async () => {
      const base = { serviceId: f.haircut.id, startsAt: at('12:00') };
      expect((await createBooking({ ...base, customerId: f.customer.id, barberId: f.ali.id }, opts)).ok).toBe(true);
      expect((await createBooking({ ...base, customerId: f.otherCustomer.id, barberId: f.omar.id }, opts)).ok).toBe(true);
    });

    it('with no barber given, falls back to the next free one, then reports slot_taken', async () => {
      const base = { serviceId: f.haircut.id, startsAt: at('12:00') };
      const first = await createBooking({ ...base, customerId: f.customer.id }, opts);
      const second = await createBooking({ ...base, customerId: f.otherCustomer.id }, opts);
      const third = await createBooking({ ...base, customerId: f.otherCustomer.id }, opts);

      expect(first.ok && first.booking.barber.name).toBe('Ali');
      expect(second.ok && second.booking.barber.name).toBe('Omar');
      expect(third).toEqual({ ok: false, reason: 'slot_taken' });
    });

    it('the database itself refuses an overlap, even if our code is bypassed', async () => {
      const data = {
        barberId: f.ali.id,
        customerId: f.customer.id,
        serviceId: f.haircut.id,
        startsAt: at('15:00'),
        endsAt: at('15:30'),
      };
      await prisma.booking.create({ data });
      await expect(prisma.booking.create({ data })).rejects.toThrow(/booking_no_overlap/);
    });
  });

  describe('opening hours', () => {
    const book = (hhmm: string, serviceId: number) =>
      createBooking({ customerId: f.customer.id, serviceId, startsAt: at(hhmm), barberId: f.ali.id }, opts);

    it.each([
      ['before opening', '09:30'],
      ['starting at closing time', '22:00'],
      ['after closing', '22:30'],
    ])('rejects a haircut %s (%s)', async (_label, hhmm) => {
      expect(await book(hhmm, f.haircut.id)).toEqual({ ok: false, reason: 'outside_hours' });
    });

    it('rejects a 60-minute service at 21:30 (would end at 22:30)', async () => {
      expect(await book('21:30', f.haircutBeard.id)).toEqual({ ok: false, reason: 'outside_hours' });
    });

    it('accepts the first slot (10:00) and the last 30-minute slot (21:30)', async () => {
      expect((await book('10:00', f.haircut.id)).ok).toBe(true);
      expect((await book('21:30', f.haircut.id)).ok).toBe(true);
    });

    it('accepts a 60-minute service at 21:00 (ends exactly at 22:00)', async () => {
      expect((await book('21:00', f.haircutBeard.id)).ok).toBe(true);
    });

    it('rejects a time off the 30-minute grid', async () => {
      expect(await book('10:15', f.haircut.id)).toEqual({ ok: false, reason: 'off_grid' });
    });
  });

  describe('past times', () => {
    const now = at('14:00');
    const book = (hhmm: string) =>
      createBooking({ customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at(hhmm) }, { now });

    it('rejects a time earlier today', async () => {
      expect(await book('11:00')).toEqual({ ok: false, reason: 'in_past' });
    });

    it('rejects a time starting exactly now', async () => {
      expect(await book('14:00')).toEqual({ ok: false, reason: 'in_past' });
    });

    it('accepts the next slot', async () => {
      expect((await book('14:30')).ok).toBe(true);
    });
  });

  it('reports an unknown service or barber', async () => {
    expect(
      await createBooking({ customerId: f.customer.id, serviceId: 999, startsAt: at('10:00') }, opts),
    ).toEqual({ ok: false, reason: 'unknown_service' });
    expect(
      await createBooking(
        { customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('10:00'), barberId: 999 },
        opts,
      ),
    ).toEqual({ ok: false, reason: 'unknown_barber' });
  });

  it('a failed attempt leaves no rows behind', async () => {
    await createBooking({ customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('10:00'), barberId: f.ali.id }, opts);
    await createBooking({ customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('10:00'), barberId: f.ali.id }, opts);
    expect(await prisma.booking.count()).toBe(1);
  });
});
