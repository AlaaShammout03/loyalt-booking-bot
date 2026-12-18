import type { Intent } from '../understanding/intent';

/** A message handled by our own code, without calling the LLM. */
export type Shortcut =
  | { kind: 'start' }
  | { kind: 'greeting' }
  /** "cancel" on its own: starts over if a choice is pending, else cancels a booking. */
  | { kind: 'plain_cancel' }
  | { kind: 'help' }
  | { kind: 'yes' }
  | { kind: 'no' }
  | { kind: 'intent'; intent: Intent };

const PLAIN_CANCEL = new Set(['cancel', '/cancel']);
const CANCEL = new Set([
  'cancel it',
  'cancel booking',
  'cancel my booking',
  'cancel appointment',
  'cancel my appointment',
]);
const CHANGE = new Set([
  'change',
  '/change',
  'reschedule',
  '/reschedule',
  'change booking',
  'change my booking',
  'reschedule my booking',
  'move my booking',
]);
const MY_BOOKINGS = new Set([
  'my bookings',
  '/bookings',
  'bookings',
  'my booking',
  'my appointments',
  'my appointment',
]);
const HELP = new Set(['help', '/help', '?']);
const YES = new Set(['yes', 'y', 'yeah', 'yep', 'ok', 'okay', 'sure', 'confirm']);
const NO = new Set(['no', 'n', 'nope', 'keep', 'keep it']);

/** Greetings only: nothing here may also be an answer to a question (so no "good evening"). */
const GREETINGS = [
  /^(hi+|hey+|hel+o+|hiya)( there)?$/,
  /^(as+[- ]?)?sala+m+u?( ?(alaikum|alaykum|aleikum))?$/, // salam, salaam, assalamu alaikum
  /^marhaba+$/,
  /^(مرحبا+|اهلا|أهلا|هلا|سلام|السلام عليكم|سلام عليكم)$/,
];

/**
 * Lowercase, trim, single spaces, no Arabic short vowels, no trailing
 * punctuation (but a lone "?" stays), and no "@botname" after a Telegram
 * command ("/cancel@MyBot").
 */
export function normalize(text: string): string {
  let t = text
    .trim()
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, '') // Arabic short vowels and tatweel: مرحباً -> مرحبا
    .replace(/\s+/g, ' ');
  t = t.replace(/^(\/[a-z_]+)@\w+/, '$1');
  if (t !== '?') t = t.replace(/[.!?؟,،]+$/, '').trim();
  return t;
}

/** Just a time: "6pm", "at 6", "18:30". Whatever the LLM makes of it, it answers the offers. */
export function isOnlyATime(text: string): boolean {
  return /^(at )?\d{1,2}([:.]\d{2})? ?([ap]\.?m)?$/.test(normalize(text));
}

/**
 * Does the customer themselves say they mean a booking ("book at 6pm", "move
 * my booking"), rather than only naming a day or time? The LLM sees one
 * message without the question before it, so it may well read "Saturday at
 * 6pm" as a new booking when it answers "when would you like to move it?".
 */
export function mentionsBooking(text: string): boolean {
  return /\b(book(ings?)?|appointments?)\b/.test(normalize(text));
}

/**
 * Simple commands that need no LLM: they are faster, can't be misread, and
 * save LLM quota. Only exact matches (after normalizing) count, so
 * "change to Saturday 7pm" still goes to the LLM.
 *
 * Yes/no count only while a cancel confirmation is pending; otherwise "ok"
 * or "no" goes to the LLM like any other message.
 */
export function matchShortcut(text: string, awaitingConfirm: boolean): Shortcut | null {
  const t = normalize(text);

  if (t === '/start' || t.startsWith('/start ')) return { kind: 'start' };
  if (GREETINGS.some((re) => re.test(t))) return { kind: 'greeting' };
  if (/^\d{1,3}$/.test(t)) return { kind: 'intent', intent: { intent: 'choose_option', optionNumber: Number(t) } };
  if (PLAIN_CANCEL.has(t)) return { kind: 'plain_cancel' };
  if (CANCEL.has(t)) return { kind: 'intent', intent: { intent: 'cancel' } };
  if (CHANGE.has(t)) return { kind: 'intent', intent: { intent: 'reschedule' } };
  if (MY_BOOKINGS.has(t)) return { kind: 'intent', intent: { intent: 'my_bookings' } };
  if (HELP.has(t)) return { kind: 'help' };
  if (awaitingConfirm && YES.has(t)) return { kind: 'yes' };
  if (awaitingConfirm && NO.has(t)) return { kind: 'no' };
  return null;
}
