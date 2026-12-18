import { config } from './config';
import { createApp } from './app';
import { BackgroundTasks } from './background';
import { TelegramAdapter } from './channels/telegram';
import { prisma } from './db';
import { startReminderSchedule } from './reminders/schedule';
import { LlmParser } from './understanding/parser';

const tasks = new BackgroundTasks();
const telegram = new TelegramAdapter({
  botToken: config.TELEGRAM_BOT_TOKEN,
  webhookSecret: config.TELEGRAM_WEBHOOK_SECRET,
});

const parser = new LlmParser({
  apiKey: config.LLM_API_KEY,
  baseURL: config.LLM_BASE_URL,
  model: config.LLM_MODEL,
});

const diary = { user: config.DIARY_USER, password: config.DIARY_PASSWORD };

const server = createApp({ telegram, tasks, parser, diary }).listen(config.PORT, (err?: Error) => {
  // Express 5 calls this for a failed listen too, e.g. when the port is in use.
  if (err) {
    console.error(`Could not listen on port ${config.PORT}: ${err.message}`);
    process.exit(1);
  }
  console.log(`Server listening on http://localhost:${config.PORT}`);
});

const reminders = startReminderSchedule(telegram);

function shutdown() {
  // No new reminder run starts from here on.
  const remindersStopped = reminders.stop();
  server.close(() => {
    // Finish replies and any reminder run already under way before closing the database.
    Promise.all([tasks.drain(), remindersStopped])
      .then(() => prisma.$disconnect())
      .finally(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
