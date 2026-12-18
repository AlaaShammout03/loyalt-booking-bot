import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { cancelBooking, createBooking } from '../../src/booking';
import { TelegramAdapter } from '../../src/channels/telegram';
import { T } from '../../src/conversation/templates';
import { prisma } from '../../src/db';
import { sendDayBeforeReminders } from '../../src/reminders/day-before';
import { NOW, dubai, resetDb, seedFixtures, type Fixtures } from '../helpers/db';

// NOW is 2027-03-09 12:00 Dubai, so "tomorrow" is 2027-03-10.

let f: Fixtures;
let adapter: TelegramAdapter;
let send: MockInstance<TelegramAdapter['send']>;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
  adapter = new TelegramAdapter({ botToken: 'test-token', webhookSecret: 'test-secret' });
  send = vi.spyOn(adapter, 'send').mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

/** A haircut with Ali at a shop-local time, booked as if at `bookedAt`. */
async function book(localIso: string, bookedAt = NOW) {
  const res = await createBooking(
    { customerId: f.customer.id, serviceId: f.haircut.id, startsAt: dubai(localIso), barberId: f.ali.id },
    { now: bookedAt },
  );
  if (!res.ok) throw new Error(`setup booking failed: ${res.reason}`);
  return res.booking;
}

const run = (now = NOW) => sendDayBeforeReminders({ adapter, now });
const reminderSentAt = async (id: number) =>
  (await prisma.booking.findUniqueOrThrow({ where: { id } })).reminderSentAt;
const countOut = () => prisma.message.count({ where: { direction: 'OUT' } });

describe('sendDayBeforeReminders', () => {
  it("sends once for tomorrow's booking", async () => {
    const booking = await book('2027-03-10T18:00');

    expect(await run()).toEqual({ sent: 1, failed: 0, quietHours: false });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(f.customer.externalId, T.dayBeforeReminder(booking));
    expect(await reminderSentAt(booking.id)).toEqual(NOW);
    expect(await countOut()).toBe(1);
  });

  describe("doesn't send for today or the day after", () => {
    it('during sending hours', async () => {
      const today = await book('2027-03-09T18:00');
      const dayAfter = await book('2027-03-11T10:00');

      expect(await run()).toEqual({ sent: 0, failed: 0, quietHours: false });

      expect(send).not.toHaveBeenCalled();
      expect(await reminderSentAt(today.id)).toBeNull();
      expect(await reminderSentAt(dayAfter.id)).toBeNull();
    });

    it('at 02:00 Dubai, which is quiet hours, nothing is sent at all', async () => {
      const early = dubai('2027-03-10T02:00');
      const today = await book('2027-03-10T18:00');
      const tomorrow = await book('2027-03-11T10:00');

      expect(await run(early)).toEqual({ sent: 0, failed: 0, quietHours: true });

      expect(send).not.toHaveBeenCalled();
      expect(await reminderSentAt(today.id)).toBeNull();
      expect(await reminderSentAt(tomorrow.id)).toBeNull();
    });
  });

  it('a run at 09:45 Dubai sends nothing; a run at 10:00 sends', async () => {
    const booking = await book('2027-03-11T10:00', dubai('2027-03-10T09:00'));

    expect(await run(dubai('2027-03-10T09:45'))).toEqual({ sent: 0, failed: 0, quietHours: true });
    expect(send).not.toHaveBeenCalled();

    expect(await run(dubai('2027-03-10T10:00'))).toEqual({ sent: 1, failed: 0, quietHours: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await reminderSentAt(booking.id)).not.toBeNull();
  });

  it("doesn't send for cancelled bookings", async () => {
    const booking = await book('2027-03-10T18:00');
    await cancelBooking(booking.id);

    expect(await run()).toEqual({ sent: 0, failed: 0, quietHours: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('running twice sends once', async () => {
    await book('2027-03-10T18:00');

    expect((await run()).sent).toBe(1);
    expect((await run()).sent).toBe(0);

    expect(send).toHaveBeenCalledTimes(1);
    expect(await countOut()).toBe(1);
  });

  it('two runs at the same time send once', async () => {
    await book('2027-03-10T18:00');
    await book('2027-03-10T19:00');

    // Hold each run's search until both have finished it, so both runs see
    // both bookings and race to claim them.
    const findMany = prisma.booking.findMany.bind(prisma.booking);
    let arrived = 0;
    let releaseBoth!: () => void;
    const bothSearched = new Promise<void>((resolve) => (releaseBoth = resolve));
    vi.spyOn(prisma.booking, 'findMany').mockImplementation(((args: Parameters<typeof findMany>[0]) =>
      findMany(args).then(async (rows) => {
        if (++arrived === 2) releaseBoth();
        await bothSearched;
        return rows;
      })) as unknown as typeof prisma.booking.findMany);

    const results = await Promise.all([run(), run()]);

    expect(arrived).toBe(2);
    expect(results[0].sent + results[1].sent).toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await countOut()).toBe(2);
  });

  it('a failed send releases the claim, and the next run retries it', async () => {
    const booking = await book('2027-03-10T18:00');
    send.mockRejectedValueOnce(new Error('Telegram down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await run()).toEqual({ sent: 0, failed: 1, quietHours: false });
    expect(await reminderSentAt(booking.id)).toBeNull();
    expect(await countOut()).toBe(0);

    expect(await run()).toEqual({ sent: 1, failed: 0, quietHours: false });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await countOut()).toBe(1);
  });
});
