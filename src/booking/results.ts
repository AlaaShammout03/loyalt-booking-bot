import type { Barber, Booking, Prisma, Service } from '@prisma/client';

/**
 * Options every booking function takes.
 *
 * `now` is injectable so tests (and callers) control time; it defaults to the
 * real clock. `db` runs the call inside the caller's transaction (the
 * conversation does this, so the booking and its state change commit
 * together); without it each call uses its own transaction.
 */
export interface ClockOptions {
  now?: Date;
  db?: Prisma.TransactionClient;
}

export type BookingWithDetails = Booking & { barber: Barber; service: Service };

export type Failure<R extends string> = { ok: false; reason: R };

export function fail<R extends string>(reason: R): Failure<R> {
  return { ok: false, reason };
}

export interface Slot {
  startsAt: Date;
  endsAt: Date;
  barberId: number;
  barberName: string;
}

export type GetFreeSlotsResult =
  | { ok: true; slots: Slot[] }
  | Failure<'invalid_date' | 'unknown_service'>;

export type CreateBookingFailure =
  | 'unknown_service'
  | 'unknown_barber'
  | 'in_past'
  | 'outside_hours'
  | 'off_grid'
  | 'slot_taken';

export type CreateBookingResult =
  | { ok: true; booking: BookingWithDetails }
  | Failure<CreateBookingFailure>;

export type CancelBookingResult =
  | { ok: true; booking: BookingWithDetails }
  | Failure<'not_found' | 'already_cancelled'>;

export type RescheduleBookingFailure =
  | 'not_found'
  | 'not_active'
  | 'already_started'
  | 'in_past'
  | 'outside_hours'
  | 'off_grid'
  | 'slot_taken';

export type RescheduleBookingResult =
  | { ok: true; booking: BookingWithDetails; previous: BookingWithDetails }
  | Failure<RescheduleBookingFailure>;
