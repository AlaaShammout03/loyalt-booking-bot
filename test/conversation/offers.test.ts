import { describe, expect, it } from 'vitest';
import type { Slot } from '../../src/booking';
import { pickOffers } from '../../src/conversation/offers';
import { normalizeTime } from '../../src/conversation/time';
import { at } from '../helpers/db';

const slot = (hhmm: string): Slot => ({ startsAt: at(hhmm), endsAt: at(hhmm), barberId: 1, barberName: 'Ali' });
const starts = (slots: Slot[]) => slots.map((s) => s.startsAt);

describe('normalizeTime: "6" means 18:00', () => {
  it.each([
    ['06:00', '18:00'],
    ['01:00', '13:00'],
    ['09:30', '21:30'],
    ['10:00', '10:00'],
    ['12:00', '12:00'],
    ['18:00', '18:00'],
    ['00:00', '00:00'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeTime(input)).toBe(expected);
  });

  it.each([
    ['09:00', 'am', '09:00'],
    ['06:00', 'pm', '18:00'],
    ['18:00', 'pm', '18:00'],
    ['10:00', 'am', '10:00'],
    ['10:00', 'pm', '22:00'],
    ['12:00', 'pm', '12:00'],
  ] as const)('%s said as %s -> %s', (input, ampm, expected) => {
    expect(normalizeTime(input, ampm)).toBe(expected);
  });

  it('no time stays no time', () => {
    expect(normalizeTime(undefined)).toBeUndefined();
  });
});

describe('pickOffers', () => {
  const free = ['10:00', '10:30', '11:00', '17:00', '17:30', '18:00', '18:30', '19:00'].map(slot);

  it('the requested time first, then the nearest two, earlier first on a tie', () => {
    const picked = pickOffers(free, at('18:00'));
    expect(picked.requestedFree).toBe(true);
    expect(starts(picked.slots)).toEqual([at('18:00'), at('17:30'), at('18:30')]);
  });

  it('a taken requested time gives the three nearest', () => {
    const picked = pickOffers(free, at('12:00'));
    expect(picked.requestedFree).toBe(false);
    expect(starts(picked.slots)).toEqual([at('11:00'), at('10:30'), at('10:00')]);
  });

  it('a time outside opening hours gives the nearest ones', () => {
    expect(starts(pickOffers(free, at('23:00')).slots)).toEqual([at('19:00'), at('18:30'), at('18:00')]);
  });

  it('no requested time gives the earliest three', () => {
    expect(starts(pickOffers(free).slots)).toEqual([at('10:00'), at('10:30'), at('11:00')]);
  });

  it('fewer free slots than three gives what there is', () => {
    expect(pickOffers([slot('21:30')], at('18:00')).slots).toHaveLength(1);
    expect(pickOffers([], at('18:00')).slots).toEqual([]);
  });
});
