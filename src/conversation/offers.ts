import type { Slot } from '../booking/results';

/** How many numbered options one offer shows. */
export const MAX_OFFERS = 3;

export interface PickedOffers {
  slots: Slot[];
  /** A time was asked for and it is among the offers (always first). */
  requestedFree: boolean;
}

/** The free slots that start nearest to [from, to), a part of day that is itself full. */
export function pickNearWindow(free: Slot[], from: Date, to: Date): Slot[] {
  const start = (s: Slot) => s.startsAt.getTime();
  const distance = (s: Slot) => Math.max(from.getTime() - start(s), start(s) - to.getTime());
  return [...free].sort((a, b) => distance(a) - distance(b) || start(a) - start(b)).slice(0, MAX_OFFERS);
}

/**
 * Chooses which free slots to offer.
 *
 * With a requested start: that slot first if it is free, then the nearest
 * other free slots (on equal distance, the earlier one first). If the
 * requested start is taken, closed or off the grid, the nearest ones only.
 * Without one: the earliest free slots (the caller has already narrowed
 * them to a window if one was asked for).
 */
export function pickOffers(free: Slot[], requested?: Date): PickedOffers {
  if (!requested) return { slots: free.slice(0, MAX_OFFERS), requestedFree: false };

  const target = requested.getTime();
  const exact = free.find((s) => s.startsAt.getTime() === target);
  const others = free
    .filter((s) => s !== exact)
    .map((slot) => ({ slot, distance: Math.abs(slot.startsAt.getTime() - target) }))
    .sort((a, b) => a.distance - b.distance || a.slot.startsAt.getTime() - b.slot.startsAt.getTime())
    .map((x) => x.slot);

  const slots = (exact ? [exact, ...others] : others).slice(0, MAX_OFFERS);
  return { slots, requestedFree: exact !== undefined };
}
