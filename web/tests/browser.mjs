// Run only against npm run preview; never use production credentials.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const base = process.env.SBMS_UI_BASE_URL || 'http://127.0.0.1:3001';
const browser = await chromium.launch({ headless: true,
  ...(process.env.SBMS_CHROMIUM_EXECUTABLE ? { executablePath: process.env.SBMS_CHROMIUM_EXECUTABLE } : process.platform === 'win32' ? { channel: 'msedge' } : {}),
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' });
const page = await context.newPage();
const devtools = await context.newCDPSession(page);
await devtools.send('Network.enable');
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const output = new URL('../../build/web-review/', import.meta.url);
await mkdir(output, { recursive: true });
let alarmConnected = false;
const alarmSockets = new Set();
devtools.on('Network.webSocketCreated', event => {
  if (event.url.endsWith('/ws/alarms')) alarmSockets.add(event.requestId);
});
devtools.on('Network.webSocketHandshakeResponseReceived', event => {
  if (alarmSockets.has(event.requestId) && event.response.status === 101) alarmConnected = true;
});
async function noOverflow() {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Page overflow: ${page.url()}`);
}
async function login(email) {
  await page.goto(`${base}/admin-login`);
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill('Preview123!');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(url => url.pathname === '/admin');
}
try {
  await page.goto(`${base}/admin-login`);
  await page.getByRole('button', { name: 'Show password' }).click(); await expect(page.locator('#password')).toHaveAttribute('type', 'text');
  await page.getByRole('button', { name: 'Hide password' }).click();
  await page.getByLabel('Email address').fill('admin@preview.local');
  await page.getByLabel('Password', { exact: true }).fill('wrong-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('.error[role="alert"]')).toHaveText('Invalid email or password');
  await login('admin@preview.local');
  await page.getByText(/Last updated/).waitFor();
  assert.ok(await page.locator('.preview-banner').isVisible(), 'Browser tests require preview mode');
  const summary = await (await page.request.get(`${base}/admin/summary`)).json();
  const online = await page.locator('.metric-card').first().locator('strong').textContent();
  assert.equal(online, summary.devices.online.toLocaleString());
  await page.locator('#toolFilter').fill('firmware'); await expect(page.locator('.tool-group')).toHaveCount(1);
  await page.locator('#toolFilter').fill(''); await expect(page.locator('.tool-group')).toHaveCount(4); await noOverflow();
  await page.screenshot({ path: fileURLToPath(new URL('dashboard-desktop.png', output)), fullPage: true, animations: 'disabled' });
  await page.locator('.site-switcher select').waitFor();
  await page.goto(`${base}/premises`); await page.locator('.map-canvas canvas').first().waitFor(); await page.locator('.tree').waitFor(); await noOverflow();
  await page.screenshot({ path: fileURLToPath(new URL('premises.png', output)), animations: 'disabled' });
  await page.goto(`${base}/monitor`); await page.locator('.floor-stack').first().waitFor();
  await page.locator('.floor-stack-item').first().click(); await page.locator('.map-canvas canvas').first().waitFor(); await noOverflow();
  await page.screenshot({ path: fileURLToPath(new URL('monitor.png', output)), animations: 'disabled' });
  await page.goto(`${base}/devices/preview-sensor-1`); await page.getByText('Environment sensor 1', { exact: false }).first().waitFor(); await noOverflow();
  await page.goto(`${base}/gateway-monitor`); await page.locator('#workspaceSidebar').waitFor(); await noOverflow();
  await page.goto(`${base}/device-capabilities-manager?tab=enrollment`); await page.locator('[data-provisioning-panel]').waitFor(); await noOverflow();
  assert.deepEqual(errors, [], `Browser errors: ${errors.join('\n')}`);
  assert.ok(alarmConnected, 'Live alarm WebSocket completes the upstream handshake');
  console.log('Browser checks passed: login, dashboard counts/filter, management scripts, premises, monitor, device page.');
  console.log('Live alarm WebSocket handshake passed.');
} finally { await browser.close(); }
