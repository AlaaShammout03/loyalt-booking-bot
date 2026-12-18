import { DateTime } from 'luxon';
import { SHOP_TZ, toShopTime } from '../booking/time';

/**
 * "6" means 18:00: the shop opens at 10:00, so an hour from 1 to 9 can only
 * mean the evening, unless the customer said "am". "9am" stays 09:00, and the
 * customer is told it isn't available rather than offered 21:00.
 */
export function normalizeTime(time: string | undefined, ampm?: 'am' | 'pm'): string | undefined {
  if (!time) return undefined;
  const [h, m] = time.split(':').map(Number);
  const evening = ampm === 'pm' ? h < 12 : h >= 1 && h <= 9 && ampm !== 'am';
  if (evening) return `${String(h + 12).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  return time;
}

/** A shop-local date and 'HH:mm' as an instant. */
export function shopInstant(date: string, time: string): Date {
  return DateTime.fromISO(`${date}T${time}`, { zone: SHOP_TZ }).toJSDate();
}

export function shopDate(instant: Date): string {
  return toShopTime(instant).toISODate()!;
}

export function shopHHmm(instant: Date): string {
  return toShopTime(instant).toFormat('HH:mm');
}

export function todayInShop(now: Date): string {
  return shopDate(now);
}
