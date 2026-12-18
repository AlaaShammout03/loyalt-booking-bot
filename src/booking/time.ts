import { DateTime } from 'luxon';

// Shop rules. Asia/Dubai is UTC+4 all year (no daylight saving).
export const SHOP_TZ = 'Asia/Dubai';
export const OPEN_HOUR = 10;
export const CLOSE_HOUR = 22;
export const SLOT_MINUTES = 30;

export type TimeWindow = 'morning' | 'afternoon' | 'evening';

/** Slot start must fall in [from, to), in shop hours. */
export const WINDOWS: Record<TimeWindow, { from: number; to: number }> = {
  morning: { from: 10, to: 12 },
  afternoon: { from: 12, to: 17 },
  evening: { from: 17, to: 22 },
};

/** Midnight at the start of a shop-local 'YYYY-MM-DD', or null if it is not a real date. */
export function parseShopDate(date: string): DateTime | null {
  const day = DateTime.fromFormat(date, 'yyyy-MM-dd', { zone: SHOP_TZ });
  return day.isValid ? day : null;
}

export function toShopTime(instant: Date): DateTime {
  return DateTime.fromJSDate(instant, { zone: SHOP_TZ });
}

export function addMinutes(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * 60_000);
}

/** Is the shop open at this shop-local 'HH:mm'? Closing time itself is not open. */
export function isWithinHours(time: string): boolean {
  const hour = Number(time.slice(0, 2));
  return hour >= OPEN_HOUR && hour < CLOSE_HOUR;
}

export type StartProblem = 'in_past' | 'outside_hours' | 'off_grid';

/**
 * Checks a proposed start for a service of the given length:
 * it must be after `now`, start at or after opening, end by closing on the
 * same shop-local day, and sit on the 30-minute grid.
 */
export function checkStart(startsAt: Date, durationMin: number, now: Date): StartProblem | null {
  if (Number.isNaN(startsAt.getTime())) {
    throw new TypeError('startsAt is not a valid date');
  }
  if (startsAt.getTime() <= now.getTime()) return 'in_past';

  const start = toShopTime(startsAt);
  const day = start.startOf('day');
  const open = day.set({ hour: OPEN_HOUR });
  const close = day.set({ hour: CLOSE_HOUR });
  const end = start.plus({ minutes: durationMin });
  if (start < open || end > close) return 'outside_hours';

  if (start.minute % SLOT_MINUTES !== 0 || start.second !== 0 || start.millisecond !== 0) {
    return 'off_grid';
  }
  return null;
}
