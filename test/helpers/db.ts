import { DateTime } from 'luxon';
import { SHOP_TZ } from '../../src/booking';
import { prisma } from '../../src/db';

/** Empties every table and resets ids. Call before each test. */
export async function resetDb(): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE "Booking", "ConversationState", "Message", "Customer", "Barber", "Service" RESTART IDENTITY CASCADE',
  );
}

/** Two barbers, two services, two customers: the same shape as the real seed. */
export async function seedFixtures() {
  const ali = await prisma.barber.create({ data: { name: 'Ali' } });
  const omar = await prisma.barber.create({ data: { name: 'Omar' } });
  const haircut = await prisma.service.create({ data: { name: 'Haircut', durationMin: 30 } });
  const haircutBeard = await prisma.service.create({
    data: { name: 'Haircut + beard', durationMin: 60 },
  });
  const customer = await prisma.customer.create({
    data: { channel: 'telegram', externalId: '1001', name: 'Sara' },
  });
  const otherCustomer = await prisma.customer.create({
    data: { channel: 'telegram', externalId: '1002', name: 'Yousef' },
  });
  return { ali, omar, haircut, haircutBeard, customer, otherCustomer };
}

export type Fixtures = Awaited<ReturnType<typeof seedFixtures>>;

/** Shop-local wall-clock time ('2027-03-10T10:00') to a UTC instant. */
export function dubai(localIso: string): Date {
  const dt = DateTime.fromISO(localIso, { zone: SHOP_TZ });
  if (!dt.isValid) throw new Error(`bad test time: ${localIso}`);
  return dt.toJSDate();
}

/** The day most tests book on, and a fixed "now" the day before it. */
export const DAY = '2027-03-10';
export const at = (hhmm: string) => dubai(`${DAY}T${hhmm}`);
export const NOW = dubai('2027-03-09T12:00');
