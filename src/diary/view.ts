import type { Barber, Customer, Service } from '@prisma/client';
import type { BookingWithDetails } from '../booking/results';
import { CLOSE_HOUR, OPEN_HOUR, SLOT_MINUTES, parseShopDate, toShopTime } from '../booking/time';
import { clock } from '../conversation/templates';

/*
 * The staff diary page. Pure functions only: the route loads the data and
 * this turns it into HTML.
 */

// ---------------------------------------------------------------------------
// Escaping

/** HTML that is already safe to put in a page as it is. */
export class SafeHtml {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

type HtmlValue = string | number | SafeHtml | null | undefined | false | HtmlValue[];

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function render(value: HtmlValue): string {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  return escapeHtml(String(value));
}

/**
 * Tagged template that escapes every interpolated value, unless it is itself
 * the result of `html` (SafeHtml). Arrays are joined; null, undefined and
 * false render as nothing.
 */
export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = strings[0];
  values.forEach((value, i) => {
    out += render(value) + strings[i + 1];
  });
  return new SafeHtml(out);
}

// ---------------------------------------------------------------------------
// Grid

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Row start times: '10:00', '10:30', ... '21:30'. Also the add form's time options. */
export const GRID_TIMES: readonly string[] = (() => {
  const times: string[] = [];
  for (let m = OPEN_HOUR * 60; m < CLOSE_HOUR * 60; m += SLOT_MINUTES) {
    times.push(`${pad(Math.floor(m / 60))}:${pad(m % 60)}`);
  }
  return times;
})();

export type DiaryBooking = BookingWithDetails & { customer: Customer };

export type GridCell =
  | { kind: 'empty'; barberId: number }
  /** Under a booking that started in an earlier row: no <td> is drawn. */
  | { kind: 'covered'; barberId: number }
  | { kind: 'booking'; barberId: number; booking: DiaryBooking; rowspan: number };

export interface GridRow {
  time: string;
  cells: GridCell[];
}

/**
 * Lays out one day's bookings: a row every 30 minutes, a column per barber.
 * A booking sits in the row it starts in and spans one row per half hour.
 */
export function buildGrid(barbers: Barber[], bookings: DiaryBooking[]): GridRow[] {
  const columns = new Map<number, (GridCell | undefined)[]>(
    barbers.map((b) => [b.id, new Array<GridCell | undefined>(GRID_TIMES.length)]),
  );

  for (const booking of bookings) {
    const column = columns.get(booking.barberId);
    if (!column) continue;
    const start = toShopTime(booking.startsAt);
    const row = Math.floor((start.hour * 60 + start.minute - OPEN_HOUR * 60) / SLOT_MINUTES);
    if (row < 0 || row >= GRID_TIMES.length || column[row]) continue;

    const minutes = (booking.endsAt.getTime() - booking.startsAt.getTime()) / 60_000;
    const rowspan = Math.max(1, Math.min(Math.ceil(minutes / SLOT_MINUTES), GRID_TIMES.length - row));
    column[row] = { kind: 'booking', barberId: booking.barberId, booking, rowspan };
    for (let r = row + 1; r < row + rowspan; r++) {
      column[r] = { kind: 'covered', barberId: booking.barberId };
    }
  }

  return GRID_TIMES.map((time, i) => ({
    time,
    cells: barbers.map((b) => columns.get(b.id)![i] ?? { kind: 'empty', barberId: b.id }),
  }));
}

// ---------------------------------------------------------------------------
// Messages shown after a form redirects back

const HOURS = `${pad(OPEN_HOUR)}:00–${pad(CLOSE_HOUR)}:00`;

/** Every error code a diary form can redirect with, and what staff see. */
export const ERROR_TEXT = {
  slot_taken: 'That time is taken for this barber. Pick another time or barber.',
  outside_hours: `Outside opening hours: the shop is open ${HOURS}, and the service has to finish by ${pad(CLOSE_HOUR)}:00.`,
  in_past: 'That time has already passed.',
  off_grid: 'Times are on the hour or half hour.',
  unknown_barber: 'Pick a barber.',
  unknown_service: 'Pick a service.',
  name_required: "Enter the customer's name.",
  name_too_long: 'Keep the name to 80 characters or fewer.',
  bad_time: 'Pick a time from the list.',
  bad_date: "That day isn't valid.",
  already_started: "That booking has already started, so it can't be cancelled.",
  not_found: 'That booking no longer exists.',
  already_cancelled: 'That booking was already cancelled.',
} as const;

export type DiaryError = keyof typeof ERROR_TEXT;

export const NOTICE_TEXT = {
  added: 'Booking added.',
  cancelled: 'Booking cancelled.',
  cancelled_notified: 'Booking cancelled. The customer was told on Telegram.',
  cancelled_not_notified: "Booking cancelled, but the customer couldn't be messaged on Telegram. Please call them.",
} as const;

export type DiaryNotice = keyof typeof NOTICE_TEXT;

/** The text for a code from the URL, or undefined for anything unknown. */
function lookup<T extends Record<string, string>>(table: T, code: string | undefined): string | undefined {
  return code !== undefined && Object.hasOwn(table, code) ? table[code] : undefined;
}

// ---------------------------------------------------------------------------
// Page

export interface DiaryForm {
  barberId?: string;
  serviceId?: string;
  time?: string;
  name?: string;
}

export interface DiaryPage {
  /** The day shown, 'YYYY-MM-DD' (shop-local). */
  date: string;
  /** Today, shop-local. */
  today: string;
  now: Date;
  barbers: Barber[];
  services: Service[];
  /** Confirmed bookings on `date`. */
  bookings: DiaryBooking[];
  notice?: string;
  error?: string;
  /** Values to put back in the add form after an error. */
  form?: DiaryForm;
}

export function diaryUrl(date: string): string {
  return `/diary?date=${date}`;
}

function bookingCell(cell: Extract<GridCell, { kind: 'booking' }>, now: Date): SafeHtml {
  const b = cell.booking;
  const who = b.customer.name || 'Customer';
  const started = b.startsAt.getTime() <= now.getTime();
  const source = b.source === 'STAFF' ? 'staff' : 'chat';
  return html`<td class="booking source-${source}" rowspan="${cell.rowspan}" data-barber-id="${cell.barberId}" data-booking-id="${b.id}">
        <div class="card">
          <div class="who">${who}</div>
          <div class="what">${b.service.name} · ${clock(b.startsAt)}–${clock(b.endsAt)} <span class="tag">${source === 'staff' ? 'walk-in' : 'Telegram'}</span></div>
          ${
            !started &&
            html`<form method="post" action="/diary/bookings/${b.id}/cancel" data-confirm="${`Cancel ${b.service.name} for ${who} at ${clock(b.startsAt)}?`}">
            <button type="submit" class="cancel">Cancel</button>
          </form>`
          }
        </div>
      </td>`;
}

function gridTable(page: DiaryPage): SafeHtml {
  const rows = buildGrid(page.barbers, page.bookings);
  return html`<table class="diary">
    <thead>
      <tr><th class="time" scope="col"><span class="sr">Time</span></th>${page.barbers.map(
        (b) => html`<th scope="col" data-barber-id="${b.id}">${b.name}</th>`,
      )}</tr>
    </thead>
    <tbody>
      ${rows.map(
        (row) => html`<tr data-time="${row.time}" class="${row.time.endsWith(':00') ? 'hour' : 'half'}">
      <th class="time" scope="row">${row.time}</th>
      ${row.cells.map((cell) => {
        if (cell.kind === 'covered') return null;
        if (cell.kind === 'empty') return html`<td class="empty" data-barber-id="${cell.barberId}"></td>`;
        return bookingCell(cell, page.now);
      })}
    </tr>`,
      )}
    </tbody>
  </table>`;
}

function addForm(page: DiaryPage): SafeHtml {
  if (page.date < page.today) {
    return html`<p class="muted">This day has passed, so no bookings can be added.</p>`;
  }
  const form = page.form ?? {};
  const option = (value: string, label: string, chosen: string | undefined) =>
    html`<option value="${value}"${value === chosen ? html` selected` : ''}>${label}</option>`;

  return html`<form method="post" action="/diary/bookings" id="add-form" class="add">
    <input type="hidden" name="date" value="${page.date}">
    <label>Barber
      <select name="barberId">${page.barbers.map((b) => option(String(b.id), b.name, form.barberId))}</select>
    </label>
    <label>Service
      <select name="serviceId">${page.services.map((s) =>
        option(String(s.id), `${s.name} (${s.durationMin} min)`, form.serviceId),
      )}</select>
    </label>
    <label>Time
      <select name="time">${GRID_TIMES.map((t) => option(t, t, form.time))}</select>
    </label>
    <label class="grow">Customer name
      <input id="customer-name" name="name" value="${form.name ?? ''}" maxlength="80" required autocomplete="off" placeholder="Walk-in customer">
    </label>
    <button type="submit">Add booking</button>
  </form>`;
}

const STYLE = `
  :root { --line: #e3e5e8; --muted: #6b7280; --chat: #e8f1fd; --chat-edge: #3b82f6; --staff: #fdf3e3; --staff-edge: #d97706; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #1f2937; background: #f7f7f8; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 20px 16px 40px; }
  header { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px 16px; margin-bottom: 14px; }
  h1 { font-size: 1.4rem; margin: 0; }
  h1 small { font-weight: 400; color: var(--muted); font-size: .95rem; margin-left: 6px; }
  nav { display: flex; gap: 6px; }
  nav a { text-decoration: none; color: #1f2937; background: #fff; border: 1px solid var(--line); border-radius: 6px; padding: 5px 11px; }
  nav a:hover { border-color: #9ca3af; }
  nav a.current { background: #1f2937; color: #fff; border-color: #1f2937; }
  .banner { border-radius: 8px; padding: 10px 14px; margin-bottom: 14px; }
  .banner.error { background: #fdecec; color: #9b1c1c; border: 1px solid #f5c2c2; }
  .banner.notice { background: #e9f7ef; color: #14532d; border: 1px solid #bfe5cc; }
  form.add { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; background: #fff; border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin-bottom: 16px; }
  form.add label { display: flex; flex-direction: column; font-size: .8rem; color: var(--muted); gap: 3px; }
  form.add label.grow { flex: 1; min-width: 160px; }
  form.add select, form.add input { font: inherit; color: #1f2937; padding: 6px 8px; border: 1px solid #d1d5db; border-radius: 6px; background: #fff; }
  form.add button { font: inherit; padding: 7px 14px; border: 0; border-radius: 6px; background: #1f2937; color: #fff; cursor: pointer; }
  table.diary { width: 100%; border-collapse: collapse; table-layout: fixed; background: #fff; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  table.diary thead th { padding: 9px 8px; text-align: left; font-size: .95rem; border-bottom: 1px solid var(--line); background: #fafafa; }
  table.diary th.time { width: 64px; text-align: right; padding-right: 10px; font-weight: 400; color: var(--muted); font-size: .8rem; vertical-align: top; }
  table.diary tbody tr { height: 50px; }
  table.diary tbody tr.hour td.empty, table.diary tbody tr.hour th { border-top: 1px solid var(--line); }
  table.diary tbody tr.half td.empty, table.diary tbody tr.half th { border-top: 1px dashed #f0f1f3; }
  table.diary td { padding: 2px 4px; vertical-align: top; border-left: 1px solid var(--line); }
  td.booking { position: relative; border-top: 1px solid var(--line); }
  td.booking .card { position: absolute; inset: 3px 5px; overflow: hidden; border-radius: 6px; padding: 3px 8px; line-height: 1.3; border-left: 4px solid; }
  td.source-chat .card { background: var(--chat); border-color: var(--chat-edge); }
  td.source-staff .card { background: var(--staff); border-color: var(--staff-edge); }
  .who { font-weight: 600; padding-right: 60px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .what { font-size: .8rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tag { color: var(--muted); }
  td.booking form { position: absolute; top: 3px; right: 6px; margin: 0; }
  button.cancel { font: inherit; font-size: .75rem; padding: 2px 8px; border: 1px solid #d1d5db; border-radius: 5px; background: #fff; color: #9b1c1c; cursor: pointer; }
  button.cancel:hover { border-color: #9b1c1c; }
  .muted, footer { color: var(--muted); font-size: .85rem; }
  footer { margin-top: 12px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
`;

/*
 * Static: it reads the refresh URL from the page, so nothing is interpolated
 * into script. The refresh skips a turn while someone is filling in the add
 * form, so their typing isn't wiped.
 */
const SCRIPT = `
  document.addEventListener('submit', function (e) {
    var message = e.target.getAttribute('data-confirm');
    if (message && !window.confirm(message)) e.preventDefault();
  });
  (function () {
    var form = document.getElementById('add-form');
    var name = document.getElementById('customer-name');
    setInterval(function () {
      if (form && (form.contains(document.activeElement) || (name && name.value.trim() !== ''))) return;
      location.replace(document.body.getAttribute('data-refresh'));
    }, 30000);
  })();
`;

export function renderDiary(page: DiaryPage): string {
  const day = parseShopDate(page.date)!;
  const prev = day.minus({ days: 1 }).toISODate()!;
  const next = day.plus({ days: 1 }).toISODate()!;
  const self = diaryUrl(page.date);
  const error = lookup(ERROR_TEXT, page.error);
  const notice = lookup(NOTICE_TEXT, page.notice);
  const relative = page.date === page.today ? 'Today' : page.date < page.today ? 'Past day' : '';

  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Diary · ${day.toFormat('ccc d LLL')}</title>
  <noscript><meta http-equiv="refresh" content="${`30; url=${self}`}"></noscript>
  <style>${new SafeHtml(STYLE)}</style>
</head>
<body data-refresh="${self}">
  <div class="wrap">
    <header>
      <h1>${day.toFormat('cccc d LLLL yyyy')}${relative && html`<small>${relative}</small>`}</h1>
      <nav>
        <a href="${diaryUrl(prev)}">← Previous day</a>
        <a href="/diary"${page.date === page.today ? html` class="current"` : ''}>Today</a>
        <a href="${diaryUrl(next)}">Next day →</a>
      </nav>
    </header>
    ${error && html`<div class="banner error" role="alert">${error}</div>`}
    ${notice && html`<div class="banner notice" role="status">${notice}</div>`}
    ${addForm(page)}
    ${gridTable(page)}
    <footer>${page.bookings.length} booking${page.bookings.length === 1 ? '' : 's'} · updates every 30 seconds</footer>
  </div>
  <script>${new SafeHtml(SCRIPT)}</script>
</body>
</html>
`.value;
}
