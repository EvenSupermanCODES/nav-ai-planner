import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const apiPort = Number(process.env.E2E_API_PORT || 4100);
const clientPort = Number(process.env.E2E_CLIENT_PORT || 5174);
const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
const clientBaseUrl = `http://127.0.0.1:${clientPort}`;

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  // Keep retries at 0 so the single-process E2E smoke suite never trips the 60 req/60s /api rate limit.
  retries: 0,
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: clientBaseUrl,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        headless: true,
      },
    },
  ],
  webServer: [
    {
      command: 'npx tsx src/index.ts',
      cwd: path.join(repoRoot, 'server'),
      port: apiPort,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        PORT: String(apiPort),
        NODE_ENV: 'development',
        CLIENT_ORIGIN: clientBaseUrl,
        MAPS_MODE: 'fixture',
        LLM_MODE: 'fixture',
        AI_TIMEOUT_MS: '10000',
        OPENAI_API_KEY: '',
        GOOGLE_MAPS_SERVER_KEY: '',
      },
    },
    {
      command: `npx vite --host 127.0.0.1 --port ${clientPort} --strictPort`,
      cwd: path.join(repoRoot, 'client'),
      url: clientBaseUrl,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        VITE_API_BASE_URL: apiBaseUrl,
        VITE_GOOGLE_MAPS_JS_KEY: '',
        VITE_GOOGLE_MAPS_API_KEY: '',
      },
    },
  ],
});
