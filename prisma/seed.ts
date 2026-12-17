import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const BARBERS = ['Ali', 'Omar'];

const SERVICES = [
  { name: 'Haircut', durationMin: 30 },
  { name: 'Haircut + beard', durationMin: 60 },
];

// Idempotent: upsert by unique name, so running it again changes nothing
// (and re-applies durations if they were edited by hand).
async function main() {
  for (const name of BARBERS) {
    await prisma.barber.upsert({
      where: { name },
      update: {},
      create: { name },
    });
  }

  for (const { name, durationMin } of SERVICES) {
    await prisma.service.upsert({
      where: { name },
      update: { durationMin },
      create: { name, durationMin },
    });
  }

  const [barbers, services] = await Promise.all([
    prisma.barber.count(),
    prisma.service.count(),
  ]);
  console.log(`Seed: ${barbers} barbers, ${services} services.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
