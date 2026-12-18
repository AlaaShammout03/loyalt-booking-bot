import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createBooking } from '../../src/booking';
import { matchShortcut } from '../../src/conversation/shortcuts';
import { T } from '../../src/conversation/templates';
import { prisma } from '../../src/db';
import { ParseError } from '../../src/understanding/parser';
import { DAY, NOW, at, dubai, resetDb, seedFixtures, type Fixtures } from '../helpers/db';
import { FakeParser, chat, minutesAfter, stateOf } from '../helpers/fake-parser';

const BOOK_6PM = 'haircut tomorrow at 6pm';
const WED_6PM = 'Haircut with Ali, Wed 10 Mar, 18:00–18:30';
const THU_11AM = 'Haircut with Ali, Thu 11 Mar, 11:00–11:30';
const WELCOME = T.welcome('Sara');
const PICK_1_TO_3 = "Please reply with a number from 1 to 3, or say 'cancel' to start over.";

describe('greetings are recognised without the LLM', () => {
  it.each([
    'hi', 'Hi!', 'hii', 'hey', 'Heyyy', 'hey there', 'hello', 'Hello!!', 'helloo', 'hi there',
    'salam', 'Salaam', 'assalamu alaikum', 'as-salamu alaykum', 'salam alaikum', 'marhaba',
    'مرحبا', 'مرحباً', 'مرحبا!', 'السلام عليكم', 'اهلا',
  ])('"%s" is a greeting', (text) => {
    expect(matchShortcut(text, false)).toEqual({ kind: 'greeting' });
  });

  it.each(['hi, haircut tomorrow at 6', 'hello can I book', 'evening', 'high'])('"%s" is not', (text) => {
    expect(matchShortcut(text, false)).not.toEqual({ kind: 'greeting' });
  });
});

describe('with the conversation', () => {
  let f: Fixtures;
  let parser: FakeParser;
  let say: ReturnType<typeof chat>;

  beforeEach(async () => {
    await resetDb();
    f = await seedFixtures();
    parser = new FakeParser()
      .on(BOOK_6PM, { intent: 'book', service: 'haircut', date: DAY, time: '18:00' })
      .on('tomorrow at 6', { intent: 'book', date: DAY, time: '06:00' })
      .on('a haircut please', { intent: 'book', service: 'haircut' })
      .on('thanks', { intent: 'other' });
    say = chat(f.customer, parser);
  });
  afterAll(() => prisma.$disconnect());

  async function book(startsAt: Date) {
    const r = await createBooking({ customerId: f.customer.id, serviceId: f.haircut.id, startsAt }, { now: NOW });
    if (!r.ok) throw new Error(`setup booking failed: ${r.reason}`);
    return r.booking;
  }

  const statusOf = async (id: number) => (await prisma.booking.findUniqueOrThrow({ where: { id } })).status;

  describe('a greeting', () => {
    it('with nothing pending: the welcome, like /start', async () => {
      expect(await say('hello')).toBe(WELCOME);
      expect(await say('مرحبا')).toBe(WELCOME);
      expect(parser.calls).toEqual([]);
    });

    it('while offers are waiting: the welcome plus the offers again, and they still work', async () => {
      await say(BOOK_6PM);

      expect(await say('hi')).toBe(
        `${WELCOME}\n\nYou still have a choice waiting. Free times for Haircut on Wed 10 Mar:\n` +
          `1. 18:00\n2. 17:30\n3. 18:30\n${PICK_1_TO_3}`,
      );
      expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });
      expect(await say('1')).toMatch(/^Booked: Haircut with Ali, Wed 10 Mar, 18:00/);
      expect(parser.calls).toEqual([BOOK_6PM]);
    });

    it('while the service question is waiting: reminds of it', async () => {
      await say('tomorrow at 6');

      expect(await say('salam')).toBe(
        `${WELCOME}\n\nYou still have a choice waiting. Which service would you like?\n` +
          `1. Haircut (30 min)\n2. Haircut + beard (60 min)\n` +
          "Please reply with a number from 1 to 2, or say 'cancel' to start over.",
      );
      expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SERVICE' });
    });

    it('while a booking list is waiting: reminds of it', async () => {
      await book(at('18:00'));
      await book(dubai('2027-03-11T11:00'));
      await say('change');

      expect(await say('hey')).toBe(
        `${WELCOME}\n\nYou still have a choice waiting. Which booking would you like to change?\n` +
          `1. ${WED_6PM}\n2. ${THU_11AM}\n` +
          "Please reply with a number from 1 to 2, or say 'cancel' to start over.",
      );
    });

    it('while a cancel confirmation is waiting: reminds of it, and "yes" still cancels', async () => {
      const booking = await book(at('18:00'));
      await say('cancel');

      expect(await say('Hello!')).toBe(
        `${WELCOME}\n\nYou still have a question waiting: cancel ${WED_6PM}? Reply yes or no.`,
      );
      expect(await say('yes')).toBe(`Cancelled: ${WED_6PM}.`);
      expect(await statusOf(booking.id)).toBe('CANCELLED');
    });

    it('while the day question is waiting (not a choice): starts over, like /start', async () => {
      await say('a haircut please');

      expect(await say('hi')).toBe(WELCOME);
      expect(await stateOf(f.customer.id)).toBeNull();
    });

    it('after the offers expired: starts over', async () => {
      await say(BOOK_6PM);

      expect(await say('hi', minutesAfter(NOW, 31))).toBe(WELCOME);
      expect(await stateOf(f.customer.id)).toBeNull();
    });

    it('/start still clears waiting offers', async () => {
      await say(BOOK_6PM);

      expect(await say('/start')).toBe(WELCOME);
      expect(await stateOf(f.customer.id)).toBeNull();
    });
  });

  describe('a message that is not a valid choice', () => {
    it('while offers are waiting: says how to answer and keeps the offers', async () => {
      await say(BOOK_6PM);

      expect(await say('thanks')).toBe(PICK_1_TO_3);
      expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });
      expect(await say('2')).toMatch(/^Booked: Haircut with Ali, Wed 10 Mar, 17:30/);
    });

    it('that the LLM cannot read, while offers are waiting: the same', async () => {
      parser.fail('?!?! blah', new ParseError('not JSON'));
      await say(BOOK_6PM);

      expect(await say('?!?! blah')).toBe(PICK_1_TO_3);
      expect(await stateOf(f.customer.id)).toMatchObject({ step: 'AWAITING_SLOT_CHOICE' });
    });

    it('while the service question is waiting', async () => {
      await say('tomorrow at 6');

      expect(await say('thanks')).toBe("Please reply with a number from 1 to 2, or say 'cancel' to start over.");
      expect(await say('3')).toBe("Please reply with a number from 1 to 2, or say 'cancel' to start over.");
    });

    it('while a booking list is waiting', async () => {
      await book(at('18:00'));
      await book(dubai('2027-03-11T11:00'));
      await say('cancel');

      expect(await say('thanks')).toBe("Please reply with a number from 1 to 2, or say 'cancel' to start over.");
    });

    it('with a single option, asks for 1', () => {
      expect(T.invalidChoice(1)).toBe("Please reply with 1, or say 'cancel' to start over.");
    });
  });

  describe('"cancel" while a choice is waiting starts over', () => {
    it.each(['cancel', 'Cancel', '/cancel'])(
      '"%s" with offers waiting clears them and cancels no booking',
      async (text) => {
        const existing = await book(dubai('2027-03-11T11:00'));
        await say(BOOK_6PM);

        expect(await say(text)).toBe(T.startedOver());
        expect(await stateOf(f.customer.id)).toBeNull();
        expect(await statusOf(existing.id)).toBe('CONFIRMED');
        expect(await say('1')).toBe(T.nothingToChoose());
        expect(parser.calls).toEqual([BOOK_6PM]);
      },
    );

    it('with the service question waiting', async () => {
      await say('tomorrow at 6');

      expect(await say('cancel')).toBe(T.startedOver());
      expect(await stateOf(f.customer.id)).toBeNull();
    });

    it('with a list of bookings to change waiting: clears it, cancels nothing', async () => {
      const wed = await book(at('18:00'));
      const thu = await book(dubai('2027-03-11T11:00'));
      await say('change');

      expect(await say('cancel')).toBe(T.startedOver());
      expect(await statusOf(wed.id)).toBe('CONFIRMED');
      expect(await statusOf(thu.id)).toBe('CONFIRMED');
    });

    it('"cancel my booking" is still a booking cancel, even with offers waiting', async () => {
      await book(at('18:00'));
      parser.on('haircut tomorrow at 1pm', { intent: 'book', service: 'haircut', date: DAY, time: '13:00' });
      await say('haircut tomorrow at 1pm');

      expect(await say('cancel my booking')).toBe(`Cancel ${WED_6PM}? Reply yes or no.`);
    });

    it('with nothing waiting, "cancel" is a booking cancel as before', async () => {
      await book(at('18:00'));

      expect(await say('cancel')).toBe(`Cancel ${WED_6PM}? Reply yes or no.`);
    });

    it('after the offers expired, "cancel" is a booking cancel', async () => {
      await book(at('18:00'));
      parser.on('haircut tomorrow at 1pm', { intent: 'book', service: 'haircut', date: DAY, time: '13:00' });
      await say('haircut tomorrow at 1pm');

      expect(await say('cancel', minutesAfter(NOW, 31))).toBe(`Cancel ${WED_6PM}? Reply yes or no.`);
    });
  });
});
