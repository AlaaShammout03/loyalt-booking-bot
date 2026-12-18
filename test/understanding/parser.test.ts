import { describe, expect, it, vi } from 'vitest';
import { LlmParser, ParseError, type ChatClient } from '../../src/understanding/parser';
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
      JSON.stringify({ intent: 'book', date: '2027-03-10', time: '18:00', service: 'haircut', window: null, optionNumber: null, mood: 'happy' }),
    );

    expect(await parser.parse('haircut tomorrow at 6pm', { now: NOW })).toEqual({
      intent: 'book',
      date: '2027-03-10',
      time: '18:00',
      service: 'haircut',
    });
  });

  it.each([
    ['invalid JSON', 'Sure! Here is the JSON: {intent: book}'],
    ['no content', null],
    ['an unknown intent', '{"intent":"buy"}'],
    ['a date that does not exist', '{"intent":"book","date":"2027-02-30"}'],
    ['a 12-hour time', '{"intent":"book","time":"6pm"}'],
    ['an unknown service', '{"intent":"book","service":"shave"}'],
    ['a non-object', '[1,2,3]'],
  ])('throws ParseError on %s', async (_label, content) => {
    const { parser } = parserWith(content);
    await expect(parser.parse('x', { now: NOW })).rejects.toBeInstanceOf(ParseError);
  });

  it('throws ParseError when the request fails (timeout, rate limit, network)', async () => {
    const { parser } = parserWith(new Error('429 rate limited'));
    await expect(parser.parse('x', { now: NOW })).rejects.toBeInstanceOf(ParseError);
  });
});
