import type { Customer } from '@prisma/client';
import express from 'express';
import type { BackgroundTasks } from './background';
import type { ChannelAdapter } from './channels/types';
import { replyTo } from './messaging/reply';
import { healthRouter } from './routes/health';
import { channelWebhook } from './routes/webhook';
import type { MessageParser } from './understanding/parser';

export interface AppDeps {
  telegram: ChannelAdapter;
  tasks: BackgroundTasks;
  parser: MessageParser;
  /** The clock, injectable for tests. Defaults to the real one. */
  now?: () => Date;
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.use(express.json());
  app.use(healthRouter);
  const reply = (customer: Customer, text: string) =>
    replyTo(customer, text, { parser: deps.parser, now: deps.now });
  app.post('/webhook/telegram', channelWebhook(deps.telegram, deps.tasks, reply));
  return app;
}
