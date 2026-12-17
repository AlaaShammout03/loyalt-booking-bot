import type { Barber, Booking, Service } from '@prisma/client';

/** "Now" is injectable so tests (and callers) control time. Defaults to the real clock. */
export interface ClockOptions {
  now?: Date;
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
