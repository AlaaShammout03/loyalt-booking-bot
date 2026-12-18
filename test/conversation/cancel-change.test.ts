import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking } from '../../src/booking';
import { T } from '../../src/conversation/templates';
import { prisma } from '../../src/db';
import { DAY, NOW, at, dubai, resetDb, seedFixtures, type Fixtures } from '../helpers/db';
import { FakeParser, chat, minutesAfter, stateOf } from '../helpers/fake-parser';

const WED_6PM = 'Haircut with Ali, Wed 10 Mar, 18:00–18:30';
const THU_11AM = 'Haircut with Ali, Thu 11 Mar, 11:00–11:30';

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

async function book(startsAt: Date) {
  const r = await createBooking({ customerId: f.customer.id, serviceId: f.haircut.id, startsAt }, { now: NOW });
  if (!r.ok) throw new Error(`setup booking failed: ${r.reason}`);
  return r.booking;
}

const statusOf = async (id: number) => (await prisma.booking.findUniqueOrThrow({ where: { id } })).status;

describe('cancel, one upcoming booking', () => {
  let booking: Awaited<ReturnType<typeof book>>;
  beforeEach(async () => {
    booking = await book(at('18:00'));
  });

  it('asks to confirm first, and "yes" cancels it', async () => {
    expect(await say('cancel')).toBe(`Cancel ${WED_6PM}? Reply yes or no.`);
    expect(await statusOf(booking.id)).toBe('CONFIRMED');

    expect(await say('yes')).toBe(`Cancelled: ${WED_6PM}.`);
    expect(await statusOf(booking.id)).toBe('CANCELLED');
    expect(await stateOf(f.customer.id)).toBeNull();
    expect(parser.calls).toEqual([]);
  });

  it('"no" keeps it', async () => {
    await say('cancel');

    expect(await say('no')).toBe(`OK, your booking stays: ${WED_6PM}.`);
    expect(await statusOf(booking.id)).toBe('CONFIRMED');
    expect(await stateOf(f.customer.id)).toBeNull();
  });

  it('a "yes" more than 30 minutes later cancels nothing', async () => {
    await say('cancel');

    expect(await say('yes', minutesAfter(NOW, 31))).toBe(T.confirmExpired());
    expect(await statusOf(booking.id)).toBe('CONFIRMED');
  });

  it('a reply that is neither yes nor no asks again', async () => {
    parser.on('hmm', { intent: 'other' });
    await say('cancel');

    expect(await say('hmm')).toBe(`Please reply yes to cancel ${WED_6PM}, or no to keep it.`);
    expect(await statusOf(booking.id)).toBe('CONFIRMED');
  });

  it.each([
    ['saturday at 5pm', { intent: 'book', date: '2027-03-13', time: '17:00' }],
    ['saturday at 5pm', { intent: 'other', date: '2027-03-13', time: '17:00' }],
    ['saturday', { intent: 'book', date: '2027-03-13' }],
    ['5pm', { intent: 'book', time: '17:00' }],
    ['in the evening', { intent: 'book', window: 'evening' }],
    ['haircut saturday at 5pm', { intent: 'book', service: 'haircut', date: '2027-03-13', time: '17:00' }],
  ] as const)('"%s" (read as %o) repeats the question, and "yes" still cancels', async (text, intent) => {
    parser.on(text, intent);
    await say('cancel');

    expect(await say(text)).toBe(`Please reply yes to cancel ${WED_6PM}, or no to keep it.`);
    expect(await statusOf(booking.id)).toBe('CONFIRMED');
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_CANCEL_CONFIRM' });

    expect(await say('yes')).toBe(`Cancelled: ${WED_6PM}.`);
    expect(await prisma.booking.count()).toBe(1);
  });

  it('"book saturday at 5pm" starts a new booking and cancels nothing', async () => {
    parser.on('book saturday at 5pm', { intent: 'book', date: '2027-03-13', time: '17:00' });
    await say('cancel');

    expect(await say('book saturday at 5pm')).toMatch(/^Which service would you like\?/);
    expect(await statusOf(booking.id)).toBe('CONFIRMED');
    expect(await say('1')).toMatch(/^Free times for Haircut on Sat 13 Mar:\n1\. 17:00\n/);
  });
});

describe('cancel, two upcoming bookings', () => {
  it('lists them and cancels only the one chosen', async () => {
    const wed = await book(at('18:00'));
    const thu = await book(dubai('2027-03-11T11:00'));

    expect(await say('cancel')).toBe(
      `Which booking would you like to cancel?\n1. ${WED_6PM}\n2. ${THU_11AM}\nReply with a number.`,
    );

    expect(await say('2')).toBe(`Cancelled: ${THU_11AM}.`);
    expect(await statusOf(thu.id)).toBe('CANCELLED');
    expect(await statusOf(wed.id)).toBe('CONFIRMED');
  });

  it('an invalid number asks again and cancels nothing', async () => {
    const wed = await book(at('18:00'));
    const thu = await book(dubai('2027-03-11T11:00'));
    await say('cancel');

    expect(await say('3')).toBe("Please reply with a number from 1 to 2, or say 'cancel' to start over.");
    expect(await statusOf(wed.id)).toBe('CONFIRMED');
    expect(await statusOf(thu.id)).toBe('CONFIRMED');
  });
});

describe('cancel with no upcoming bookings', () => {
  it('says there are none', async () => {
    expect(await say('cancel')).toBe(T.noBookings());
  });
});

describe('change, one upcoming booking', () => {
  it('offers times on the same day around the new time, then moves it', async () => {
    const old = await book(at('18:00'));
    parser.on('change to 7pm', { intent: 'reschedule', time: '19:00' });

    expect(await say('change to 7pm')).toBe(
      'Moving your Haircut on Wed 10 Mar, 18:00.\n' +
        'Free times for Haircut on Wed 10 Mar:\n1. 19:00\n2. 18:30\n3. 19:30\nReply with a number.',
    );

    expect(await say('1')).toBe(
      'Changed: Haircut with Ali, Wed 10 Mar, 19:00–19:30 (was Wed 10 Mar, 18:00). Reply "change" or "cancel" anytime.',
    );
    expect(await statusOf(old.id)).toBe('CANCELLED');
    const confirmed = await prisma.booking.findMany({ where: { customerId: f.customer.id, status: 'CONFIRMED' } });
    expect(confirmed).toMatchObject([{ startsAt: at('19:00'), serviceId: f.haircut.id, barberId: f.ali.id }]);
  });

  it('"change" alone asks when to move it to', async () => {
    await book(at('18:00'));

    expect(await say('change')).toBe(`When would you like to move ${WED_6PM} to? For example "Saturday at 6pm".`);
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_DATE', data: { purpose: 'reschedule' } });
  });

  it('if the new time is taken before the choice, the booking stays and fresh times are offered', async () => {
    const old = await book(at('18:00'));
    parser.on('change to 7pm', { intent: 'reschedule', time: '19:00' });
    await say('change to 7pm');
    for (const barberId of [f.ali.id, f.omar.id]) {
      await createBooking(
        { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('19:00'), barberId },
        { now: NOW },
      );
    }

    expect(await say('1')).toMatch(/^Sorry, 19:00 was just taken\.\nMoving your Haircut/);
    expect(await statusOf(old.id)).toBe('CONFIRMED');
  });
});

describe('change, two upcoming bookings', () => {
  it('lists them, asks when, offers times, and moves only the chosen one', async () => {
    const wed = await book(at('18:00'));
    const thu = await book(dubai('2027-03-11T11:00'));
    parser.on('thursday at 2pm', { intent: 'other', date: '2027-03-11', time: '14:00' });

    expect(await say('change')).toBe(
      `Which booking would you like to change?\n1. ${WED_6PM}\n2. ${THU_11AM}\nReply with a number.`,
    );

    expect(await say('1')).toBe(`When would you like to move ${WED_6PM} to? For example "Saturday at 6pm".`);

    expect(await say('thursday at 2pm')).toBe(
      'Moving your Haircut on Wed 10 Mar, 18:00.\n' +
        'Free times for Haircut on Thu 11 Mar:\n1. 14:00\n2. 13:30\n3. 14:30\nReply with a number.',
    );

    expect(await say('1')).toBe(
      'Changed: Haircut with Ali, Thu 11 Mar, 14:00–14:30 (was Wed 10 Mar, 18:00). Reply "change" or "cancel" anytime.',
    );
    expect(await statusOf(wed.id)).toBe('CANCELLED');
    expect(await statusOf(thu.id)).toBe('CONFIRMED');
    expect(
      await prisma.booking.count({ where: { customerId: f.customer.id, status: 'CONFIRMED', startsAt: dubai('2027-03-11T14:00') } }),
    ).toBe(1);
  });

  it('a date given with "change" is used once the booking is chosen', async () => {
    await book(at('18:00'));
    await book(dubai('2027-03-11T11:00'));
    parser.on('move my booking to friday evening', { intent: 'reschedule', date: '2027-03-12', window: 'evening' });

    await say('move my booking to friday evening');
    expect(await say('2')).toBe(
      'Moving your Haircut on Thu 11 Mar, 11:00.\n' +
        'Free times for Haircut on Fri 12 Mar:\n1. 17:00\n2. 17:30\n3. 18:00\nReply with a number.',
    );
  });
});

describe('my bookings', () => {
  it('lists upcoming bookings and leaves pending offers alone', async () => {
    await book(at('18:00'));
    await book(dubai('2027-03-11T11:00'));
    parser.on('haircut tomorrow at 1pm', { intent: 'book', service: 'haircut', date: DAY, time: '13:00' });
    await say('haircut tomorrow at 1pm');

    expect(await say('my bookings')).toBe(`Your upcoming bookings:\n- ${WED_6PM}\n- ${THU_11AM}`);
    expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });
  });
});
