/**
 * Runs the day-before reminders once, now, instead of waiting for the
 * 15-minute schedule.
 *
 *   npm run reminders:run
 *
 * Follows the same rules as the schedule: only bookings starting tomorrow
 * (Dubai date), each reminded once, and only between 10:00 and 20:00 Dubai time.
 */
import { config } from '../src/config';
import { TelegramAdapter } from '../src/channels/telegram';
import { prisma } from '../src/db';
import { REMINDER_FROM_HOUR, REMINDER_UNTIL_HOUR, sendDayBeforeReminders } from '../src/reminders/day-before';

async function main() {
  const adapter = new TelegramAdapter({
    botToken: config.TELEGRAM_BOT_TOKEN,
    webhookSecret: config.TELEGRAM_WEBHOOK_SECRET,
  });

  const result = await sendDayBeforeReminders({ adapter });
  if (result.quietHours) {
    console.log(
      `Quiet hours (reminders go out ${REMINDER_FROM_HOUR}:00–${REMINDER_UNTIL_HOUR}:00 Dubai time): nothing sent.`,
    );
  } else {
    console.log(`Sent ${result.sent} reminder(s), ${result.failed} failed.`);
  }
  if (result.failed > 0) process.exitCode = 1;
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
