import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const webRoot = fileURLToPath(new URL('../', import.meta.url));

const expectedAppPages = [
  'app/page.tsx',
  'app/login/page.tsx',
  'app/admin/page.tsx',
  'app/admin/alarms/page.tsx',
  'app/admin/audit-log/page.tsx',
  'app/admin/ble-bridges/page.tsx',
  'app/admin/provision-options/page.tsx',
  'app/alarm-settings-page/page.tsx',
  'app/dashboards/page.tsx',
  'app/device-capabilities-manager/page.tsx',
  'app/firmware-module-manager/page.tsx',
  'app/gateway-monitor/page.tsx',
  'app/monitor/page.tsx',
  'app/premises/page.tsx',
  'app/sensor-catalog-manager/page.tsx',
  'app/sensor-profile-editor/page.tsx',
  'app/sensor-profile-editor/advanced/page.tsx',
  'app/sensor-profile-manager/page.tsx',
  'app/sites/[site_id]/assets/[asset_id]/page.tsx',
  'app/sites/[site_id]/buildings/[building_id]/page.tsx',
  'app/sites/[site_id]/devices/[device_id]/page.tsx',
];

const expectedApiRoutes = [
  'app/api/v3/[...path]/route.ts',
  'app/oauth/login/route.ts',
  'app/oauth/callback/route.ts',
  'app/oauth/logout/route.ts',
];

const retiredAppPages = [
  'admin-login',
  'client-login',
  'client-portal',
  'admin/client-access',
  'admin/gateway-placement',
  'admin/setup',
  'building-overview',
  'floor-editor',
  'floor-live-view',
  'floorplan-editor',
  'node-placement-editor',
  'site-map-editor',
  'assets',
  'buildings',
  'devices',
];

test('retired placement, client, room and legacy top-level pages are gone', () => {
  for (const page of retiredAppPages) assert.equal(existsSync(path.join(webRoot, 'app', page)), false, page);
});

for (const pagePath of expectedAppPages) {
  test(`App Router React page exists: ${pagePath}`, () => {
    const fullPath = path.join(webRoot, pagePath);
    assert.ok(existsSync(fullPath), `Missing ${pagePath}`);
    const source = readFileSync(fullPath, 'utf8');
    assert.match(source, /export (default|\{\s*default\s*\})/);
  });
}

for (const routePath of expectedApiRoutes) {
  test(`API / OAuth route handler exists: ${routePath}`, () => {
    const fullPath = path.join(webRoot, routePath);
    assert.ok(existsSync(fullPath), `Missing ${routePath}`);
  });
}

test('legacy templates, SQLite, API keys and WebSocket server are removed', () => {
  assert.equal(existsSync(path.join(webRoot, 'legacy')), false, 'web/legacy directory should be removed');
  assert.equal(existsSync(path.join(webRoot, 'lib', 'legacy.ts')), false, 'web/lib/legacy.ts should be removed');
  const pkg = JSON.parse(readFileSync(path.join(webRoot, 'package.json'), 'utf8'));
  assert.equal('nunjucks' in (pkg.dependencies || {}), false, 'nunjucks dependency should be removed');
  assert.equal('ws' in (pkg.dependencies || {}), false, 'ws dependency should be removed (SSE is used)');
  assert.equal('redis' in (pkg.dependencies || {}), false, 'redis should not be used by the app');
  const proxyRoute = readFileSync(path.join(webRoot, 'app', 'api', 'v3', '[...path]', 'route.ts'), 'utf8');
  assert.match(proxyRoute, /handleApi/);
});
