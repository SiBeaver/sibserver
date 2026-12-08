import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/gap.test.ts', 'tests/mcp-slim.test.ts', 'tests/mcp-http.test.ts', 'tests/events.test.ts', 'tests/claims.test.ts', 'tests/knowledge-trail-api.test.ts', 'tests/workflow.test.ts', 'tests/health.test.ts', 'tests/context-pack.test.ts', 'tests/why-status.test.ts', 'tests/claim-freshness.test.ts'],
    // 测试共享远端 PG 库 sibeaver_test——串行执行避免 truncate 冲突
    fileParallelism: false,
  },
});
