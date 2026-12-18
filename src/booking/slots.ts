import { prisma } from '../db';
import { fail, type ClockOptions, type GetFreeSlotsResult, type Slot } from './results';
import { CLOSE_HOUR, OPEN_HOUR, SLOT_MINUTES, WINDOWS, parseShopDate, type TimeWindow } from './time';

/**
 * Free start times on a shop-local date for one service, on the 30-minute grid.
 * A slot is offered when it starts after `now`, starts inside the window (if
 * given), ends by closing time, and at least one barber has no overlapping
 * confirmed booking. Each slot names the barber who would take it (lowest id
 * first).
 *
 * This is for offering times; createBooking re-checks at insert time.
 * `ignoreBookingId` treats that booking as already gone, for offering new
 * times to a booking that is being moved.
 */
export async function getFreeSlots(
  date: string,
  serviceId: number,
  window?: TimeWindow,
  opts: ClockOptions & { ignoreBookingId?: number } = {},
): Promise<GetFreeSlotsResult> {
  const now = (opts.now ?? new Date()).getTime();
  const db = opts.db ?? prisma;

  const day = parseShopDate(date);
  if (!day) return fail('invalid_date');

  const service = await db.service.findUnique({ where: { id: serviceId } });
  if (!service) return fail('unknown_service');

  const open = day.set({ hour: OPEN_HOUR });
  const close = day.set({ hour: CLOSE_HOUR });
  const from = window ? day.set({ hour: WINDOWS[window].from }) : open;
  const to = window ? day.set({ hour: WINDOWS[window].to }) : close;

  const [barbers, bookings] = await Promise.all([
    db.barber.findMany({ orderBy: { id: 'asc' } }),
    db.booking.findMany({
      where: {
        status: 'CONFIRMED',
        // A reschedule may move a booking into time that overlaps its own slot.
        ...(opts.ignoreBookingId !== undefined && { id: { not: opts.ignoreBookingId } }),
        startsAt: { lt: close.toJSDate() },
        endsAt: { gt: open.toJSDate() },
      },
      select: { barberId: true, startsAt: true, endsAt: true },
    }),
  ]);

  const isFree = (barberId: number, start: number, end: number) =>
    !bookings.some(
      (b) => b.barberId === barberId && b.startsAt.getTime() < end && b.endsAt.getTime() > start,
    );

  const slots: Slot[] = [];
  for (let start = from; start < to; start = start.plus({ minutes: SLOT_MINUTES })) {
    const end = start.plus({ minutes: service.durationMin });
    if (end > close) break;
    if (start.toMillis() <= now) continue;

    const barber = barbers.find((b) => isFree(b.id, start.toMillis(), end.toMillis()));
    if (barber) {
      slots.push({
        startsAt: start.toJSDate(),
        endsAt: end.toJSDate(),
        barberId: barber.id,
        barberName: barber.name,
      });
    }
  }

  return { ok: true, slots };
}
