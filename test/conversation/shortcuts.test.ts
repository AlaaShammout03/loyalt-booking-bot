import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking } from '../../src/booking';
import { isOnlyATime, matchShortcut, mentionsBooking, normalize } from '../../src/conversation/shortcuts';
import { T } from '../../src/conversation/templates';
import { prisma } from '../../src/db';
import { DAY, NOW, at, resetDb, seedFixtures, type Fixtures } from '../helpers/db';
import { FakeParser, chat, stateOf } from '../helpers/fake-parser';

const WED_6PM = 'Haircut with Ali, Wed 10 Mar, 18:00–18:30';

describe('matchShortcut', () => {
  it.each(['cancel', 'Cancel!', '/cancel', '/cancel@LoyaltBot'])('"%s" on its own is a plain cancel', (text) => {
    expect(matchShortcut(text, false)).toEqual({ kind: 'plain_cancel' });
  });

  it.each([
    ['  CANCEL   my   booking. ', 'cancel'],
    ['cancel it', 'cancel'],
    ['change', 'reschedule'],
    ['Reschedule', 'reschedule'],
    ['move my booking', 'reschedule'],
    ['my bookings', 'my_bookings'],
    ['My Bookings?', 'my_bookings'],
    ['/bookings', 'my_bookings'],
  ])('"%s" is the %s intent', (text, intent) => {
    expect(matchShortcut(text, false)).toEqual({ kind: 'intent', intent: { intent } });
  });

  it.each(['help', 'HELP', '/help', '?', 'help!'])('"%s" is help', (text) => {
    expect(matchShortcut(text, false)).toEqual({ kind: 'help' });
  });

  it('a bare number is a choice, with no LLM', () => {
    expect(matchShortcut(' 2 ', false)).toEqual({ kind: 'intent', intent: { intent: 'choose_option', optionNumber: 2 } });
  });

  it('/start, with or without a payload', () => {
    expect(matchShortcut('/start', false)).toEqual({ kind: 'start' });
    expect(matchShortcut('/start ref123', false)).toEqual({ kind: 'start' });
  });

  it('yes and no count only while a cancel confirmation is pending', () => {
    expect(matchShortcut('Yes', true)).toEqual({ kind: 'yes' });
    expect(matchShortcut('ok!', true)).toEqual({ kind: 'yes' });
    expect(matchShortcut('nope', true)).toEqual({ kind: 'no' });
    expect(matchShortcut('yes', false)).toBeNull();
    expect(matchShortcut('no', false)).toBeNull();
  });

  it.each(['change to Saturday 7pm', 'cancel my booking please', 'haircut tomorrow', 'can I cancel?', '2pm'])(
    '"%s" goes to the LLM',
    (text) => {
      expect(matchShortcut(text, false)).toBeNull();
    },
  );

  it.each(['6pm', '6 PM', 'at 6', '6:30pm', '18:30', '6 p.m.'])('"%s" is only a time', (text) => {
    expect(isOnlyATime(text)).toBe(true);
  });

  it.each(['book at 6pm', 'Saturday 6pm', '6pm please move it', ''])('"%s" is not', (text) => {
    expect(isOnlyATime(text)).toBe(false);
  });

  it.each([
    ['Book at 6pm', true],
    ['move my booking to Saturday', true],
    ['I need an appointment', true],
    ['Saturday at 6pm', false],
    ['can I come Saturday instead?', false],
  ])('"%s" mentions a booking: %s', (text, expected) => {
    expect(mentionsBooking(text)).toBe(expected);
  });

  it('normalize', () => {
    expect(normalize('  Hello   THERE!!! ')).toBe('hello there');
    expect(normalize('?')).toBe('?');
  });
});

describe('shortcuts in the conversation', () => {
  let f: Fixtures;
  let parser: FakeParser;
  let say: ReturnType<typeof chat>;

  beforeEach(async () => {
    await resetDb();
    f = await seedFixtures();
    parser = new FakeParser();
    say = chat(f.customer, parser);
  });
  afterAll(() => prisma.$disconnect());

  it.each([
    ['Cancel!', `Cancel ${WED_6PM}? Reply yes or no.`],
    ['/cancel', `Cancel ${WED_6PM}? Reply yes or no.`],
    ['  my bookings ', `Your upcoming bookings:\n- ${WED_6PM}`],
    ['/bookings', `Your upcoming bookings:\n- ${WED_6PM}`],
    ['Reschedule', `When would you like to move ${WED_6PM} to? For example "Saturday at 6pm".`],
    ['change', `When would you like to move ${WED_6PM} to? For example "Saturday at 6pm".`],
    ['/help', T.help()],
    ['?', T.help()],
    ['2', T.nothingToChoose()],
  ])('"%s" is answered without the LLM', async (text, expected) => {
    await createBooking({ customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('18:00') }, { now: NOW });

    expect(await say(text)).toBe(expected);
    expect(parser.calls).toEqual([]);
  });

  it('"help" leaves pending offers in place', async () => {
    parser.on('haircut tomorrow at 6pm', { intent: 'book', service: 'haircut', date: DAY, time: '18:00' });
    await say('haircut tomorrow at 6pm');

    expect(await say('help')).toBe(T.help());
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });
    expect(await say('1')).toMatch(/^Booked: /);
  });

  it('"yes" with nothing pending goes to the LLM', async () => {
    parser.on('yes', { intent: 'other' });

    expect(await say('yes')).toBe(T.help());
    expect(parser.calls).toEqual(['yes']);
  });

  it('"change to Saturday 7pm" goes to the LLM', async () => {
    parser.on('change to Saturday 7pm', { intent: 'reschedule', date: '2027-03-13', time: '19:00' });

    expect(await say('change to Saturday 7pm')).toBe(T.noBookings());
    expect(parser.calls).toEqual(['change to Saturday 7pm']);
  });
});
