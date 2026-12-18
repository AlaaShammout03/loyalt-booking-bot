import type { Service } from '@prisma/client';
import type { BookingWithDetails } from '../booking/results';
import { CLOSE_HOUR, OPEN_HOUR, isWithinHours, parseShopDate, toShopTime, type TimeWindow } from '../booking/time';

/**
 * Every reply the bot sends. Each is filled from database data; the LLM
 * never writes any of this text.
 */

const HOURS = `${pad(OPEN_HOUR)}:00–${pad(CLOSE_HOUR)}:00`;
const EXAMPLE = '"Haircut tomorrow at 6pm"';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 'Wed 10 Mar' */
export function day(instant: Date): string {
  return toShopTime(instant).toFormat('ccc d LLL');
}

/** 'Wed 10 Mar' from a shop-local 'YYYY-MM-DD'. */
export function dayOf(date: string): string {
  return parseShopDate(date)!.toFormat('ccc d LLL');
}

/** Where a booking should move to: 'Sat 19 Dec, 17:00', 'Sat 19 Dec, evening', '17:00', 'the evening'. */
function moveTarget(to: { date?: string; time?: string; window?: TimeWindow }): string {
  if (!to.date) return to.time ?? `the ${to.window}`;
  return [dayOf(to.date), to.time ?? to.window].filter(Boolean).join(', ');
}

/** '18:00' */
export function clock(instant: Date): string {
  return toShopTime(instant).toFormat('HH:mm');
}

/** 'Haircut with Ali, Wed 10 Mar, 18:00–18:30' */
export function bookingLine(b: BookingWithDetails): string {
  return `${b.service.name} with ${b.barber.name}, ${day(b.startsAt)}, ${clock(b.startsAt)}–${clock(b.endsAt)}`;
}

// Declared up front because the reminder templates reuse T.invalidChoice.
type Templates = typeof templates;

function numbered(lines: string[]): string {
  return lines.map((line, i) => `${i + 1}. ${line}`).join('\n');
}

const templates = {
  welcome: (name?: string | null) =>
    `Hi${name ? ` ${name.split(' ')[0]}` : ''}! I can book you in at the barbershop (open daily ${HOURS}).\n\n` +
    `Tell me what you'd like, for example: ${EXAMPLE}.\n` +
    `You can also say "my bookings", "change" or "cancel".`,

  help: () =>
    `I can book, change or cancel appointments (open daily ${HOURS}).\n\n` +
    `Try:\n- ${EXAMPLE}\n- "Haircut and beard on Saturday evening"\n- "my bookings"\n- "change" or "cancel"`,

  fallback: () => `Sorry, I didn't get that. Try: ${EXAMPLE}.`,

  /** The LLM is down or rate limited: rewording won't help, waiting will. */
  unavailable: () => `Sorry, I can't read messages right now. Please try again in a minute.`,

  /** Sent for a photo, voice note, sticker... */
  textOnly: () => `Sorry, I can only read text messages. Try: ${EXAMPLE}.`,

  error: () => `Sorry, something went wrong on our side. Please try again.`,

  askService: (services: Service[]) =>
    `Which service would you like?\n${numbered(services.map((s) => `${s.name} (${s.durationMin} min)`))}\nReply with a number.`,

  askDate: () => `Which day would you like? For example "tomorrow" or "Saturday at 6pm".`,

  askNewTime: (b: BookingWithDetails) =>
    `When would you like to move ${bookingLine(b)} to? For example "Saturday at 6pm".`,

  datePassed: () => `That day has already passed. Which day would you like?`,

  offers: (args: {
    intro?: string;
    service: Service;
    date: string;
    times: Date[];
    /** Set when a specific time was asked for. */
    requested?: { time: string; free: boolean };
    /** Set when a part of day was asked for and nothing in it is free. */
    fullWindow?: TimeWindow;
    /** Set when moving an existing booking. */
    moving?: BookingWithDetails;
  }) => {
    const lines: string[] = [];
    if (args.intro) lines.push(args.intro);
    if (args.moving) lines.push(`Moving your ${args.moving.service.name} on ${day(args.moving.startsAt)}, ${clock(args.moving.startsAt)}.`);
    // An intro ("was just taken", "expired") already says why the list changed.
    if (args.requested && !args.requested.free && !args.intro) {
      lines.push(
        isWithinHours(args.requested.time) ? `${args.requested.time} isn't available.` : `We're open ${HOURS}.`,
      );
    }
    if (args.fullWindow) lines.push(`Nothing is free in the ${args.fullWindow}.`);
    lines.push(`Free times for ${args.service.name} on ${dayOf(args.date)}:`);
    lines.push(numbered(args.times.map(clock)));
    lines.push('Reply with a number.');
    return lines.join('\n');
  },

  noSlots: (args: { intro?: string; service: Service; date: string }) =>
    `${args.intro ? `${args.intro}\n` : ''}Sorry, there are no free times for ${args.service.name} on ${dayOf(args.date)}. Which other day would suit you?`,

  slotTaken: (time: string) => `Sorry, ${time} was just taken.`,

  slotPassed: (time: string) => `Sorry, ${time} has already passed.`,

  offersExpired: () => `Those times were offered over 30 minutes ago, so here are up-to-date ones.`,

  invalidChoice: (count: number) =>
    count === 1
      ? `Please reply with 1, or say 'cancel' to start over.`
      : `Please reply with a number from 1 to ${count}, or say 'cancel' to start over.`,

  startedOver: () => `OK, I've cleared that. Tell me what you'd like, for example: ${EXAMPLE}.`,

  /** After the welcome, when a greeting arrives while a choice is waiting. */
  reminder: {
    slots: (service: Service, date: string, times: Date[]) =>
      `You still have a choice waiting. Free times for ${service.name} on ${dayOf(date)}:
` +
      `${numbered(times.map(clock))}
${T.invalidChoice(times.length)}`,
    services: (services: Service[]) =>
      `You still have a choice waiting. Which service would you like?
` +
      `${numbered(services.map((s) => `${s.name} (${s.durationMin} min)`))}
${T.invalidChoice(services.length)}`,
    bookings: (purpose: 'cancel' | 'reschedule', bookings: BookingWithDetails[]) =>
      `You still have a choice waiting. Which booking would you like to ${purpose === 'cancel' ? 'cancel' : 'change'}?
` +
      `${numbered(bookings.map(bookingLine))}
${T.invalidChoice(bookings.length)}`,
    confirmCancel: (b: BookingWithDetails) =>
      `You still have a question waiting: cancel ${bookingLine(b)}? Reply yes or no.`,
  },

  nothingToChoose: () => `There's nothing to choose right now. Tell me what you'd like, for example: ${EXAMPLE}.`,

  booked: (b: BookingWithDetails) => `Booked: ${bookingLine(b)}. Reply "change" or "cancel" anytime.`,

  changed: (b: BookingWithDetails, previous: BookingWithDetails) =>
    `Changed: ${bookingLine(b)} (was ${day(previous.startsAt)}, ${clock(previous.startsAt)}). Reply "change" or "cancel" anytime.`,

  noBookings: () => `You have no upcoming bookings. To book, try: ${EXAMPLE}.`,

  /** Not numbered: a number always answers the question that is waiting, never this list. */
  bookingList: (bookings: BookingWithDetails[]) =>
    `Your upcoming bookings:\n${bookings.map((b) => `- ${bookingLine(b)}`).join('\n')}`,

  chooseBooking: (purpose: 'cancel' | 'reschedule', bookings: BookingWithDetails[]) =>
    `Which booking would you like to ${purpose === 'cancel' ? 'cancel' : 'change'}?\n${numbered(bookings.map(bookingLine))}\nReply with a number.`,

  /** The list was shown just before; now the day or time to move to is known too. */
  chooseBookingToMove: (to: { date?: string; time?: string; window?: TimeWindow }) =>
    `Which booking would you like to move to ${moveTarget(to)}? Reply with a number.`,

  confirmCancel: (b: BookingWithDetails) => `Cancel ${bookingLine(b)}? Reply yes or no.`,

  confirmCancelAgain: (b: BookingWithDetails) =>
    `Please reply yes to cancel ${bookingLine(b)}, or no to keep it.`,

  confirmExpired: () =>
    `That question has expired, so nothing was cancelled. Send "cancel" again if you still want to cancel.`,

  cancelled: (b: BookingWithDetails) => `Cancelled: ${bookingLine(b)}.`,

  kept: (b: BookingWithDetails) => `OK, your booking stays: ${bookingLine(b)}.`,

  alreadyCancelled: () => `That booking was already cancelled.`,

  alreadyStarted: () => `That booking has already started, so it can't be changed or cancelled here.`,

  cannotChange: () => `That booking can no longer be changed.`,

  /** Sent when staff cancel a chat customer's booking on the diary page. */
  cancelledByShop: (b: BookingWithDetails) =>
    `Your booking for ${bookingLine(b)} was cancelled by the shop. Reply to book another time.`,

  /** Sent the day before an appointment by the reminder job. */
  dayBeforeReminder: (b: BookingWithDetails) =>
    `Reminder: you're booked for ${bookingLine(b)}, tomorrow. Reply "change" or "cancel" if your plans have changed.`,
};

export const T: Templates = templates;
