import { defineConfig } from 'vitest/config';

// `npm run test:db`가 쓴다(DATABASE_URL이 있을 때만). 시험마다 scratch 데이터베이스를 만든다.
export default defineConfig({
  test: {
    include: ['test-db/**/*.test.ts'],
    environment: 'node',
    expect: { requireAssertions: true },
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
