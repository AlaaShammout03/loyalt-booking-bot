import { config } from './config';
import { createApp } from './app';
import { prisma } from './db';

const server = createApp().listen(config.PORT, () => {
  console.log(`Server listening on http://localhost:${config.PORT}`);
});

function shutdown() {
  server.close(() => {
    prisma.$disconnect().finally(() => process.exit(0));
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
