import express from 'express';
import type { BackgroundTasks } from './background';
import type { ChannelAdapter } from './channels/types';
import { healthRouter } from './routes/health';
import { channelWebhook } from './routes/webhook';

export interface AppDeps {
  telegram: ChannelAdapter;
  tasks: BackgroundTasks;
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.use(express.json());
  app.use(healthRouter);
  app.post('/webhook/telegram', channelWebhook(deps.telegram, deps.tasks));
  return app;
}
