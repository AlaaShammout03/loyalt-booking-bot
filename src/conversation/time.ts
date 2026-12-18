import { DateTime } from 'luxon';
import { SHOP_TZ, toShopTime } from '../booking/time';

/**
 * "6" means 18:00: the shop opens at 10:00, so an hour from 1 to 9 can only
 * mean the evening. Applied in our code, whatever the LLM did with am/pm.
 */
export function normalizeTime(time: string | undefined): string | undefined {
  if (!time) return undefined;
  const [h, m] = time.split(':').map(Number);
  if (h >= 1 && h <= 9) return `${String(h + 12).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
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
