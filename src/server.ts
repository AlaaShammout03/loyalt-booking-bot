import { config } from './config';
import { createApp } from './app';
import { BackgroundTasks } from './background';
import { TelegramAdapter } from './channels/telegram';
import { prisma } from './db';

const tasks = new BackgroundTasks();
const telegram = new TelegramAdapter({
  botToken: config.TELEGRAM_BOT_TOKEN,
  webhookSecret: config.TELEGRAM_WEBHOOK_SECRET,
});

const server = createApp({ telegram, tasks }).listen(config.PORT, () => {
  console.log(`Server listening on http://localhost:${config.PORT}`);
});

function shutdown() {
  server.close(() => {
    // Finish replies already under way before closing the database.
    tasks
      .drain()
      .then(() => prisma.$disconnect())
      .finally(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
