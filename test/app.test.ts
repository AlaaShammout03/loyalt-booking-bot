import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe('error responses give nothing away', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => prisma.$disconnect());

  it('malformed JSON from a stranger: 400 in plain text, no stack trace', async () => {
    const res = await request(app).post('/webhook/telegram').set('Content-Type', 'application/json').send('{bad');

    expect(res.status).toBe(400);
    expect(res.text).toBe('Bad request.');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('an unexpected error: 500 without its message, which is logged instead', async () => {
    vi.spyOn(prisma.barber, 'findMany').mockRejectedValueOnce(new Error('password=hunter2'));

    const res = await request(app).get('/diary').auth('staff', 'test-password');

    expect(res.status).toBe(500);
    expect(res.text).toBe('Something went wrong. Please try again.');
    expect(console.error).toHaveBeenCalled();
  });
});
