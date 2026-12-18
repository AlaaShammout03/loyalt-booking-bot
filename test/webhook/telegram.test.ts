import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createApp } from '../../src/app';
import { BackgroundTasks } from '../../src/background';
import { TELEGRAM_SECRET_HEADER, TelegramAdapter } from '../../src/channels/telegram';
import { prisma } from '../../src/db';
import { T } from '../../src/conversation/templates';
import { resetDb } from '../helpers/db';
import { FakeParser } from '../helpers/fake-parser';

const SECRET = 'test-secret';
const CHAT_ID = 5555;

let adapter: TelegramAdapter;
let tasks: BackgroundTasks;
let send: MockInstance<TelegramAdapter['send']>;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  await resetDb();
  adapter = new TelegramAdapter({ botToken: 'test-token', webhookSecret: SECRET });
  send = vi.spyOn(adapter, 'send').mockResolvedValue();
  tasks = new BackgroundTasks();
  // These tests are about the webhook, not the conversation: every message reads as "other".
  app = createApp({
    telegram: adapter,
    tasks,
    parser: new FakeParser({ intent: 'other' }),
    diary: { user: 'staff', password: 'test-password' },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => prisma.$disconnect());

/** A Telegram Update carrying one text message. */
function textUpdate(opts: { messageId?: number; chatId?: number; text?: string } = {}) {
  const chatId = opts.chatId ?? CHAT_ID;
  return {
    update_id: 900000 + (opts.messageId ?? 1),
    message: {
      message_id: opts.messageId ?? 1,
      date: 1_800_000_000,
      chat: { id: chatId, type: 'private', first_name: 'Sara' },
      from: { id: chatId, is_bot: false, first_name: 'Sara', last_name: 'Khan' },
      text: opts.text ?? 'Hi, can I get a haircut tomorrow?',
    },
  };
}

function post(body: object, secret: string | null = SECRET) {
  const req = request(app).post('/webhook/telegram');
  if (secret !== null) req.set(TELEGRAM_SECRET_HEADER, secret);
  return req.send(body);
}

const countMessages = (direction: 'IN' | 'OUT') => prisma.message.count({ where: { direction } });

describe('POST /webhook/telegram', () => {
  describe('duplicate delivery', () => {
    it('the same update posted twice is logged once and answered once', async () => {
      const update = textUpdate();

      expect((await post(update)).status).toBe(200);
      expect((await post(update)).status).toBe(200);
      await tasks.drain();

      expect(await countMessages('IN')).toBe(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(String(CHAT_ID), T.help());
      expect(await countMessages('OUT')).toBe(1);
    });

    it('the same update posted twice at the same moment is logged once and answered once', async () => {
      const update = textUpdate();

      const results = await Promise.all([post(update), post(update)]);
      await tasks.drain();

      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(await countMessages('IN')).toBe(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(await countMessages('OUT')).toBe(1);
      expect(await prisma.customer.count()).toBe(1);
    });

    it('a different message from the same chat is not a duplicate', async () => {
      await post(textUpdate({ messageId: 1 }));
      await post(textUpdate({ messageId: 2 }));
      await tasks.drain();

      expect(await countMessages('IN')).toBe(2);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('the same message_id in two different chats is not a duplicate', async () => {
      await post(textUpdate({ messageId: 1, chatId: 1 }));
      await post(textUpdate({ messageId: 1, chatId: 2 }));
      await tasks.drain();

      expect(await countMessages('IN')).toBe(2);
    });
  });

  describe('secret token', () => {
    it.each([
      ['missing', null],
      ['wrong', 'not-the-secret'],
      ['a prefix of the real one', SECRET.slice(0, -1)],
    ])('returns 401 when the secret is %s, and does nothing', async (_label, secret) => {
      const res = await post(textUpdate(), secret);
      await tasks.drain();

      expect(res.status).toBe(401);
      expect(await prisma.message.count()).toBe(0);
      expect(await prisma.customer.count()).toBe(0);
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('customers', () => {
    it('a new chat id creates a customer, linked to the logged message', async () => {
      await post(textUpdate({ chatId: 777 }));
      await tasks.drain();

      const customer = await prisma.customer.findUniqueOrThrow({
        where: { channel_externalId: { channel: 'telegram', externalId: '777' } },
      });
      expect(customer.name).toBe('Sara Khan');

      const messages = await prisma.message.findMany({ orderBy: { id: 'asc' } });
      expect(messages).toMatchObject([
        { direction: 'IN', channel: 'telegram', externalMessageId: '777:1', customerId: customer.id },
        { direction: 'OUT', channel: 'telegram', externalMessageId: null, customerId: customer.id, text: T.help() },
      ]);
    });

    it('a known chat id reuses its customer', async () => {
      await post(textUpdate({ messageId: 1 }));
      await post(textUpdate({ messageId: 2 }));
      await tasks.drain();

      expect(await prisma.customer.count()).toBe(1);
    });
  });

  describe('other updates and failures', () => {
    it('a non-text update (sticker) returns 200 and does nothing', async () => {
      const res = await post({
        update_id: 1,
        message: { message_id: 1, date: 1, chat: { id: CHAT_ID, type: 'private' }, sticker: { file_id: 'x' } },
      });
      await tasks.drain();

      expect(res.status).toBe(200);
      expect(await prisma.message.count()).toBe(0);
      expect(send).not.toHaveBeenCalled();
    });

    it('returns 500 when the message cannot be logged, so Telegram retries', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('database is down'));

      const res = await post(textUpdate());
      await tasks.drain();

      expect(res.status).toBe(500);
      expect(send).not.toHaveBeenCalled();
    });

    it('the retry after a 500 is handled normally', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('database is down'));

      await post(textUpdate());
      const retry = await post(textUpdate());
      await tasks.drain();

      expect(retry.status).toBe(200);
      expect(await countMessages('IN')).toBe(1);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('when working out the reply fails, the customer is told to try again', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const real = prisma.$transaction.bind(prisma);
      vi.spyOn(prisma, '$transaction')
        .mockImplementationOnce(real as typeof prisma.$transaction) // logging the message
        .mockRejectedValueOnce(new Error('database went away')); // the conversation

      const res = await post(textUpdate());
      await tasks.drain();

      expect(res.status).toBe(200);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(String(CHAT_ID), T.error());
      expect(await countMessages('OUT')).toBe(1);
    });

    it('a failed send still returns 200 and logs no outgoing message', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      send.mockRejectedValueOnce(new Error('Telegram is down'));

      const res = await post(textUpdate());
      await tasks.drain();

      expect(res.status).toBe(200);
      expect(await countMessages('IN')).toBe(1);
      expect(await countMessages('OUT')).toBe(0);
    });
  });
});

describe('TelegramAdapter.send', () => {
  it('posts chat_id and text to sendMessage', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const real = new TelegramAdapter({ botToken: 'abc:123', webhookSecret: SECRET });

    await real.send('5555', 'hello');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.telegram.org/botabc:123/sendMessage');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ chat_id: '5555', text: 'hello' });
  });

  it('throws without the bot token in the message when Telegram refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), { status: 400 }),
      ),
    );
    const real = new TelegramAdapter({ botToken: 'abc:123', webhookSecret: SECRET });

    const err = await real.send('5555', 'hello').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('chat not found');
    expect((err as Error).message).not.toContain('abc:123');
  });
});
