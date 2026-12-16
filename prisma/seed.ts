import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  // Step 2 adds the 2 barbers and 2 services here.
  await prisma.$queryRaw`SELECT 1`;
  console.log('Seed: connected, nothing to seed yet.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
