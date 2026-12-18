import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { T } from '../../src/conversation/templates';
import { prisma } from '../../src/db';
import { ParseError } from '../../src/understanding/parser';
import { DAY, resetDb, seedFixtures, type Fixtures } from '../helpers/db';
import { FakeParser, chat, stateOf } from '../helpers/fake-parser';

const BOOK_6PM = 'haircut tomorrow at 6pm';
const OFFERS_6PM =
  'Free times for Haircut on Wed 10 Mar:\n1. 18:00\n2. 17:30\n3. 18:30\nReply with a number.';
const BOOKED_6PM = 'Booked: Haircut with Ali, Wed 10 Mar, 18:00–18:30. Reply "change" or "cancel" anytime.';

let f: Fixtures;
let parser: FakeParser;
let say: ReturnType<typeof chat>;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
  parser = new FakeParser().on(BOOK_6PM, { intent: 'book', service: 'haircut', date: DAY, time: '18:00' });
  say = chat(f.customer, parser);
  vi.restoreAllMocks();
});
afterAll(() => prisma.$disconnect());

const customerBookings = () => prisma.booking.findMany({ where: { customerId: f.customer.id } });

describe('the LLM failing', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('not understood: replies with the fallback and saves nothing', async () => {
    parser.fail('can I come tmrw', new ParseError('not JSON'));

    expect(await say('can I come tmrw')).toBe(T.fallback());
    expect(await stateOf(f.customer.id)).toBeNull();
    expect(console.error).toHaveBeenCalled();
  });

  it('unavailable: says to try again in a minute, not to reword the message', async () => {
    parser.fail('can I come tmrw');

    expect(await say('can I come tmrw')).toBe(T.unavailable());
    expect(T.unavailable()).toContain('try again in a minute');
    expect(await stateOf(f.customer.id)).toBeNull();
    expect(console.error).toHaveBeenCalled();
  });

  it('unavailable while offers are waiting: says so, and that a number still works', async () => {
    parser.fail('hmm which is best');
    await say(BOOK_6PM);

    expect(await say('hmm which is best')).toBe(`${T.unavailable()}\n${T.invalidChoice(3)}`);
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });
    expect(await say('1')).toBe(BOOKED_6PM);
  });
});

describe('two messages from the same customer at once', () => {
  it('two "1"s for the same offer book once', async () => {
    await say(BOOK_6PM);

    const replies = await Promise.all([say('1'), say('1')]);

    expect(replies.sort()).toEqual([BOOKED_6PM, T.nothingToChoose()].sort());
    expect(await customerBookings()).toHaveLength(1);
  });

  it('"1" and "2" at once book only one of them', async () => {
    await say(BOOK_6PM);

    const replies = await Promise.all([say('1'), say('2')]);

    expect(replies.filter((r) => r.startsWith('Booked:'))).toHaveLength(1);
    expect(replies).toContain(T.nothingToChoose());
    expect(await customerBookings()).toHaveLength(1);
  });

  it('the second message waits for the first to finish, then sees its state', async () => {
    const gate = parser.gate(BOOK_6PM);

    // Message A takes the customer lock, then sits in the (slow) LLM call.
    const a = say(BOOK_6PM);
    await gate.started;

    // Message B arrives while A is still being handled.
    let bDone = false;
    const b = say('1').then((reply) => {
      bDone = true;
      return reply;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(bDone).toBe(false);

    gate.release();
    // B ran after A, so its "1" picks the offer A just made.
    expect(await a).toBe(OFFERS_6PM);
    expect(await b).toBe(BOOKED_6PM);
    expect(await customerBookings()).toHaveLength(1);
  });

  it('messages from different customers do not wait for each other', async () => {
    const gate = parser.gate(BOOK_6PM);
    const a = say(BOOK_6PM);
    await gate.started;

    // Another customer is answered while the first one's LLM call is still open.
    const other = chat(f.otherCustomer, parser);
    expect(await other('help')).toBe(T.help());

    gate.release();
    await a;
  });
});
