import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // 단언이 하나도 없는 테스트는 통과로 치지 않는다(AC-1).
    expect: { requireAssertions: true },
  },
});
