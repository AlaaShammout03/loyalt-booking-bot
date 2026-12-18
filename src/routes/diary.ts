import { randomUUID, timingSafeEqual } from 'node:crypto';
import express, { Router, type RequestHandler, type Response } from 'express';
import { cancelBooking, createBooking } from '../booking/bookings';
import type { CreateBookingFailure } from '../booking/results';
import { parseShopDate, toShopTime } from '../booking/time';
import type { ChannelAdapter } from '../channels/types';
import { T } from '../conversation/templates';
import { prisma } from '../db';
import {
  GRID_TIMES,
  renderDiary,
  type DiaryError,
  type DiaryForm,
  type DiaryNotice,
} from '../diary/view';
import { sendAndLog } from '../messaging/outbound';

/** Customer.channel for people booked in by staff (walk-ins, phone calls). */
export const STAFF_CHANNEL = 'staff';
const MAX_NAME_LENGTH = 80;

export interface DiaryDeps {
  user: string;
  password: string;
  /** Customers on this adapter's channel are told when staff cancel their booking. */
  telegram: ChannelAdapter;
  /** The clock, injectable for tests. Defaults to the real one. */
  now?: () => Date;
}

/**
 * HTTP basic auth. "user:password" is compared in constant time, so the
 * response time doesn't reveal how much of a guess was right.
 */
export function basicAuth(user: string, password: string): RequestHandler {
  const expected = Buffer.from(`${user}:${password}`, 'utf8');
  return (req, res, next) => {
    const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(req.get('authorization')?.trim() ?? '');
    const given = match ? Buffer.from(match[1], 'base64') : Buffer.alloc(0);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
    res
      .status(401)
      .set('WWW-Authenticate', 'Basic realm="Diary", charset="UTF-8"')
      .type('text/plain')
      .send('Sign in to see the diary.');
  };
}

/**
 * Browsers send saved basic-auth credentials with any request to this host,
 * including a form another site submits. So a POST must come from this site:
 * refuse it when the browser marks it cross-site, or its Origin is another host.
 */
const sameOriginOnly: RequestHandler = (req, res, next) => {
  const origin = req.get('origin');
  let originHost: string | null = null;
  if (origin) {
    try {
      originHost = new URL(origin).host;
    } catch {
      // "null" or junk: treated as another site.
    }
  }
  if (req.get('sec-fetch-site') === 'cross-site' || (origin && originHost !== req.get('host'))) {
    res.status(403).type('text/plain').send('Forms on this page must be sent from this page.');
    return;
  }
  next();
};

/** Thrown inside the add transaction to roll back the walk-in customer. */
class AddAborted extends Error {
  constructor(readonly reason: CreateBookingFailure) {
    super(`add booking aborted: ${reason}`);
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function positiveInt(value: string | undefined): number | null {
  return value !== undefined && /^\d{1,9}$/.test(value) && Number(value) > 0 ? Number(value) : null;
}

/** POST-redirect-GET: every form ends with a 303 back to a diary day. */
function backTo(res: Response, date: string, params: Record<string, string> = {}) {
  res.redirect(303, `/diary?${new URLSearchParams({ date, ...params })}`);
}

export function diaryRouter(deps: DiaryDeps): Router {
  const now = deps.now ?? (() => new Date());
  const today = () => toShopTime(now()).toISODate()!;
  const router = Router();

  router.use('/diary', basicAuth(deps.user, deps.password));
  router.use('/diary', (_req, res, next) => {
    res.set('Cache-Control', 'no-store'); // customer names: keep out of shared caches
    next();
  });
  router.use('/diary', express.urlencoded({ extended: false, limit: '10kb' }));

  router.get('/diary', async (req, res) => {
    const dateParam = text(req.query.date);
    const day = dateParam === undefined ? toShopTime(now()).startOf('day') : parseShopDate(dateParam);
    if (!day) {
      res.redirect(303, '/diary');
      return;
    }

    const [barbers, services, bookings] = await Promise.all([
      prisma.barber.findMany({ orderBy: { id: 'asc' } }),
      prisma.service.findMany({ orderBy: { id: 'asc' } }),
      prisma.booking.findMany({
        where: {
          status: 'CONFIRMED',
          startsAt: { gte: day.toJSDate(), lt: day.plus({ days: 1 }).toJSDate() },
        },
        include: { barber: true, service: true, customer: true },
        orderBy: { startsAt: 'asc' },
      }),
    ]);

    const form: DiaryForm = {
      barberId: text(req.query.barberId),
      serviceId: text(req.query.serviceId),
      time: text(req.query.time),
      name: text(req.query.name),
    };

    res.type('html').send(
      renderDiary({
        date: day.toISODate()!,
        today: today(),
        now: now(),
        barbers,
        services,
        bookings,
        notice: text(req.query.notice),
        error: text(req.query.error),
        form,
      }),
    );
  });

  router.post('/diary/bookings', sameOriginOnly, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const day = parseShopDate(text(body.date) ?? '');
    if (!day) {
      backTo(res, today(), { error: 'bad_date' satisfies DiaryError });
      return;
    }
    const date = day.toISODate()!;

    const form = {
      barberId: text(body.barberId) ?? '',
      serviceId: text(body.serviceId) ?? '',
      time: text(body.time) ?? '',
      name: (text(body.name) ?? '').trim().replace(/\s+/g, ' '),
    };
    // On an error, the form comes back filled in as it was sent.
    const fail = (error: DiaryError) => backTo(res, date, { error, ...form });

    if (!form.name) return fail('name_required');
    if (form.name.length > MAX_NAME_LENGTH) return fail('name_too_long');
    const barberId = positiveInt(form.barberId);
    if (barberId === null) return fail('unknown_barber');
    const serviceId = positiveInt(form.serviceId);
    if (serviceId === null) return fail('unknown_service');
    if (!GRID_TIMES.includes(form.time)) return fail('bad_time');

    const [hour, minute] = form.time.split(':').map(Number);
    const startsAt = day.set({ hour, minute }).toJSDate();

    // The walk-in customer and the booking commit together: if the booking
    // fails, no customer is left behind.
    try {
      await prisma.$transaction(async (tx) => {
        const customer = await tx.customer.create({
          data: { channel: STAFF_CHANNEL, externalId: randomUUID(), name: form.name },
        });
        const result = await createBooking(
          { customerId: customer.id, serviceId, startsAt, barberId, source: 'STAFF' },
          { now: now(), db: tx },
        );
        if (!result.ok) throw new AddAborted(result.reason);
      });
    } catch (err) {
      if (err instanceof AddAborted) return fail(err.reason);
      throw err;
    }

    backTo(res, date, { notice: 'added' satisfies DiaryNotice });
  });

  router.post('/diary/bookings/:id/cancel', sameOriginOnly, async (req, res) => {
    const id = positiveInt(text(req.params.id));
    const booking =
      id === null
        ? null
        : await prisma.booking.findUnique({ where: { id }, include: { customer: true } });
    if (!booking) {
      backTo(res, today(), { error: 'not_found' satisfies DiaryError });
      return;
    }

    const date = toShopTime(booking.startsAt).toISODate()!;
    if (booking.status !== 'CONFIRMED') {
      backTo(res, date, { error: 'already_cancelled' satisfies DiaryError });
      return;
    }
    if (booking.startsAt.getTime() <= now().getTime()) {
      backTo(res, date, { error: 'already_started' satisfies DiaryError });
      return;
    }

    const result = await cancelBooking(booking.id);
    if (!result.ok) {
      backTo(res, date, { error: result.reason });
      return;
    }

    // The cancel has committed. Tell a chat customer; if that fails the
    // booking stays cancelled and staff are told to call instead.
    let notice: DiaryNotice = 'cancelled';
    if (booking.customer.channel === deps.telegram.channel) {
      try {
        await sendAndLog(deps.telegram, booking.customer, T.cancelledByShop(result.booking));
        notice = 'cancelled_notified';
      } catch (err) {
        console.error(`[diary] couldn't tell customer about cancelled booking ${booking.id}:`, err);
        notice = 'cancelled_not_notified';
      }
    }
    backTo(res, date, { notice });
  });

  return router;
}
