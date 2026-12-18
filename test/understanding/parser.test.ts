import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmParser, ParseError, ParserUnavailableError, type ChatClient } from '../../src/understanding/parser';
import { NOW } from '../helpers/db';

/** An OpenAI-shaped client whose completion returns `content` (or throws). */
function stubClient(content: string | null | Error) {
  const create = vi.fn(async (_body: Parameters<ChatClient['chat']['completions']['create']>[0]) => {
    if (content instanceof Error) throw content;
    return { choices: [{ message: { content } }] };
  });
  const client: ChatClient = { chat: { completions: { create } } };
  return { client, create };
}

function parserWith(content: string | null | Error) {
  const stub = stubClient(content);
  const parser = new LlmParser({ apiKey: 'k', baseURL: 'http://llm.test', model: 'test-model', client: stub.client });
  return { parser, create: stub.create };
}

describe('LlmParser', () => {
  it('asks for JSON mode with the configured model, and gives the model the Dubai calendar', async () => {
    const { parser, create } = parserWith('{"intent":"other"}');

    await parser.parse('hello', { now: NOW });

    const body = create.mock.calls[0][0];
    expect(body).toMatchObject({ model: 'test-model', response_format: { type: 'json_object' }, temperature: 0 });
    const system = body.messages[0].content as string;
    expect(system).toContain('JSON');
    expect(system).toContain('Tuesday 2027-03-09 (today)');
    expect(system).toContain('Wednesday 2027-03-10 (tomorrow)');
    expect(body.messages[1]).toEqual({ role: 'user', content: 'hello' });
  });

  it('turns nulls into missing fields and drops unknown keys', async () => {
    const { parser } = parserWith(
      JSON.stringify({ intent: 'book', date: '2027-03-10', time: '18:00', ampm: 'pm', service: 'haircut', window: null, optionNumber: null, mood: 'happy' }),
    );

    expect(await parser.parse('haircut tomorrow at 6pm', { now: NOW })).toEqual({
      intent: 'book',
      date: '2027-03-10',
      time: '18:00',
      ampm: 'pm',
      service: 'haircut',
    });
  });

  it.each([
    ['left out', '{"date":"2027-03-13","time":"18:00"}'],
    ['null', '{"intent":null,"date":"2027-03-13","time":"18:00"}'],
  ])('an intent that is %s counts as "other", keeping the day and time', async (_label, content) => {
    const { parser } = parserWith(content);
    expect(await parser.parse('Saturday at 6pm', { now: NOW })).toEqual({
      intent: 'other',
      date: '2027-03-13',
      time: '18:00',
    });
  });

  it.each([
    ['invalid JSON', 'Sure! Here is the JSON: {intent: book}'],
    ['no content', null],
    ['an unknown intent', '{"intent":"buy"}'],
    ['a date that does not exist', '{"intent":"book","date":"2027-02-30"}'],
    ['a 12-hour time', '{"intent":"book","time":"6pm"}'],
    ['an unknown am/pm', '{"intent":"book","time":"06:00","ampm":"evening"}'],
    ['an unknown service', '{"intent":"book","service":"shave"}'],
    ['a non-object', '[1,2,3]'],
  ])('throws ParseError on %s', async (_label, content) => {
    const { parser } = parserWith(content);
    await expect(parser.parse('x', { now: NOW })).rejects.toBeInstanceOf(ParseError);
  });

  it('throws ParserUnavailableError when the request fails', async () => {
    const { parser } = parserWith(new Error('network down'));
    await expect(parser.parse('x', { now: NOW })).rejects.toBeInstanceOf(ParserUnavailableError);
  });
});

// The real OpenAI client against a local server: what matters here is how the
// client itself behaves on a rate limit or a server that never answers.
describe('LlmParser with the real client', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });

  async function parserFor(handler: RequestListener, deadlineMs?: number) {
    const started = createServer(handler);
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
    const { port } = started.address() as AddressInfo;
    return new LlmParser({ apiKey: 'k', baseURL: `http://127.0.0.1:${port}`, model: 'm', deadlineMs });
  }

  const json = { 'Content-Type': 'application/json' };

  it('a 429 with "Retry-After: 45" fails at once: no waiting, no second request', async () => {
    let requests = 0;
    const parser = await parserFor((_req, res) => {
      requests++;
      res.writeHead(429, { ...json, 'Retry-After': '45' }).end('{"error":{"message":"rate limited"}}');
    });

    const start = Date.now();
    await expect(parser.parse('x', { now: NOW })).rejects.toBeInstanceOf(ParserUnavailableError);
    expect(Date.now() - start).toBeLessThan(2_000);
    expect(requests).toBe(1);
  });

  it.each<[string, RequestListener]>([
    ['never answers', () => {}],
    ['sends headers but never finishes the body', (_req, res) => void res.writeHead(200, json).write('{"choices":')],
  ])('gives up at the deadline when the server %s', async (_label, handler) => {
    const parser = await parserFor(handler, 200);

    const start = Date.now();
    await expect(parser.parse('x', { now: NOW })).rejects.toBeInstanceOf(ParserUnavailableError);
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it("Groq's json_validate_failed means the message wasn't understood, not that the LLM is down", async () => {
    const parser = await parserFor((_req, res) => {
      res.writeHead(400, json).end('{"error":{"message":"Failed to generate JSON","code":"json_validate_failed"}}');
    });
    await expect(parser.parse('x', { now: NOW })).rejects.toBeInstanceOf(ParseError);
  });
});
