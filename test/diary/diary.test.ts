import { parse, type HTMLElement } from 'node-html-parser';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createApp } from '../../src/app';
import { BackgroundTasks } from '../../src/background';
import { createBooking } from '../../src/booking';
import { TelegramAdapter } from '../../src/channels/telegram';
import { prisma } from '../../src/db';
import { html } from '../../src/diary/view';
import { DAY, NOW, at, dubai, resetDb, seedFixtures, type Fixtures } from '../helpers/db';
import { FakeParser, chat } from '../helpers/fake-parser';

// NOW is Tue 9 Mar 2027 12:00 in Dubai; DAY is Wed 10 Mar.

const USER = 'staff';
const PASSWORD = 'test-password';

let f: Fixtures;
let send: MockInstance<TelegramAdapter['send']>;
let clock: Date;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  await resetDb();
  f = await seedFixtures();
  const telegram = new TelegramAdapter({ botToken: 'test-token', webhookSecret: 'test-secret' });
  send = vi.spyOn(telegram, 'send').mockResolvedValue();
  clock = NOW;
  app = createApp({
    telegram,
    tasks: new BackgroundTasks(),
    parser: new FakeParser(),
    diary: { user: USER, password: PASSWORD },
    now: () => clock,
  });
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => prisma.$disconnect());

const get = (path: string) => request(app).get(path).auth(USER, PASSWORD);
const post = (path: string, form: Record<string, string | number> = {}) =>
  request(app).post(path).auth(USER, PASSWORD).type('form').send(form);

/** The diary for a day, parsed. */
async function diary(date = DAY): Promise<HTMLElement> {
  const res = await get(`/diary?date=${date}`);
  expect(res.status).toBe(200);
  return parse(res.text);
}

/** Follows a POST's redirect and returns the page it lands on. */
async function follow(res: request.Response): Promise<HTMLElement> {
  expect(res.status).toBe(303);
  const page = await get(res.headers.location);
  expect(page.status).toBe(200);
  return parse(page.text);
}

const cell = (page: HTMLElement, time: string, barberId: number) =>
  page.querySelector(`tr[data-time="${time}"] td[data-barber-id="${barberId}"]`);

const bannerText = (page: HTMLElement) => page.querySelector('.banner')?.text.trim();

/** A chat booking for Sara (a Telegram customer). */
async function chatBooking(time: string, barberId: number, serviceId = f.haircut.id) {
  const res = await createBooking(
    { customerId: f.customer.id, serviceId, startsAt: at(time), barberId },
    { now: NOW },
  );
  if (!res.ok) throw new Error(`setup booking failed: ${res.reason}`);
  return res.booking;
}

const addForm = (overrides: Record<string, string | number> = {}) => ({
  date: DAY,
  barberId: f.ali.id,
  serviceId: f.haircut.id,
  time: '18:00',
  name: 'Khalid',
  ...overrides,
});

describe('sign-in', () => {
  it('returns 401 with a basic-auth challenge without credentials', async () => {
    const res = await request(app).get('/diary');

    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Basic realm="Diary"/);
  });

  it('returns 401 for a wrong password', async () => {
    const res = await request(app).get('/diary').auth(USER, 'wrong-password');
    expect(res.status).toBe(401);
  });

  it('refuses both forms without credentials, and changes nothing', async () => {
    const booking = await chatBooking('18:00', f.ali.id);

    const add = await request(app).post('/diary/bookings').type('form').send(addForm({ time: '19:00' }));
    const cancel = await request(app).post(`/diary/bookings/${booking.id}/cancel`);

    expect([add.status, cancel.status]).toEqual([401, 401]);
    expect(await prisma.booking.count()).toBe(1);
    expect(await prisma.customer.count()).toBe(2);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CONFIRMED');
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a form posted from another site', async () => {
    const res = await post('/diary/bookings', addForm()).set('Origin', 'https://evil.example');

    expect(res.status).toBe(403);
    expect(await prisma.booking.count()).toBe(0);
  });
});

describe('the diary page', () => {
  it('shows a booking in its barber column, spanning its rows', async () => {
    await chatBooking('18:00', f.omar.id, f.haircutBeard.id);

    const page = await diary();

    expect(page.querySelectorAll('thead th[data-barber-id]').map((th) => th.text)).toEqual(['Ali', 'Omar']);
    const booking = cell(page, '18:00', f.omar.id)!;
    expect(booking.getAttribute('data-booking-id')).toBeDefined();
    expect(booking.getAttribute('rowspan')).toBe('2');
    expect(booking.text).toContain('Sara');
    expect(booking.text).toContain('Haircut + beard');
    expect(booking.text).toContain('18:00–19:00');

    // The 18:30 row has no Omar cell (the booking above covers it); Ali is free throughout.
    expect(cell(page, '18:30', f.omar.id)).toBeNull();
    expect(cell(page, '19:00', f.omar.id)!.classList.contains('empty')).toBe(true);
    expect(cell(page, '18:00', f.ali.id)!.classList.contains('empty')).toBe(true);
    expect(page.querySelectorAll('td[data-booking-id]')).toHaveLength(1);
  });

  it('has a row every 30 minutes from 10:00 to 21:30', async () => {
    const times = (await diary()).querySelectorAll('tbody tr').map((tr) => tr.getAttribute('data-time'));

    expect(times).toHaveLength(24);
    expect(times[0]).toBe('10:00');
    expect(times[1]).toBe('10:30');
    expect(times.at(-1)).toBe('21:30');
  });

  it("doesn't show cancelled bookings", async () => {
    const booking = await chatBooking('10:00', f.ali.id);
    await prisma.booking.update({ where: { id: booking.id }, data: { status: 'CANCELLED' } });

    expect((await diary()).querySelectorAll('td[data-booking-id]')).toHaveLength(0);
  });

  it('shows today (Dubai) without a date, with links to the days either side', async () => {
    const page = parse((await get('/diary')).text);

    expect(page.querySelector('h1')!.text).toContain('Tuesday 9 March 2027');
    const links = page.querySelectorAll('nav a').map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/diary?date=2027-03-08', '/diary', '/diary?date=2027-03-10']);
  });

  it('redirects a bad date to today', async () => {
    const res = await get('/diary?date=2027-02-30');

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/diary');
  });

  it('has no add form on a past day', async () => {
    const page = await diary('2027-03-08');
    expect(page.querySelector('#add-form')).toBeNull();
  });
});

describe('adding a booking', () => {
  it('books a walk-in through createBooking and shows it', async () => {
    const res = await post('/diary/bookings', addForm({ name: '  Khalid   Saeed ' }));

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/diary?date=2027-03-10&notice=added');

    const bookings = await prisma.booking.findMany({ include: { customer: true } });
    expect(bookings).toHaveLength(1);
    expect(bookings[0]).toMatchObject({
      barberId: f.ali.id,
      serviceId: f.haircut.id,
      startsAt: at('18:00'),
      endsAt: at('18:30'),
      status: 'CONFIRMED',
      source: 'STAFF',
      customer: { channel: 'staff', name: 'Khalid Saeed' },
    });

    const page = await follow(res);
    expect(bannerText(page)).toBe('Booking added.');
    expect(cell(page, '18:00', f.ali.id)!.text).toContain('Khalid Saeed');
  });

  it('a taken slot shows the error, keeps the form filled in, and creates nothing', async () => {
    await chatBooking('18:00', f.ali.id);

    const res = await post('/diary/bookings', addForm());

    expect(res.headers.location).toContain('error=slot_taken');
    const page = await follow(res);
    expect(bannerText(page)).toMatch(/^That time is taken/);
    expect(page.querySelector('select[name="time"] option[selected]')!.getAttribute('value')).toBe('18:00');
    expect(page.querySelector('select[name="barberId"] option[selected]')!.getAttribute('value')).toBe(String(f.ali.id));
    expect(page.querySelector('#customer-name')!.getAttribute('value')).toBe('Khalid');

    expect(await prisma.booking.count()).toBe(1);
    expect(await prisma.customer.count()).toBe(2); // no walk-in customer left behind
  });

  it.each([
    ['outside opening hours', { serviceId: 'beard', time: '21:30' }, 'outside_hours', /^Outside opening hours/],
    ['in the past', { date: '2027-03-09', time: '11:00' }, 'in_past', /already passed/],
    ['no name', { name: '   ' }, 'name_required', /customer's name/],
    ['a time off the list', { time: '18:15' }, 'bad_time', /time from the list/],
    ['an unknown barber', { barberId: 999 }, 'unknown_barber', /Pick a barber/],
  ])('%s shows a friendly error and creates nothing', async (_label, overrides, code, message) => {
    // it.each runs before the fixtures exist, so 'beard' stands in for the id.
    const { serviceId, ...rest } = overrides as { serviceId?: string };
    const form = addForm({ ...rest, ...(serviceId === 'beard' && { serviceId: f.haircutBeard.id }) });

    const res = await post('/diary/bookings', form);

    expect(res.headers.location).toContain(`error=${code}`);
    expect(bannerText(await follow(res))).toMatch(message);
    expect(await prisma.booking.count()).toBe(0);
    expect(await prisma.customer.count()).toBe(2);
  });

  it('escapes the name on the page', async () => {
    await post('/diary/bookings', addForm({ name: '<script>alert(1)</script>' }));

    const res = await get(`/diary?date=${DAY}`);
    expect(res.text).not.toContain('<script>alert(1)');
    expect(res.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('cancelling a booking', () => {
  it("frees the slot and tells a Telegram customer", async () => {
    const booking = await chatBooking('18:00', f.ali.id);

    const res = await post(`/diary/bookings/${booking.id}/cancel`);

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/diary?date=2027-03-10&notice=cancelled_notified');
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CANCELLED');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      f.customer.externalId,
      'Your booking for Haircut with Ali, Wed 10 Mar, 18:00–18:30 was cancelled by the shop. Reply to book another time.',
    );
    const out = await prisma.message.findMany({ where: { direction: 'OUT' } });
    expect(out).toMatchObject([{ customerId: f.customer.id, channel: 'telegram' }]);

    const page = await follow(res);
    expect(page.querySelectorAll('td[data-booking-id]')).toHaveLength(0);
    const again = await createBooking(
      { customerId: f.otherCustomer.id, serviceId: f.haircut.id, startsAt: at('18:00'), barberId: f.ali.id },
      { now: NOW },
    );
    expect(again.ok).toBe(true);
  });

  it("doesn't message a walk-in customer", async () => {
    await post('/diary/bookings', addForm());
    const booking = await prisma.booking.findFirstOrThrow();

    const res = await post(`/diary/bookings/${booking.id}/cancel`);

    expect(res.headers.location).toBe('/diary?date=2027-03-10&notice=cancelled');
    expect(send).not.toHaveBeenCalled();
  });

  it('still cancels when the message fails, and says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error('Telegram is down'));
    const booking = await chatBooking('18:00', f.ali.id);

    const res = await post(`/diary/bookings/${booking.id}/cancel`);

    expect(res.headers.location).toContain('notice=cancelled_not_notified');
    expect(bannerText(await follow(res))).toMatch(/couldn't be messaged/);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CANCELLED');
    expect(await prisma.message.count({ where: { direction: 'OUT' } })).toBe(0);
  });

  it("can't cancel a booking that has started, and shows no button for it", async () => {
    const booking = await chatBooking('18:00', f.ali.id);
    clock = dubai(`${DAY}T18:10`);

    const res = await post(`/diary/bookings/${booking.id}/cancel`);

    expect(res.headers.location).toContain('error=already_started');
    const page = await follow(res);
    expect(cell(page, '18:00', f.ali.id)!.querySelector('form')).toBeNull();
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } })).status).toBe('CONFIRMED');
    expect(send).not.toHaveBeenCalled();
  });

  it('cancelling twice reports the second one', async () => {
    const booking = await chatBooking('18:00', f.ali.id);
    await post(`/diary/bookings/${booking.id}/cancel`);

    const res = await post(`/diary/bookings/${booking.id}/cancel`);

    expect(res.headers.location).toContain('error=already_cancelled');
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('staff bookings and chat share the same rules', () => {
  it('a staff booking blocks that slot for chat bookings', async () => {
    await post('/diary/bookings', addForm({ barberId: f.ali.id }));
    await post('/diary/bookings', addForm({ barberId: f.omar.id, name: 'Rami' }));
    expect(await prisma.booking.count({ where: { source: 'STAFF' } })).toBe(2);

    const say = chat(
      f.customer,
      new FakeParser().on('haircut tomorrow at 6pm', { intent: 'book', service: 'haircut', date: DAY, time: '18:00' }),
    );
    expect(await say('haircut tomorrow at 6pm')).toBe(
      "18:00 isn't available.\nFree times for Haircut on Wed 10 Mar:\n1. 17:30\n2. 18:30\n3. 17:00\nReply with a number.",
    );

    const direct = await createBooking(
      { customerId: f.customer.id, serviceId: f.haircut.id, startsAt: at('18:00') },
      { now: NOW },
    );
    expect(direct).toEqual({ ok: false, reason: 'slot_taken' });
  });
});

describe('html', () => {
  it('escapes interpolated text but not nested html', () => {
    const name = `<b>"Tom" & 'Jo'</b>`;
    expect(html`<p>${name}</p>`.value).toBe('<p>&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jo&#39;&lt;/b&gt;</p>');
    expect(html`<ul>${['a', '<b>'].map((x) => html`<li>${x}</li>`)}</ul>`.value).toBe(
      '<ul><li>a</li><li>&lt;b&gt;</li></ul>',
    );
    expect(html`${null}${undefined}${false}${0}`.value).toBe('0');
  });
});
