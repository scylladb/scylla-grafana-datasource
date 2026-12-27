import { defineConfig, devices } from '@playwright/test';

// Run with `npm run e2e`: tests/e2e/run.sh starts the Grafana and ScyllaDB these tests need.
export default defineConfig({
  testDir: './tests/e2e',
  outputDir: './e2e-results',
  forbidOnly: !!process.env.CI,
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://localhost:${process.env.E2E_PORT || 13000}`,
    trace: 'retain-on-failure',
  },
});
