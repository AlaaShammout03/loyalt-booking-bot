import cron from 'node-cron';
import { SHOP_TZ } from '../booking/time';
import type { ChannelAdapter } from '../channels/types';
import { sendDayBeforeReminders } from './day-before';

export interface ReminderSchedule {
  /** Stops new runs and resolves once a run already under way has finished. */
  stop(): Promise<void>;
}

/**
 * Runs the day-before reminders every 15 minutes from 10:00 to 19:45 shop
 * time. sendDayBeforeReminders checks the hours itself as well, so a manual
 * run follows the same rule.
 */
export function startReminderSchedule(adapter: ChannelAdapter): ReminderSchedule {
  let running: Promise<void> = Promise.resolve();

  const task = cron.schedule(
    '*/15 10-19 * * *',
    () => {
      running = sendDayBeforeReminders({ adapter })
        .then(({ sent, failed }) => {
          if (sent || failed) console.log(`[reminders] sent ${sent}, failed ${failed}`);
        })
        .catch((err: unknown) => {
          console.error('[reminders] run failed:', err);
        });
      return running;
    },
    { timezone: SHOP_TZ, noOverlap: true },
  );

  return {
    async stop() {
      await task.stop();
      await running;
    },
  };
}
