import type { Customer, Prisma } from '@prisma/client';
import { cancelBooking, createBooking, getFreeSlots, rescheduleBooking } from '../booking';
import type { BookingWithDetails, Slot } from '../booking/results';
import { WINDOWS, type TimeWindow } from '../booking/time';
import type { Intent, ServiceKey } from '../understanding/intent';
import { pickNearWindow, pickOffers } from './offers';
import { isOnlyATime, mentionsBooking, type Shortcut } from './shortcuts';
import type { LoadedState, State } from './state';
import { T, clock } from './templates';
import { normalizeTime, shopDate, shopHHmm, shopInstant, todayInShop } from './time';

type Tx = Prisma.TransactionClient;

/** Everything one message is handled with. All database work goes through `tx`. */
export interface Ctx {
  tx: Tx;
  customer: Customer;
  now: Date;
  /** The message as the customer typed it. */
  text: string;
}

/**
 * The reply, and what to do with the saved state: a new state, null to
 * clear it, or (key absent) leave it as it is.
 */
export interface Outcome {
  reply: string;
  next?: State | null;
}

const keep = (reply: string): Outcome => ({ reply });
const clear = (reply: string): Outcome => ({ reply, next: null });
const save = (reply: string, next: State): Outcome => ({ reply, next });

/** The LLM's service keys and the seeded Service names they mean. */
export const SERVICE_NAMES: Record<ServiceKey, string> = {
  haircut: 'Haircut',
  haircut_beard: 'Haircut + beard',
};

interface Request {
  date?: string;
  time?: string;
  window?: TimeWindow;
}

interface OfferRequest extends Request {
  purpose: 'book' | 'reschedule';
  serviceId: number;
  date: string;
  bookingId?: number;
}

/**
 * Decides the reply to one message, given what it means (from a shortcut or
 * the LLM) and the saved state. Every decision is made here, from database
 * data; the booking functions re-check everything when writing.
 */
export async function respond(ctx: Ctx, input: Shortcut, loaded: LoadedState | null): Promise<Outcome> {
  const live = loaded && !loaded.expired ? loaded.state : null;

  switch (input.kind) {
    case 'start':
      return clear(T.welcome(ctx.customer.name));
    case 'greeting':
      return greet(ctx, live);
    case 'plain_cancel':
      // While a numbered choice is waiting, "cancel" means "start over",
      // never "cancel a booking".
      if (live && isNumberedChoice(live)) return clear(T.startedOver());
      return startCancel(ctx);
    case 'help':
      return keep(T.help());
    case 'yes':
    case 'no':
      return answerConfirm(ctx, loaded, input.kind === 'yes');
  }

  const intent: Intent = { ...input.intent, time: normalizeTime(input.intent.time, input.intent.ampm) };

  // Offers are checked even when expired, so a late "1" gets fresh options
  // rather than "nothing to choose". Nothing but a choice counts then.
  if (loaded?.state.step === 'AWAITING_SLOT_CHOICE') {
    const outcome = await answerSlotChoice(ctx, loaded.state, loaded.expired, intent);
    if (outcome) return outcome;
  }
  if (live?.step === 'AWAITING_BOOKING_CHOICE') {
    const outcome = await answerBookingList(ctx, live, intent);
    if (outcome) return outcome;
  }
  // "Cancel ...? Reply yes or no": a day, time or service is no answer, so ask
  // again. Only a customer who says "book" gets a new booking here.
  if (live?.step === 'AWAITING_CANCEL_CONFIRM' && intent.intent === 'book' && !mentionsBooking(ctx.text)) {
    return reAsk(ctx, live);
  }
  if (live?.step === 'AWAITING_SERVICE' && intent.intent === 'choose_option' && !hasRequest(intent)) {
    return answerServiceNumber(ctx, live, intent.optionNumber);
  }
  if ((live?.step === 'AWAITING_SERVICE' || live?.step === 'AWAITING_DATE') && fillsGap(ctx, live, intent)) {
    return fillGap(ctx, live, intent);
  }

  switch (intent.intent) {
    case 'book':
      return planBook(ctx, { ...requestOf(intent), serviceId: await serviceIdFor(ctx, intent.service) });
    case 'my_bookings': {
      const upcoming = await upcomingBookings(ctx);
      return keep(upcoming.length ? T.bookingList(upcoming) : T.noBookings());
    }
    case 'cancel':
      return startCancel(ctx);
    case 'reschedule':
      return startChange(ctx, requestOf(intent));
    case 'choose_option':
      return live ? reAsk(ctx, live) : keep(T.nothingToChoose());
    case 'other':
      return live ? reAsk(ctx, live) : keep(T.help());
  }
}

// ---------------------------------------------------------------- booking

async function planBook(ctx: Ctx, req: Request & { serviceId?: number }): Promise<Outcome> {
  const { date, time, window } = req;
  if (req.serviceId === undefined) {
    return save(T.askService(await listServices(ctx)), { step: 'AWAITING_SERVICE', date, time, window });
  }
  const pending = { step: 'AWAITING_DATE', purpose: 'book', serviceId: req.serviceId, time, window } as const;
  if (!date) return save(T.askDate(), pending);
  if (date < todayInShop(ctx.now)) return save(T.datePassed(), pending);

  return offer(ctx, { purpose: 'book', serviceId: req.serviceId, date, time, window });
}

/**
 * Finds free times and saves them as numbered offers: the requested time
 * first if it is free, then the nearest ones.
 */
async function offer(ctx: Ctx, req: OfferRequest, intro?: string): Promise<Outcome> {
  const service = await ctx.tx.service.findUniqueOrThrow({ where: { id: req.serviceId } });

  let moving: BookingWithDetails | undefined;
  if (req.purpose === 'reschedule') {
    const booking = req.bookingId === undefined ? null : await loadBooking(ctx, req.bookingId);
    if (!booking || booking.status !== 'CONFIRMED') return clear(T.cannotChange());
    moving = booking;
  }

  const freeSlots = async (window?: TimeWindow): Promise<Slot[]> => {
    const result = await getFreeSlots(req.date, req.serviceId, window, {
      now: ctx.now,
      db: ctx.tx,
      ignoreBookingId: moving?.id,
    });
    if (!result.ok) throw new Error(`getFreeSlots failed: ${result.reason}`);
    // Never offer to "move" a booking to the time it already has.
    return result.slots.filter((s) => s.startsAt.getTime() !== moving?.startsAt.getTime());
  };

  // An exact time is matched against the whole day; a window narrows the day.
  let picked = req.time
    ? pickOffers(await freeSlots(), shopInstant(req.date, req.time))
    : pickOffers(await freeSlots(req.window));

  // That part of the day is full: look at the rest of the day before giving up on it.
  let fullWindow: TimeWindow | undefined;
  if (picked.slots.length === 0 && req.window && !req.time) {
    const { from, to } = WINDOWS[req.window];
    const near = pickNearWindow(
      await freeSlots(),
      shopInstant(req.date, `${from}:00`),
      shopInstant(req.date, `${to}:00`),
    );
    picked = { slots: near, requestedFree: false };
    fullWindow = req.window;
  }

  if (picked.slots.length === 0) {
    return save(T.noSlots({ intro, service, date: req.date }), {
      step: 'AWAITING_DATE',
      purpose: req.purpose,
      serviceId: req.serviceId,
      bookingId: req.bookingId,
    });
  }

  const reply = T.offers({
    intro,
    service,
    date: req.date,
    times: picked.slots.map((s) => s.startsAt),
    requested: req.time ? { time: req.time, free: picked.requestedFree } : undefined,
    fullWindow,
    moving,
  });
  return save(reply, {
    step: 'AWAITING_SLOT_CHOICE',
    ...req,
    offers: picked.slots.map((s) => s.startsAt.toISOString()),
  });
}

type SlotChoiceState = Extract<State, { step: 'AWAITING_SLOT_CHOICE' }>;

/**
 * A reply to numbered offers: a number, a time on the list ("6pm"), or a
 * different time, part of day, day or service ("Saturday instead"), which
 * gets fresh offers for the changed request. Returns null if the message is
 * not about the offers at all.
 *
 * Once the offers have expired only a choice counts, and it gets fresh offers;
 * anything else is a new message that an old question must not capture.
 */
async function answerSlotChoice(
  ctx: Ctx,
  state: SlotChoiceState,
  expired: boolean,
  intent: Intent,
): Promise<Outcome | null> {
  const request = offerRequestOf(state);
  const sameDay = !intent.date || intent.date === state.date;

  if (intent.intent === 'choose_option' && !hasRequest(intent)) {
    if (expired) return offer(ctx, request, T.offersExpired());
    const n = intent.optionNumber;
    if (n === undefined || n < 1 || n > state.offers.length) return keep(T.invalidChoice(state.offers.length));
    return takeOffer(ctx, state, new Date(state.offers[n - 1]));
  }

  if (expired) {
    const picksTime = intent.time && sameDay && (intent.intent === 'choose_option' || isOnlyATime(ctx.text));
    return picksTime
      ? offer(ctx, { ...request, time: intent.time, window: undefined }, T.offersExpired())
      : null;
  }

  if (!isAboutPending(ctx, state.purpose, intent)) return null;
  if (intent.service && state.purpose === 'reschedule') return null; // a move keeps its service
  if (!intent.service && !hasRequest(intent)) return null;

  if (intent.time && sameDay && !intent.service) {
    const chosen = state.offers.find((o) => shopHHmm(new Date(o)) === intent.time);
    if (chosen) return takeOffer(ctx, state, new Date(chosen));
  }

  const changed = { date: intent.date ?? state.date, ...mergeTime(state, intent) };
  if (state.purpose === 'book') {
    const serviceId = (await serviceIdFor(ctx, intent.service)) ?? state.serviceId;
    return planBook(ctx, { serviceId, ...changed });
  }
  const booking = state.bookingId === undefined ? null : await loadBooking(ctx, state.bookingId);
  return changeBooking(ctx, booking, changed);
}

/**
 * Is this message about the booking, move or cancel being arranged, rather than a
 * separate request? A bare day or time always is, whatever the LLM took it
 * for. A separate one names a service, or says it is about a booking.
 */
function isAboutPending(ctx: Ctx, purpose: 'book' | 'reschedule' | 'cancel', intent: Intent): boolean {
  switch (intent.intent) {
    case 'other':
    case 'choose_option':
      return true;
    case 'book':
      return !intent.service && (purpose === 'book' || !mentionsBooking(ctx.text));
    case 'reschedule':
      // "change to Saturday" while choosing what to cancel: they want a change instead.
      return purpose === 'reschedule' || (purpose === 'book' && !mentionsBooking(ctx.text));
    default:
      return false;
  }
}

/** A new time or part of day replaces both old ones: "Saturday morning" drops an earlier "6pm". */
function mergeTime(before: Request, given: Request): Pick<Request, 'time' | 'window'> {
  const { time, window } = given.time || given.window ? given : before;
  return { time, window };
}

/** Books (or moves the booking to) the chosen time. The booking functions re-check it is free. */
async function takeOffer(ctx: Ctx, state: SlotChoiceState, startsAt: Date): Promise<Outcome> {
  const request = offerRequestOf(state);
  const opts = { now: ctx.now, db: ctx.tx };

  if (state.purpose === 'book') {
    const result = await createBooking(
      { customerId: ctx.customer.id, serviceId: state.serviceId, startsAt },
      opts,
    );
    if (result.ok) return clear(T.booked(result.booking));
    if (result.reason === 'slot_taken') return offer(ctx, request, T.slotTaken(clock(startsAt)));
    if (result.reason === 'in_past') return offer(ctx, request, T.slotPassed(clock(startsAt)));
    return unexpected('createBooking', result.reason);
  }

  if (state.bookingId === undefined) return clear(T.cannotChange());
  const result = await rescheduleBooking(state.bookingId, startsAt, opts);
  if (result.ok) return clear(T.changed(result.booking, result.previous));
  switch (result.reason) {
    case 'slot_taken':
      return offer(ctx, request, T.slotTaken(clock(startsAt)));
    case 'in_past':
      return offer(ctx, request, T.slotPassed(clock(startsAt)));
    case 'already_started':
      return clear(T.alreadyStarted());
    case 'not_found':
    case 'not_active':
      return clear(T.cannotChange());
    default:
      return unexpected('rescheduleBooking', result.reason);
  }
}

// ------------------------------------------------- filling in a question

type GapState = Extract<State, { step: 'AWAITING_SERVICE' | 'AWAITING_DATE' }>;

/** Does this message answer the pending service or day question? */
function fillsGap(ctx: Ctx, state: GapState, intent: Intent): boolean {
  if (!intent.service && !hasRequest(intent)) return false;
  const purpose = state.step === 'AWAITING_DATE' ? state.purpose : 'book';
  // "haircut on Friday" answers "which service?" and "which day?" as well.
  if (purpose === 'book' && intent.intent === 'book') return true;
  return isAboutPending(ctx, purpose, intent);
}

/** Merges what the message gives into what was asked before, then carries on. */
async function fillGap(ctx: Ctx, state: GapState, intent: Intent): Promise<Outcome> {
  const { time, window } = mergeTime(state, intent);

  if (state.step === 'AWAITING_SERVICE') {
    return planBook(ctx, {
      serviceId: await serviceIdFor(ctx, intent.service),
      date: intent.date ?? state.date,
      time,
      window,
    });
  }
  if (state.purpose === 'book') {
    const serviceId = intent.service ? await serviceIdFor(ctx, intent.service) : state.serviceId;
    return planBook(ctx, { serviceId, date: intent.date, time, window });
  }
  const booking = state.bookingId === undefined ? null : await loadBooking(ctx, state.bookingId);
  return changeBooking(ctx, booking, { date: intent.date, time, window });
}

async function answerServiceNumber(
  ctx: Ctx,
  state: Extract<State, { step: 'AWAITING_SERVICE' }>,
  n: number | undefined,
): Promise<Outcome> {
  const services = await listServices(ctx);
  if (n === undefined || n < 1 || n > services.length) return keep(T.invalidChoice(services.length));
  return planBook(ctx, { serviceId: services[n - 1].id, date: state.date, time: state.time, window: state.window });
}

// ------------------------------------------------------- cancel / change

async function startCancel(ctx: Ctx): Promise<Outcome> {
  const upcoming = await upcomingBookings(ctx);
  if (upcoming.length === 0) return clear(T.noBookings());
  // One booking: ask before cancelling, in case the message was misread.
  if (upcoming.length === 1) {
    return save(T.confirmCancel(upcoming[0]), { step: 'AWAITING_CANCEL_CONFIRM', bookingId: upcoming[0].id });
  }
  return save(T.chooseBooking('cancel', upcoming), {
    step: 'AWAITING_BOOKING_CHOICE',
    purpose: 'cancel',
    bookingIds: upcoming.map((b) => b.id),
  });
}

async function startChange(ctx: Ctx, req: Request): Promise<Outcome> {
  const upcoming = await upcomingBookings(ctx);
  if (upcoming.length === 0) return clear(T.noBookings());
  if (upcoming.length === 1) return changeBooking(ctx, upcoming[0], req);
  return save(T.chooseBooking('reschedule', upcoming), {
    step: 'AWAITING_BOOKING_CHOICE',
    purpose: 'reschedule',
    bookingIds: upcoming.map((b) => b.id),
    ...req,
  });
}

type BookingChoiceState = Extract<State, { step: 'AWAITING_BOOKING_CHOICE' }>;

/**
 * A reply to "which booking?": a number, or a day or time. When moving a
 * booking, the day or time is where to move it, kept until they pick one.
 * When cancelling it means nothing, so the question is asked again. Returns
 * null if the message is a separate request.
 */
async function answerBookingList(ctx: Ctx, state: BookingChoiceState, intent: Intent): Promise<Outcome | null> {
  if (intent.intent === 'choose_option' && !hasRequest(intent)) {
    return answerBookingChoice(ctx, state, intent.optionNumber);
  }
  if (!hasRequest(intent) || !isAboutPending(ctx, state.purpose, intent)) return null;
  if (state.purpose === 'cancel') return reAsk(ctx, state);

  const target = { date: intent.date ?? state.date, ...mergeTime(state, intent) };
  if (target.date && target.date < todayInShop(ctx.now)) return keep(T.datePassed());

  const next = { ...state, ...target };
  // "the second one to Saturday" says which booking and when.
  if (intent.optionNumber !== undefined) return answerBookingChoice(ctx, next, intent.optionNumber);
  return save(T.chooseBookingToMove(target), next);
}

async function answerBookingChoice(ctx: Ctx, state: BookingChoiceState, n: number | undefined): Promise<Outcome> {
  if (n === undefined || n < 1 || n > state.bookingIds.length) {
    return keep(T.invalidChoice(state.bookingIds.length));
  }
  const booking = await loadBooking(ctx, state.bookingIds[n - 1]);
  if (state.purpose === 'cancel') return cancelChosen(ctx, booking);
  return changeBooking(ctx, booking, requestOf(state));
}

async function answerConfirm(ctx: Ctx, loaded: LoadedState | null, yes: boolean): Promise<Outcome> {
  if (loaded?.state.step !== 'AWAITING_CANCEL_CONFIRM') return keep(T.nothingToChoose());
  if (loaded.expired) return clear(T.confirmExpired());

  const booking = await loadBooking(ctx, loaded.state.bookingId);
  if (yes) return cancelChosen(ctx, booking);
  if (!booking || booking.status !== 'CONFIRMED') return clear(T.alreadyCancelled());
  return clear(T.kept(booking));
}

async function cancelChosen(ctx: Ctx, booking: BookingWithDetails | null): Promise<Outcome> {
  if (!booking || booking.status !== 'CONFIRMED') return clear(T.alreadyCancelled());
  if (booking.startsAt.getTime() <= ctx.now.getTime()) return clear(T.alreadyStarted());

  const result = await cancelBooking(booking.id, { db: ctx.tx });
  return clear(result.ok ? T.cancelled(result.booking) : T.alreadyCancelled());
}

/**
 * Moves a chosen booking. A time or part of day without a date means the
 * booking's own day; nothing at all asks when.
 */
async function changeBooking(ctx: Ctx, booking: BookingWithDetails | null, req: Request): Promise<Outcome> {
  if (!booking || booking.status !== 'CONFIRMED') return clear(T.cannotChange());
  if (booking.startsAt.getTime() <= ctx.now.getTime()) return clear(T.alreadyStarted());

  const base = { purpose: 'reschedule', serviceId: booking.serviceId, bookingId: booking.id } as const;
  const date = req.date ?? (req.time || req.window ? shopDate(booking.startsAt) : undefined);
  if (!date) {
    return save(T.askNewTime(booking), { step: 'AWAITING_DATE', ...base, time: req.time, window: req.window });
  }
  if (date < todayInShop(ctx.now)) return save(T.datePassed(), { step: 'AWAITING_DATE', ...base });

  return offer(ctx, { ...base, date, time: req.time, window: req.window });
}

// ------------------------------------------------------------- re-asking

type NumberedChoice = Extract<State, { step: 'AWAITING_SERVICE' | 'AWAITING_SLOT_CHOICE' | 'AWAITING_BOOKING_CHOICE' }>;

/** States where the customer is asked to pick one of a numbered list. */
function isNumberedChoice(state: State): state is NumberedChoice {
  return (
    state.step === 'AWAITING_SERVICE' ||
    state.step === 'AWAITING_SLOT_CHOICE' ||
    state.step === 'AWAITING_BOOKING_CHOICE'
  );
}

/**
 * A greeting is like /start, except that a waiting choice is kept: the
 * welcome is followed by a reminder of it.
 */
async function greet(ctx: Ctx, live: State | null): Promise<Outcome> {
  const welcome = T.welcome(ctx.customer.name);
  const reminder = live ? await reminderFor(ctx, live) : null;
  return reminder ? keep(`${welcome}

${reminder}`) : clear(welcome);
}

/** The waiting choice, shown again; null if nothing is waiting (or it is gone). */
async function reminderFor(ctx: Ctx, state: State): Promise<string | null> {
  switch (state.step) {
    case 'AWAITING_SLOT_CHOICE': {
      const service = await ctx.tx.service.findUniqueOrThrow({ where: { id: state.serviceId } });
      return T.reminder.slots(service, state.date, state.offers.map((o) => new Date(o)));
    }
    case 'AWAITING_SERVICE':
      return T.reminder.services(await listServices(ctx));
    case 'AWAITING_BOOKING_CHOICE': {
      const bookings = await ctx.tx.booking.findMany({
        where: { id: { in: state.bookingIds }, customerId: ctx.customer.id },
        orderBy: { startsAt: 'asc' },
        include: { barber: true, service: true },
      });
      // Numbers must still match the list the customer saw.
      if (bookings.length !== state.bookingIds.length) return null;
      return T.reminder.bookings(state.purpose, state.bookingIds.map((id) => bookings.find((b) => b.id === id)!));
    }
    case 'AWAITING_CANCEL_CONFIRM': {
      const booking = await loadBooking(ctx, state.bookingId);
      return booking?.status === 'CONFIRMED' ? T.reminder.confirmCancel(booking) : null;
    }
    case 'AWAITING_DATE':
      return null; // an open question, not a choice: a greeting starts over, like /start
  }
}

/**
 * The LLM could not read the message. While a numbered choice is waiting,
 * say how to answer it; otherwise the general "didn't get that". The state
 * is kept either way.
 */
export async function respondToUnreadable(ctx: Ctx, loaded: LoadedState | null): Promise<Outcome> {
  const live = loaded && !loaded.expired ? loaded.state : null;
  if (live && isNumberedChoice(live)) return reAsk(ctx, live);
  return keep(T.fallback());
}

/**
 * The LLM gave no answer, so nothing typed freely can be read for now.
 * Numbers don't need it, so a waiting choice can still be answered.
 */
export async function respondToUnavailable(ctx: Ctx, loaded: LoadedState | null): Promise<Outcome> {
  const live = loaded && !loaded.expired ? loaded.state : null;
  if (!live || !isNumberedChoice(live)) return keep(T.unavailable());
  return keep(`${T.unavailable()}\n${(await reAsk(ctx, live)).reply}`);
}

/** Repeats the pending question when a message doesn't answer it. */
async function reAsk(ctx: Ctx, state: State): Promise<Outcome> {
  switch (state.step) {
    case 'AWAITING_SERVICE':
      return keep(T.invalidChoice((await listServices(ctx)).length));
    case 'AWAITING_DATE': {
      if (state.purpose === 'book') return keep(T.askDate());
      const booking = state.bookingId === undefined ? null : await loadBooking(ctx, state.bookingId);
      return booking?.status === 'CONFIRMED' ? keep(T.askNewTime(booking)) : clear(T.cannotChange());
    }
    case 'AWAITING_SLOT_CHOICE':
      return keep(T.invalidChoice(state.offers.length));
    case 'AWAITING_BOOKING_CHOICE':
      return keep(T.invalidChoice(state.bookingIds.length));
    case 'AWAITING_CANCEL_CONFIRM': {
      const booking = await loadBooking(ctx, state.bookingId);
      return booking?.status === 'CONFIRMED' ? keep(T.confirmCancelAgain(booking)) : clear(T.alreadyCancelled());
    }
  }
}

// --------------------------------------------------------------- helpers

function hasRequest(r: Request): boolean {
  return Boolean(r.date || r.time || r.window);
}

function requestOf(r: Request): Request {
  return { date: r.date, time: r.time, window: r.window };
}

function offerRequestOf(state: SlotChoiceState): OfferRequest {
  const { purpose, serviceId, bookingId, date, time, window } = state;
  return { purpose, serviceId, bookingId, date, time, window };
}

async function serviceIdFor(ctx: Ctx, key: ServiceKey | undefined): Promise<number | undefined> {
  if (!key) return undefined;
  const service = await ctx.tx.service.findUnique({ where: { name: SERVICE_NAMES[key] } });
  if (!service) throw new Error(`service "${SERVICE_NAMES[key]}" is not in the database (run the seed)`);
  return service.id;
}

function listServices(ctx: Ctx) {
  return ctx.tx.service.findMany({ orderBy: { id: 'asc' } });
}

/** One of this customer's bookings (never another customer's). */
function loadBooking(ctx: Ctx, id: number): Promise<BookingWithDetails | null> {
  return ctx.tx.booking.findFirst({
    where: { id, customerId: ctx.customer.id },
    include: { barber: true, service: true },
  });
}

function upcomingBookings(ctx: Ctx): Promise<BookingWithDetails[]> {
  return ctx.tx.booking.findMany({
    where: { customerId: ctx.customer.id, status: 'CONFIRMED', startsAt: { gt: ctx.now } },
    orderBy: { startsAt: 'asc' },
    include: { barber: true, service: true },
  });
}

function unexpected(fn: string, reason: string): Outcome {
  console.error(`[conversation] unexpected ${fn} failure: ${reason}`);
  return clear(T.error());
}
