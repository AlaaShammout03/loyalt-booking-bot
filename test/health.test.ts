import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { BackgroundTasks } from '../src/background';
import { TelegramAdapter } from '../src/channels/telegram';
import { prisma } from '../src/db';
import { FakeParser } from './helpers/fake-parser';

const app = createApp({
  telegram: new TelegramAdapter({ botToken: 'test-token', webhookSecret: 'test-secret' }),
  tasks: new BackgroundTasks(),
  parser: new FakeParser(),
  diary: { user: 'staff', password: 'test-password' },
});

describe('GET /health', () => {
  afterAll(() => prisma.$disconnect());

  it('reports the server and database as up', async () => {
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'ok' });
  });
});
