/* Run against tools/preview_dashboard.py, with Playwright installed separately.
 * Optional: SBMS_UI_BASE_URL, SBMS_PLAYWRIGHT_MODULE, SBMS_CHROMIUM_EXECUTABLE.
 * Only preview accounts are used; portfolio data is never changed.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require(process.env.SBMS_PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.SBMS_UI_BASE_URL || 'http://127.0.0.1:8001';
const output = path.resolve('build/ui-review');

async function run() {
    await fs.mkdir(output, { recursive: true });
    const browser = await chromium.launch({
        headless: true,
        ...(process.env.SBMS_CHROMIUM_EXECUTABLE ? { executablePath: process.env.SBMS_CHROMIUM_EXECUTABLE } : {})
    });
    const errors = [];
    let checks = 0;
    const check = (condition, message) => { assert.ok(condition, message); checks++; };
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    const text = selector => page.locator(selector).textContent();
    let alarmSocket;
    const alarmConnected = new Promise(resolve => page.routeWebSocket('**/ws/alarms', socket => { alarmSocket = socket; resolve(); }));
    async function screenshot(name) {
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true, animations: 'disabled' });
    }
    async function noOverflow() {
        check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Page overflow: ${page.url()}`);
    }
    async function refreshUntil(predicate) {
        await page.locator('#refreshSummary').click();
        await page.waitForFunction(predicate);
    }
    async function login(email, portal = 'admin') {
        await page.goto(`${base}/${portal}-login`);
        await page.locator('#email').fill(email);
        await page.locator('#password').fill('Preview123!');
        await page.locator('#loginButton').click();
        await page.waitForURL(url => url.pathname === (portal === 'admin' ? '/admin' : '/client-portal'));
    }
    try {
        await page.goto(base);
        check(await page.getByRole('link', { name: 'Admin portal' }).count() === 1, 'Portal picker offers admin access');
        await noOverflow(); await screenshot('portal-picker');
        await page.goto(`${base}/admin-login`);
        await page.locator('#password').fill('Preview123!');
        await page.locator('#togglePassword').click();
        check(await page.locator('#password').getAttribute('type') === 'text', 'Password visibility works');
        check(await page.locator('#togglePassword').getAttribute('aria-pressed') === 'true', 'Password visibility is announced');
        await page.locator('#togglePassword').click();
        await page.locator('#email').fill('admin@preview.local');
        await page.locator('#password').fill('wrong-password');
        await page.locator('#password').press('Enter');
        await page.locator('#errorBox:not([hidden])').waitFor();
        check(await page.locator('#loginButton').isEnabled(), 'Failed sign-in can be retried');
        await screenshot('sign-in');
        await login('admin@preview.local');
        await page.locator('#systemStateText').getByText('Data synced').waitFor({ state: 'attached' });
        check(await page.locator('.preview-banner').isVisible(), 'Browser checks are using the preview workspace');
        const summary = await (await page.request.get(`${base}/admin/summary`)).json();
        check(await text('#sumDevicesOnline') === String(summary.devices.online), 'Dashboard reflects backend device counts');
        check((await text('#deviceHealth')).includes('online'), 'Connectivity is not mislabeled as health');
        check(await page.locator('nav [aria-current="page"]').count() === 1, 'Current navigation is announced');
        await alarmConnected;
        alarmSocket.send(JSON.stringify({ type: 'ALARM', device_name: 'Browser check sensor', rule: 'High temperature' }));
        await page.locator('.sb-toast').waitFor();
        check(await page.locator('.sb-toast').getAttribute('role') === 'alert', 'Real-time alarm notifications are announced');
        check(await page.getByRole('link', { name: 'Review alarms', exact: true }).last().getAttribute('href') === '/admin/alarms', 'Real-time notification links to alarm review');
        await page.getByRole('button', { name: 'Dismiss alarm notification' }).click();
        await page.locator('.sb-toast').waitFor({ state: 'detached' });
        await page.getByRole('button', { name: 'Open page guide' }).click();
        check(await page.getByRole('dialog', { name: 'Page guide' }).isVisible(), 'Contextual page guide remains available');
        await page.keyboard.press('Escape');
        check(await page.getByRole('button', { name: 'Open page guide' }).evaluate(el => el === document.activeElement), 'Page guide restores focus after closing');
        await noOverflow(); await screenshot('dashboard-desktop');

        await page.locator('#toolFilter').fill('decoder-not-a-tool');
        check(await page.locator('.tool-group:visible').count() === 0, 'Unmatched tools are hidden');
        check((await text('#toolFilterStatus')).includes('No matching'), 'Tool filter has a useful empty state');
        await page.locator('#clearToolFilter').click();
        check(await page.locator('.tool-group:visible').count() === 3, 'Clearing restores all groups');
        check(await page.locator('#toolFilter').evaluate(el => el === document.activeElement), 'Clear restores search focus');
        await page.locator('#toolFilter').fill('firmware');
        check(await page.locator('#toolGroups > article:visible').count() === 1, 'Category terms filter tools');
        await page.locator('#clearToolFilter').click();

        await page.getByRole('button', { name: 'Search workspace' }).click();
        check(await page.locator('#workspaceSearchInput').evaluate(el => el === document.activeElement), 'Search receives focus');
        await page.locator('#workspaceSearchInput').fill('sensor profiles');
        check(await page.locator('.sb-search-item').first().getAttribute('href') === '/sensor-profile-manager', 'Sensor profile search prioritizes the correct manager');
        await page.locator('#workspaceSearchInput').press('ArrowDown');
        check(await page.locator('.sb-search-item').first().evaluate(el => el === document.activeElement), 'Arrow keys focus search results');
        await page.keyboard.press('Escape');
        check(await page.getByRole('button', { name: 'Search workspace' }).evaluate(el => el === document.activeElement), 'Closing search restores focus');
        await page.keyboard.press('Control+k');
        await page.locator('#workspaceSearchInput').fill('nonsense-not-a-page');
        check(await page.locator('.sb-search-empty').isVisible(), 'Page search has a useful empty state');
        await page.keyboard.press('Escape');
        check(await page.locator('#workspaceSearch').evaluate(el => !el.open), 'Escape closes search even when the search field contains text');

        // Exercise empty portfolios, mixed states, stale snapshots and recovery without writes.
        let payload = { clients: 0, sites: 0, buildings: 0, rooms: 0, devices: { total: 0, online: 0 }, gateways: { total: 0, online: 0 } };
        let status = 200;
        await page.route('**/admin/summary', route => route.fulfill({ status, json: payload }));
        await refreshUntil(() => document.getElementById('sumDevicesOnline').textContent === '0');
        check((await text('#deviceHealth')).includes('first device'), 'Empty portfolio provides a next step');
        check(await text('#onlinePercentage') === '—', 'No fabricated online percentage for empty portfolios');
        await screenshot('dashboard-empty');
        payload = { clients: 1, sites: 2, buildings: 3, rooms: 4, devices: { total: 10, online: 4, stale: 2, offline: 3, never_connected: 1, active_alarms: 2 }, gateways: { total: 3, online: 1, offline: 1, errors: 1 } };
        await refreshUntil(() => document.getElementById('sumDevicesOnline').textContent === '4');
        check(await text('#legendStale') === '2' && await text('#legendNever') === '1', 'Stale and never-connected states are displayed');
        check((await page.locator('#connectivityBar').getAttribute('aria-label')).includes('3 offline'), 'Connectivity chart has a text alternative');
        status = 503;
        await refreshUntil(() => !document.getElementById('summaryNotice').hidden);
        check(await text('#sumDevicesOnline') === '4', 'Failed refresh preserves last successful counts');
        check((await text('#summaryNotice')).includes('last successful'), 'Stale snapshot is explained');
        status = 200;
        await refreshUntil(() => document.getElementById('summaryNotice').hidden);
        await context.setOffline(true);
        await page.waitForFunction(() => document.getElementById('systemStateText').textContent === 'Offline');
        check((await text('#summaryNotice')).includes('offline'), 'Offline state is explained');
        await context.setOffline(false);
        await page.waitForFunction(() => document.getElementById('summaryNotice').hidden);
        await page.unroute('**/admin/summary');

        await page.setViewportSize({ width: 375, height: 812 });
        await noOverflow(); await screenshot('dashboard-mobile');
        await page.getByRole('button', { name: 'Open navigation' }).click();
        check(await page.locator('#mainContent').evaluate(el => el.inert), 'Mobile drawer makes background inert');
        check(await page.locator('#workspaceClose').evaluate(el => el === document.activeElement), 'Drawer receives focus');
        await page.keyboard.press('Shift+Tab');
        check(await page.locator('.logout-icon').evaluate(el => el === document.activeElement), 'Mobile drawer traps reverse tab focus');
        await page.keyboard.press('Tab');
        check(await page.locator('#workspaceClose').evaluate(el => el === document.activeElement), 'Mobile drawer traps forward tab focus');
        await screenshot('mobile-navigation');
        await page.keyboard.press('Escape');
        check(await page.locator('#workspaceMenu').evaluate(el => el === document.activeElement), 'Drawer restores focus');
        check(await page.locator('#workspaceSidebar').evaluate(el => el.inert), 'Closed mobile navigation is not focusable');
        await page.setViewportSize({ width: 1440, height: 1050 });
        check(await page.locator('#workspaceSidebar').evaluate(el => !el.inert), 'Desktop navigation is restored after resizing');

        await page.goto(`${base}/admin/setup#devices`);
        await page.getByRole('tab', { name: 'Devices', exact: true }).waitFor();
        check(await page.getByRole('tab', { name: 'Devices', exact: true }).getAttribute('aria-selected') === 'true', 'Section deep link selects the right tab');
        await page.getByRole('tab', { name: 'Devices', exact: true }).focus();
        await page.keyboard.press('Home');
        check(await page.getByRole('tab', { name: 'Organization', exact: true }).getAttribute('aria-selected') === 'true', 'Home activates first tab');
        await screenshot('asset-setup');
        await page.setViewportSize({ width: 375, height: 812 });
        await noOverflow(); await screenshot('asset-setup-mobile');

        await page.goto(`${base}/admin`);
        await page.locator('#systemStateText').getByText('Data synced').waitFor({ state: 'attached' });
        await page.route('**/admin/summary', route => route.fulfill({ status: 401, json: { detail: 'Session expired' } }));
        await refreshUntil(() => document.getElementById('systemStateText').textContent === 'Session expired');
        check(await page.getByRole('link', { name: 'Sign in again' }).isVisible(), 'Expired sessions have a sign-in recovery link');
        check(await page.locator('#refreshSummary').isDisabled(), 'Expired sessions stop repeated refreshes');
        await page.unroute('**/admin/summary');

        await page.goto(`${base}/logout`);
        await login('client1@preview.local', 'client');
        await page.locator('#clientSubtitle').filter({ hasText: '@preview.local' }).waitFor();
        check(await page.locator('#workspaceSidebar').getAttribute('data-workspace-role') === 'client', 'Client role reaches the shared shell');
        check(await page.locator('#workspaceSidebar a[href="/admin"]').count() === 0, 'Client navigation omits admin controls');
        await page.getByRole('button', { name: 'Search workspace' }).click();
        check(await page.locator('.sb-search-item').count() === 3, 'Client search only lists client tools');
        await page.locator('#workspaceSearchInput').fill('exports');
        await page.locator('#workspaceSearchInput').press('Enter');
        await page.waitForFunction(() => document.querySelector('[role=tab][aria-selected=true]')?.textContent === 'Exports');
        check(await page.locator('button.export-card:visible').count() === 2, 'Client report actions are native keyboard controls');
        await noOverflow(); await screenshot('client-exports-mobile');
        await page.setViewportSize({ width: 1440, height: 1050 });
        await page.getByRole('tab', { name: 'Live view', exact: true }).click();
        await page.route('**/client-portal/*/floors/*/live', route => route.fulfill({ status: 503, json: { detail: 'Unavailable' } }));
        await page.locator('.floor-btn').first().click();
        await page.getByRole('button', { name: 'Try again' }).waitFor();
        check((await text('#viewerArea')).includes('Could not load this floor'), 'Floor loading distinguishes connection errors from permission errors');
        await page.unroute('**/client-portal/*/floors/*/live');
        await page.getByRole('button', { name: 'Try again' }).click();
        await page.locator('#floorImage').waitFor();
        await page.waitForFunction(() => document.getElementById('floorImage')?.naturalWidth > 0);
        check(await page.locator('.floor-btn').first().getAttribute('aria-pressed') === 'true', 'Selected floor state is announced');
        check(await page.locator('#viewer').evaluate(el => el.clientWidth > 500), 'Client floor map uses the available desktop width');
        await screenshot('client-portal');
        await page.setViewportSize({ width: 375, height: 812 });
        await page.waitForFunction(() => {
            const viewer = document.getElementById('viewer')?.getBoundingClientRect();
            const marker = document.querySelector('#viewer .node-marker')?.getBoundingClientRect();
            return viewer && marker && marker.left >= viewer.left && marker.right <= viewer.right;
        });
        check(await page.locator('#viewer .node-marker').count() > 0, 'Floor markers stay in place after resizing the map');
        await noOverflow(); await screenshot('client-floor-mobile');

        // Verify the real worker can return an offline page, without caching private data.
        const workerContext = await browser.newContext({ viewport: { width: 375, height: 812 }, serviceWorkers: 'allow' });
        const workerPage = await workerContext.newPage();
        workerPage.on('pageerror', error => errors.push(error.message));
        await workerPage.goto(`${base}/admin-login`);
        await workerPage.locator('#email').fill('admin@preview.local');
        await workerPage.locator('#password').fill('Preview123!');
        await workerPage.locator('#loginButton').click();
        await workerPage.waitForURL('**/admin');
        await workerPage.evaluate(() => navigator.serviceWorker.ready);
        await workerPage.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
        const cachedPaths = await workerPage.evaluate(async () => {
            const names = await caches.keys();
            const requests = (await Promise.all(names.map(async name => (await caches.open(name)).keys()))).flat();
            return requests.map(request => new URL(request.url).pathname);
        });
        check(cachedPaths.length > 0 && cachedPaths.every(url => url.startsWith('/static/')), 'Offline cache contains public static assets only');
        await workerContext.setOffline(true);
        const offline = await workerPage.goto(`${base}/admin`);
        check(offline.status() === 503 && (await workerPage.title()).startsWith('Offline'), 'Worker serves a usable offline page for failed navigation');
        await workerPage.screenshot({ path: path.join(output, 'offline-page.png'), fullPage: true });
        await workerContext.close();
        check(errors.length === 0, `Browser errors: ${errors.join('; ')}`);
        console.log(`Passed ${checks} browser checks. Screenshots: ${output}`);
    } catch (error) {
        await screenshot('failure');
        console.error(await page.evaluate(() => ({ url: location.href, active: document.activeElement?.id || document.activeElement?.tagName })));
        throw error;
    } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
