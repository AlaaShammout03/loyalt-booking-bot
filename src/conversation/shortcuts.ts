import type { Intent } from '../understanding/intent';

/** A message handled by our own code, without calling the LLM. */
export type Shortcut =
  | { kind: 'start' }
  | { kind: 'help' }
  | { kind: 'yes' }
  | { kind: 'no' }
  | { kind: 'intent'; intent: Intent };

const CANCEL = new Set([
  'cancel',
  '/cancel',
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

/**
 * Lowercase, trim, single spaces, no trailing . ! ? (but a lone "?" stays),
 * and no "@botname" after a Telegram command ("/cancel@MyBot").
 */
export function normalize(text: string): string {
  let t = text.trim().toLowerCase().replace(/\s+/g, ' ');
  t = t.replace(/^(\/[a-z_]+)@\w+/, '$1');
  if (t !== '?') t = t.replace(/[.!?]+$/, '').trim();
  return t;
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
  if (/^\d{1,3}$/.test(t)) return { kind: 'intent', intent: { intent: 'choose_option', optionNumber: Number(t) } };
  if (CANCEL.has(t)) return { kind: 'intent', intent: { intent: 'cancel' } };
  if (CHANGE.has(t)) return { kind: 'intent', intent: { intent: 'reschedule' } };
  if (MY_BOOKINGS.has(t)) return { kind: 'intent', intent: { intent: 'my_bookings' } };
  if (HELP.has(t)) return { kind: 'help' };
  if (awaitingConfirm && YES.has(t)) return { kind: 'yes' };
  if (awaitingConfirm && NO.has(t)) return { kind: 'no' };
  return null;
}
