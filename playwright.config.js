process.env.NO_PROXY = process.env.NO_PROXY || '127.0.0.1,localhost';
process.env.no_proxy = process.env.no_proxy || '127.0.0.1,localhost';

const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests',
  timeout: 45000,
  expect: {
    timeout: 10000
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:3199',
    headless: true,
    launchOptions: {
      executablePath: process.env.CHROMIUM_PATH || '/usr/sbin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--proxy-bypass-list=127.0.0.1,localhost']
    },
    viewport: { width: 1366, height: 860 },
    trace: 'retain-on-failure'
  },
  webServer: {
    command: 'node backend/server.js',
    url: 'http://127.0.0.1:3199/api/health',
    timeout: 30000,
    reuseExistingServer: false,
    env: {
      PORT: '3199',
      JWT_SECRET: 'smoke_test_jwt_secret_cambridge',
      ALLOW_TENANT_QUERY_OVERRIDE: '1',
      ALLOW_DEV_OTP: '1',
      DISABLE_CLOUDINARY_ATTACHMENTS: '1',
      DATABASE_URL: '',
      POSTGRES_URL: '',
      NEON_DATABASE_URL: '',
      PGLITE_DATA_DIR: ''
    }
  }
});
