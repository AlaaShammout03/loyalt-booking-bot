import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking } from '../../src/booking';
import { T } from '../../src/conversation/templates';
import { prisma } from '../../src/db';
import { DAY, NOW, at, dubai, resetDb, seedFixtures, type Fixtures } from '../helpers/db';
import { FakeParser, chat, minutesAfter, stateOf } from '../helpers/fake-parser';

// NOW is Tue 9 Mar 2027 12:00 in Dubai; DAY is Wed 10 Mar.
const SATURDAY = '2027-03-13';
const BOOK_6PM = 'haircut tomorrow at 6pm';
const SAT_6PM_OFFERS =
  'Free times for Haircut on Sat 13 Mar:\n1. 18:00\n2. 17:30\n3. 18:30\nReply with a number.';
const MOVING_WED = 'Moving your Haircut on Wed 10 Mar, 18:00.\n';

let f: Fixtures;
let parser: FakeParser;
let say: ReturnType<typeof chat>;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
  parser = new FakeParser().on(BOOK_6PM, { intent: 'book', service: 'haircut', date: DAY, time: '18:00' });
  say = chat(f.customer, parser);
});
afterAll(() => prisma.$disconnect());

async function book(startsAt: Date) {
  const r = await createBooking({ customerId: f.customer.id, serviceId: f.haircut.id, startsAt }, { now: NOW });
  if (!r.ok) throw new Error(`setup booking failed: ${r.reason}`);
  return r.booking;
}

/** Books out both barbers from one time up to another, as someone else. */
async function fill(from: string, to: string) {
  for (let t = at(from); t < at(to); t = minutesAfter(t, 30)) {
    for (const barberId of [f.ali.id, f.omar.id]) {
      const r = await createBooking(
        { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: t, barberId },
        { now: NOW },
      );
      if (!r.ok) throw new Error(`setup booking failed: ${r.reason}`);
    }
  }
}

const confirmed = () =>
  prisma.booking.findMany({
    where: { customerId: f.customer.id, status: 'CONFIRMED' },
    orderBy: { startsAt: 'asc' },
  });

describe('changing the day while offers are waiting', () => {
  // The LLM may read a bare day as any of these, so each must work.
  it.each(['other', 'book', 'choose_option', 'reschedule'] as const)(
    '"Saturday instead" (read as %s) offers Saturday, same service and time',
    async (intent) => {
      parser.on('Saturday instead', { intent, date: SATURDAY });
      await say(BOOK_6PM);

      expect(await say('Saturday instead')).toBe(SAT_6PM_OFFERS);
      expect(await say('1')).toMatch(/^Booked: Haircut with Ali, Sat 13 Mar, 18:00/);
    },
  );

  it('a part of day on its own changes the time, same day', async () => {
    parser.on('something in the morning?', { intent: 'other', window: 'morning' });
    await say(BOOK_6PM);

    expect(await say('something in the morning?')).toBe(
      'Free times for Haircut on Wed 10 Mar:\n1. 10:00\n2. 10:30\n3. 11:00\nReply with a number.',
    );
  });

  it('naming another service keeps the day and time', async () => {
    parser.on('with beard actually', { intent: 'other', service: 'haircut_beard' });
    await say(BOOK_6PM);

    expect(await say('with beard actually')).toBe(
      'Free times for Haircut + beard on Wed 10 Mar:\n1. 18:00\n2. 17:30\n3. 18:30\nReply with a number.',
    );
  });

  it('a day that has passed asks for another one, and keeps the service', async () => {
    parser.on('monday', { intent: 'other', date: '2027-03-08' }).on('saturday', { intent: 'other', date: SATURDAY });
    await say(BOOK_6PM);

    expect(await say('monday')).toBe(T.datePassed());
    expect(await say('saturday')).toBe(SAT_6PM_OFFERS);
  });

  it('"move my booking to Saturday" is about the existing booking, not the offers', async () => {
    await book(dubai('2027-03-11T11:00'));
    parser.on('move my booking to Saturday', { intent: 'reschedule', date: SATURDAY });
    await say(BOOK_6PM);

    expect(await say('move my booking to Saturday')).toMatch(/^Moving your Haircut on Thu 11 Mar, 11:00\./);
  });
});

describe('answering while moving a booking', () => {
  it.each(['other', 'book', 'reschedule'] as const)(
    '"Saturday at 6pm" (read as %s) after "when would you like to move it?" moves it, with no second booking',
    async (intent) => {
      const old = await book(at('18:00'));
      parser.on('Saturday at 6pm', { intent, date: SATURDAY, time: '18:00' });
      expect(await say('change')).toBe(T.askNewTime(old));

      expect(await say('Saturday at 6pm')).toBe(MOVING_WED + SAT_6PM_OFFERS);
      expect(await say('1')).toMatch(/^Changed: Haircut with Ali, Sat 13 Mar, 18:00/);
      expect(await confirmed()).toMatchObject([{ startsAt: dubai(`${SATURDAY}T18:00`) }]);
    },
  );

  it('"Saturday instead" while the new times are showing still moves the same booking', async () => {
    await book(at('18:00'));
    parser
      .on('change to 7pm', { intent: 'reschedule', time: '19:00' })
      .on('Saturday instead', { intent: 'book', date: SATURDAY });
    await say('change to 7pm');

    expect(await say('Saturday instead')).toBe(
      `${MOVING_WED}Free times for Haircut on Sat 13 Mar:\n1. 19:00\n2. 18:30\n3. 19:30\nReply with a number.`,
    );
    await say('1');
    expect(await confirmed()).toMatchObject([{ startsAt: dubai(`${SATURDAY}T19:00`) }]);
  });
});

describe('a move that is waiting does not capture a new booking', () => {
  beforeEach(async () => {
    await book(at('12:00'));
    parser
      .on('change to 6pm', { intent: 'reschedule', time: '18:00' })
      .on('book at 6pm', { intent: 'book', time: '18:00' })
      .on('6pm', { intent: 'book', time: '18:00' });
    await say('change to 6pm');
  });

  it('"book at 6pm" with 18:00 on offer starts a new booking and moves nothing', async () => {
    expect(await say('book at 6pm')).toMatch(/^Which service would you like\?/);
    expect(await confirmed()).toMatchObject([{ startsAt: at('12:00') }]);
  });

  it('"book at 6pm" after the offers expired starts a new booking', async () => {
    expect(await say('book at 6pm', minutesAfter(NOW, 31))).toMatch(/^Which service would you like\?/);
  });

  it('a bare "6pm" is still a choice, even when read as "book"', async () => {
    expect(await say('6pm')).toMatch(/^Changed: Haircut with Ali, Wed 10 Mar, 18:00/);
  });

  it('a bare "6pm" after the offers expired gets fresh ones and moves nothing', async () => {
    expect(await say('6pm', minutesAfter(NOW, 31))).toMatch(/^Those times were offered over 30 minutes ago/);
    expect(await confirmed()).toMatchObject([{ startsAt: at('12:00') }]);
  });
});

describe('a day or time while a list of bookings is waiting', () => {
  const LIST =
    '1. Haircut with Ali, Wed 10 Mar, 18:00–18:30\n2. Haircut with Ali, Thu 11 Mar, 11:00–11:30\nReply with a number.';
  let wed: Awaited<ReturnType<typeof book>>;
  let thu: Awaited<ReturnType<typeof book>>;

  beforeEach(async () => {
    wed = await book(at('18:00'));
    thu = await book(dubai('2027-03-11T11:00'));
  });

  describe('to change', () => {
    beforeEach(async () => {
      expect(await say('change')).toBe(`Which booking would you like to change?\n${LIST}`);
    });

    it.each(['book', 'other', 'choose_option', 'reschedule'] as const)(
      '"saturday at 5pm" (read as %s) is remembered, and the pick goes straight to offers',
      async (intent) => {
        parser.on('saturday at 5pm', { intent, date: SATURDAY, time: '17:00', ampm: 'pm' });

        expect(await say('saturday at 5pm')).toBe(
          'Which booking would you like to move to Sat 13 Mar, 17:00? Reply with a number.',
        );
        expect(await say('2')).toBe(
          'Moving your Haircut on Thu 11 Mar, 11:00.\n' +
            'Free times for Haircut on Sat 13 Mar:\n1. 17:00\n2. 16:30\n3. 17:30\nReply with a number.',
        );
        expect(await say('1')).toMatch(/^Changed: Haircut with Ali, Sat 13 Mar, 17:00/);
        expect(await confirmed()).toMatchObject([{ id: wed.id }, { startsAt: dubai(`${SATURDAY}T17:00`) }]);
      },
    );

    it('a day and then a time add up', async () => {
      parser
        .on('saturday', { intent: 'book', date: SATURDAY })
        .on('in the evening', { intent: 'other', window: 'evening' })
        .on('5pm', { intent: 'other', time: '17:00', ampm: 'pm' });

      expect(await say('saturday')).toBe('Which booking would you like to move to Sat 13 Mar? Reply with a number.');
      expect(await say('in the evening')).toBe(
        'Which booking would you like to move to Sat 13 Mar, evening? Reply with a number.',
      );
      expect(await say('5pm')).toBe('Which booking would you like to move to Sat 13 Mar, 17:00? Reply with a number.');
      expect(await say('1')).toMatch(/^Moving your Haircut on Wed 10 Mar, 18:00\.\nFree times for Haircut on Sat 13 Mar:\n1\. 17:00/);
    });

    it('a time or part of day with no day', async () => {
      parser.on('5pm', { intent: 'book', time: '17:00' }).on('the evening', { intent: 'other', window: 'evening' });

      expect(await say('5pm')).toBe('Which booking would you like to move to 17:00? Reply with a number.');
      expect(await say('the evening')).toBe('Which booking would you like to move to the evening? Reply with a number.');
    });

    it('"the second one to saturday at 5pm" needs no further question', async () => {
      parser.on('the second one to saturday at 5pm', {
        intent: 'choose_option', optionNumber: 2, date: SATURDAY, time: '17:00',
      });

      expect(await say('the second one to saturday at 5pm')).toMatch(
        /^Moving your Haircut on Thu 11 Mar, 11:00\.\nFree times for Haircut on Sat 13 Mar:\n1\. 17:00/,
      );
    });

    it('a day that has passed is refused, and the list is still waiting', async () => {
      parser.on('monday', { intent: 'other', date: '2027-03-08' });

      expect(await say('monday')).toBe(T.datePassed());
      expect(await say('1')).toBe(T.askNewTime(wed));
    });

    it('"book saturday at 5pm" is still a new booking', async () => {
      parser.on('book saturday at 5pm', { intent: 'book', date: SATURDAY, time: '17:00' });

      expect(await say('book saturday at 5pm')).toMatch(/^Which service would you like\?/);
    });
  });

  describe('to cancel', () => {
    beforeEach(async () => {
      expect(await say('cancel')).toBe(`Which booking would you like to cancel?\n${LIST}`);
    });

    it.each(['book', 'other', 'choose_option'] as const)(
      '"saturday at 5pm" (read as %s) asks for a number again: nothing is booked or cancelled',
      async (intent) => {
        parser.on('saturday at 5pm', { intent, date: SATURDAY, time: '17:00' });

        expect(await say('saturday at 5pm')).toBe(T.invalidChoice(2));
        expect(await confirmed()).toMatchObject([{ id: wed.id }, { id: thu.id }]);

        expect(await say('2')).toMatch(/^Cancelled: Haircut with Ali, Thu 11 Mar/);
        expect(await confirmed()).toMatchObject([{ id: wed.id }]);
      },
    );
  });
});

describe('a part of day that is full', () => {
  beforeEach(() => {
    parser.on('haircut tomorrow evening', { intent: 'book', service: 'haircut', date: DAY, window: 'evening' });
  });

  it('says only that part is full and offers the nearest times that day', async () => {
    await fill('17:00', '22:00');

    expect(await say('haircut tomorrow evening')).toBe(
      'Nothing is free in the evening.\n' +
        'Free times for Haircut on Wed 10 Mar:\n1. 16:30\n2. 16:00\n3. 15:30\nReply with a number.',
    );
    expect(await say('1')).toMatch(/^Booked: Haircut with Ali, Wed 10 Mar, 16:30/);
  });

  it('a full afternoon offers times on both sides of it', async () => {
    parser.on('haircut tomorrow afternoon', { intent: 'book', service: 'haircut', date: DAY, window: 'afternoon' });
    await fill('12:00', '17:00');

    expect(await say('haircut tomorrow afternoon')).toBe(
      'Nothing is free in the afternoon.\n' +
        'Free times for Haircut on Wed 10 Mar:\n1. 17:00\n2. 11:30\n3. 17:30\nReply with a number.',
    );
  });

  it('says the day is full only when it is', async () => {
    await fill('10:00', '22:00');

    expect(await say('haircut tomorrow evening')).toBe(
      'Sorry, there are no free times for Haircut on Wed 10 Mar. Which other day would suit you?',
    );
  });
});

describe('reading times', () => {
  it.each([
    ['06:00', '1. 10:00\n2. 10:30\n3. 11:00'],
    ['22:00', '1. 21:30\n2. 21:00\n3. 20:30'],
    ['23:00', '1. 21:30\n2. 21:00\n3. 20:30'],
  ])('%s is outside opening hours: says when the shop is open', async (time, offers) => {
    const ampm = time === '06:00' ? 'am' : 'pm';
    parser.on('haircut tomorrow', { intent: 'book', service: 'haircut', date: DAY, time, ampm });

    expect(await say('haircut tomorrow')).toBe(
      `We're open 10:00–22:00.\nFree times for Haircut on Wed 10 Mar:\n${offers}\nReply with a number.`,
    );
  });

  it('an open hour too late for the service just "isn\'t available"', async () => {
    parser.on('both at 21:30', { intent: 'book', service: 'haircut_beard', date: DAY, time: '21:30' });

    expect(await say('both at 21:30')).toMatch(/^21:30 isn't available\./);
  });

  it('"9am" is not turned into 21:00', async () => {
    parser.on('haircut tomorrow 9am', { intent: 'book', service: 'haircut', date: DAY, time: '09:00', ampm: 'am' });

    expect(await say('haircut tomorrow 9am')).toBe(
      "We're open 10:00–22:00.\nFree times for Haircut on Wed 10 Mar:\n1. 10:00\n2. 10:30\n3. 11:00\nReply with a number.",
    );
  });

  it('a new part of day replaces the time given before', async () => {
    parser
      .on('haircut at 6pm', { intent: 'book', service: 'haircut', time: '18:00', ampm: 'pm' })
      .on('Saturday morning', { intent: 'other', date: SATURDAY, window: 'morning' });
    expect(await say('haircut at 6pm')).toBe(T.askDate());

    expect(await say('Saturday morning')).toBe(
      'Free times for Haircut on Sat 13 Mar:\n1. 10:00\n2. 10:30\n3. 11:00\nReply with a number.',
    );
  });
});

describe('"my bookings" while offers are waiting', () => {
  it('is not a numbered list, so "1" can only mean the first offer', async () => {
    await book(dubai('2027-03-11T11:00'));
    await say(BOOK_6PM);

    expect(await say('my bookings')).toBe(
      'Your upcoming bookings:\n- Haircut with Ali, Thu 11 Mar, 11:00–11:30',
    );
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });
  });
});
