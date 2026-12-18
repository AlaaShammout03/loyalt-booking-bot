import type { Customer } from '@prisma/client';
import express, { type ErrorRequestHandler } from 'express';
import type { BackgroundTasks } from './background';
import type { ChannelAdapter } from './channels/types';
import { replyTo } from './messaging/reply';
import { diaryRouter } from './routes/diary';
import { healthRouter } from './routes/health';
import { channelWebhook } from './routes/webhook';
import type { MessageParser } from './understanding/parser';

export interface AppDeps {
  telegram: ChannelAdapter;
  tasks: BackgroundTasks;
  parser: MessageParser;
  /** Basic-auth sign-in for the staff diary page. */
  diary: { user: string; password: string };
  /** The clock, injectable for tests. Defaults to the real one. */
  now?: () => Date;
}

/**
 * Plain-text errors with no details. Express's own handler sends the stack
 * trace to the client unless NODE_ENV is "production".
 */
const handleError: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  const given: unknown = err?.status;
  const status = typeof given === 'number' && given >= 400 && given < 500 ? given : 500;
  if (status === 500) console.error(`[http] ${req.method} ${req.path} failed:`, err);
  else console.warn(`[http] ${req.method} ${req.path} refused: ${status} ${err.type ?? ''}`.trim());

  res
    .status(status)
    .type('text/plain')
    .send(status === 500 ? 'Something went wrong. Please try again.' : 'Bad request.');
};

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.use(healthRouter);
  const reply = (customer: Customer, text: string) =>
    replyTo(customer, text, { parser: deps.parser, now: deps.now });
  app.post('/webhook/telegram', channelWebhook(deps.telegram, deps.tasks, reply));
  app.use(diaryRouter({ ...deps.diary, telegram: deps.telegram, now: deps.now }));
  app.use(handleError);
  return app;
}
