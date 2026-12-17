import 'dotenv/config';
import { defineConfig } from 'vitest/config';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error('TEST_DATABASE_URL is not set (see .env.example)');
}

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // All test files share one database and wipe it between tests, so run
    // files one at a time. (Concurrency inside a test, e.g. the race test, is fine.)
    fileParallelism: false,
    // Tests always run against the test database, never the dev one.
    env: { DATABASE_URL: testDatabaseUrl },
  },
});
