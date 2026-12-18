import { toShopTime } from '../booking/time';
import type { ChannelAdapter } from '../channels/types';
import { T } from '../conversation/templates';
import { prisma } from '../db';
import { sendAndLog } from '../messaging/outbound';

/** Reminders go out only from 10:00 to 20:00 shop time (Asia/Dubai). */
export const REMINDER_FROM_HOUR = 10;
export const REMINDER_UNTIL_HOUR = 20;

export interface ReminderRunResult {
  sent: number;
  failed: number;
  /** True when the run was outside sending hours, so nothing was looked at. */
  quietHours: boolean;
}

export interface ReminderRunOptions {
  /** Only customers on this adapter's channel are reminded. */
  adapter: ChannelAdapter;
  /** The clock, injectable for tests. Defaults to the real one. */
  now?: Date;
}

/**
 * Sends a reminder for every confirmed booking that starts tomorrow (shop-local
 * date) and hasn't had one yet.
 *
 * Each booking is claimed with a conditional update (reminderSentAt still null)
 * before its message goes out, so two runs at the same time send it once. If
 * the send fails, the claim is released and the next run tries again.
 */
export async function sendDayBeforeReminders(opts: ReminderRunOptions): Promise<ReminderRunResult> {
  const now = opts.now ?? new Date();
  const local = toShopTime(now);
  if (local.hour < REMINDER_FROM_HOUR || local.hour >= REMINDER_UNTIL_HOUR) {
    return { sent: 0, failed: 0, quietHours: true };
  }

  const tomorrow = local.startOf('day').plus({ days: 1 });
  const bookings = await prisma.booking.findMany({
    where: {
      status: 'CONFIRMED',
      reminderSentAt: null,
      startsAt: { gte: tomorrow.toJSDate(), lt: tomorrow.plus({ days: 1 }).toJSDate() },
      customer: { channel: opts.adapter.channel },
    },
    include: { customer: true, barber: true, service: true },
    orderBy: { startsAt: 'asc' },
  });

  const result: ReminderRunResult = { sent: 0, failed: 0, quietHours: false };
  for (const booking of bookings) {
    const claim = await prisma.booking.updateMany({
      where: { id: booking.id, status: 'CONFIRMED', reminderSentAt: null },
      data: { reminderSentAt: now },
    });
    // Another run claimed it first, or it was cancelled since the search.
    if (claim.count === 0) continue;

    try {
      await sendAndLog(opts.adapter, booking.customer, T.dayBeforeReminder(booking));
      result.sent++;
    } catch (err) {
      result.failed++;
      console.error(`[reminders] booking ${booking.id} failed:`, err);
      // Release only our own claim, so the next run retries it.
      await prisma.booking.updateMany({
        where: { id: booking.id, reminderSentAt: now },
        data: { reminderSentAt: null },
      });
    }
  }
  return result;
}
