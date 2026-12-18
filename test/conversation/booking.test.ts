import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking } from '../../src/booking';
import { T } from '../../src/conversation/templates';
import { prisma } from '../../src/db';
import { DAY, NOW, at, resetDb, seedFixtures, type Fixtures } from '../helpers/db';
import { FakeParser, chat, minutesAfter, stateOf } from '../helpers/fake-parser';

// NOW is Tue 9 Mar 2027 12:00 in Dubai, so "tomorrow" is DAY, Wed 10 Mar.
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
});
afterAll(() => prisma.$disconnect());

const customerBookings = () =>
  prisma.booking.findMany({ where: { customerId: f.customer.id }, orderBy: { id: 'asc' } });

describe('booking by chat', () => {
  it('happy path: offers the requested time plus the 2 nearest, then books the choice', async () => {
    expect(await say(BOOK_6PM)).toBe(OFFERS_6PM);
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });

    expect(await say('1')).toBe(BOOKED_6PM);

    const bookings = await customerBookings();
    expect(bookings).toHaveLength(1);
    expect(bookings[0]).toMatchObject({
      barberId: f.ali.id,
      serviceId: f.haircut.id,
      startsAt: at('18:00'),
      status: 'CONFIRMED',
      source: 'CHAT',
    });
    expect(await stateOf(f.customer.id)).toBeNull();
    // The number was understood without the LLM.
    expect(parser.calls).toEqual([BOOK_6PM]);
  });

  it('a reply with an offered time ("6pm") picks it', async () => {
    parser.on('6pm', { intent: 'choose_option', time: '18:00' });
    await say(BOOK_6PM);

    expect(await say('6pm')).toBe(BOOKED_6PM);
  });

  it('a reply with a time that was not offered gets fresh offers around it, same day', async () => {
    parser.on('7pm', { intent: 'other', time: '19:00' });
    await say(BOOK_6PM);

    expect(await say('7pm')).toBe(
      'Free times for Haircut on Wed 10 Mar:\n1. 19:00\n2. 18:30\n3. 19:30\nReply with a number.',
    );
  });

  it('says when the requested time is not free and offers the nearest ones', async () => {
    await createBooking({ customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('18:00'), barberId: f.ali.id }, { now: NOW });
    await createBooking({ customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('18:00'), barberId: f.omar.id }, { now: NOW });

    expect(await say(BOOK_6PM)).toBe(
      "18:00 isn't available.\nFree times for Haircut on Wed 10 Mar:\n1. 17:30\n2. 18:30\n3. 17:00\nReply with a number.",
    );
  });

  it('/start sends the welcome without calling the LLM', async () => {
    expect(await say('/start')).toBe(T.welcome('Sara'));
    expect(parser.calls).toEqual([]);
  });
});

describe('missing details are asked for', () => {
  const ASK_SERVICE = 'Which service would you like?\n1. Haircut (30 min)\n2. Haircut + beard (60 min)\nReply with a number.';

  beforeEach(() => {
    // The LLM writes "at 6" as 06:00; our code makes it 18:00.
    parser.on('tomorrow at 6', { intent: 'book', date: DAY, time: '06:00' });
  });

  it('no service: asks which one, then uses the answer with the day and time already given', async () => {
    parser.on('haircut', { intent: 'other', service: 'haircut' });

    expect(await say('tomorrow at 6')).toBe(ASK_SERVICE);
    expect(await stateOf(f.customer.id)).toMatchObject({
      step: 'AWAITING_SERVICE',
      data: { date: DAY, time: '18:00' },
    });

    expect(await say('haircut')).toBe(OFFERS_6PM);
    expect(await say('1')).toBe(BOOKED_6PM);
  });

  it('no service: a number answers the service question', async () => {
    await say('tomorrow at 6');

    expect(await say('2')).toBe(
      'Free times for Haircut + beard on Wed 10 Mar:\n1. 18:00\n2. 17:30\n3. 18:30\nReply with a number.',
    );
    expect(await say('1')).toBe(
      'Booked: Haircut + beard with Ali, Wed 10 Mar, 18:00–19:00. Reply "change" or "cancel" anytime.',
    );
  });

  it('no date: asks which day, then offers times in the part of day given', async () => {
    parser
      .on('a haircut please', { intent: 'book', service: 'haircut' })
      .on('tomorrow evening', { intent: 'other', date: DAY, window: 'evening' });

    expect(await say('a haircut please')).toBe(T.askDate());
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_DATE' });

    expect(await say('tomorrow evening')).toBe(
      'Free times for Haircut on Wed 10 Mar:\n1. 17:00\n2. 17:30\n3. 18:00\nReply with a number.',
    );
  });
});

describe('the slot is taken between the offer and the choice', () => {
  it('says so, offers fresh times, and books one of those', async () => {
    await say(BOOK_6PM);

    // Someone else takes 18:00 with both barbers.
    for (const barberId of [f.ali.id, f.omar.id]) {
      const r = await createBooking(
        { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('18:00'), barberId },
        { now: NOW },
      );
      expect(r.ok).toBe(true);
    }

    expect(await say('1')).toBe(
      'Sorry, 18:00 was just taken.\nFree times for Haircut on Wed 10 Mar:\n1. 17:30\n2. 18:30\n3. 17:00\nReply with a number.',
    );
    expect(await customerBookings()).toHaveLength(0);

    expect(await say('1')).toBe(
      'Booked: Haircut with Ali, Wed 10 Mar, 17:30–18:00. Reply "change" or "cancel" anytime.',
    );
  });

  it('books the other barber if only the offered barber was taken', async () => {
    await say(BOOK_6PM);
    await createBooking(
      { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('18:00'), barberId: f.ali.id },
      { now: NOW },
    );

    expect(await say('1')).toBe(
      'Booked: Haircut with Omar, Wed 10 Mar, 18:00–18:30. Reply "change" or "cancel" anytime.',
    );
  });
});

describe('offers expire after 30 minutes', () => {
  it('a choice after 31 minutes books nothing and gets fresh offers', async () => {
    await say(BOOK_6PM);
    const later = minutesAfter(NOW, 31);

    expect(await say('1', later)).toBe(`${T.offersExpired()}\n${OFFERS_6PM}`);
    expect(await customerBookings()).toHaveLength(0);

    // The fresh offers are good for another 30 minutes.
    expect(await say('1', minutesAfter(later, 1))).toBe(BOOKED_6PM);
  });

  it('a choice after 29 minutes still books', async () => {
    await say(BOOK_6PM);

    expect(await say('1', minutesAfter(NOW, 29))).toBe(BOOKED_6PM);
  });
});

describe('an invalid choice number', () => {
  it.each(['5', '0', '4'])('"%s" with 3 offers asks again and keeps the offers', async (choice) => {
    await say(BOOK_6PM);
    const before = await stateOf(f.customer.id);

    expect(await say(choice)).toBe("Please reply with a number from 1 to 3, or say 'cancel' to start over.");
    expect(await customerBookings()).toHaveLength(0);
    expect((await stateOf(f.customer.id))?.data).toEqual(before?.data);

    expect(await say('2')).toBe(
      'Booked: Haircut with Ali, Wed 10 Mar, 17:30–18:00. Reply "change" or "cancel" anytime.',
    );
  });

  it('a number with nothing pending says there is nothing to choose', async () => {
    expect(await say('1')).toBe(T.nothingToChoose());
  });
});
