/* Portfolio overview: render server data, preserve the last successful snapshot. */
document.addEventListener('DOMContentLoaded', () => {
    const byId = id => document.getElementById(id);
    const refresh = byId('refreshSummary');
    if (!refresh) return;
    const number = value => Math.max(0, Number(value) || 0);
    const format = value => number(value).toLocaleString();
    const set = (id, value) => { byId(id).textContent = value; };
    let lastSuccess = null;
    let loading = false;
    let sessionExpired = false;

    function relativeTime() {
        if (!lastSuccess) return;
        const seconds = Math.max(0, Math.floor((Date.now() - lastSuccess) / 1000));
        const minutes = Math.floor(seconds / 60);
        set('lastUpdated', seconds < 10 ? 'just now' : minutes ? `${minutes} min ago` : `${seconds} sec ago`);
    }

    function connectionStatus(message, error = false) {
        set('systemStateText', message);
        byId('systemState').classList.toggle('is-error', error);
        byId('systemState').classList.toggle('is-synced', !error && Boolean(lastSuccess));
    }

    function showNotice(message, login = false) {
        const notice = byId('summaryNotice');
        notice.replaceChildren(document.createTextNode(message));
        if (login) {
            const link = document.createElement('a');
            link.href = '/admin-login?next=%2Fadmin';
            link.textContent = 'Sign in again';
            notice.append(' ', link);
        }
        notice.hidden = false;
    }

    function render(data) {
        const devices = data.devices;
        const gateways = data.gateways;
        const online = number(devices.online);
        const stale = number(devices.stale);
        const offline = number(devices.offline);
        const never = number(devices.never_connected);
        const total = number(devices.total);
        const alarms = number(devices.active_alarms);
        const gatewayIssues = number(gateways.offline) + number(gateways.errors);
        const percentage = total ? Math.min(100, Math.round(online / total * 100)) : 0;

        set('sumDevicesOnline', format(online));
        set('sumDevicesTotal', `of ${format(total)} devices`);
        set('deviceHealth', total ? `${percentage}% online` : 'Add your first device to get started');
        set('sumGatewaysOnline', format(gateways.online));
        set('sumGatewaysTotal', `of ${format(gateways.total)} gateways`);
        set('gatewayHealth', number(gateways.total) ? (gatewayIssues ? `${format(gatewayIssues)} offline or reporting errors` : 'All gateways connected') : 'No gateways registered');
        set('sumAlarms', format(alarms));
        set('alarmCaption', alarms ? 'need review' : 'none to review');
        set('sumBuildings', format(data.buildings));
        set('portfolioCaption', `${format(data.clients)} clients · ${format(data.sites)} sites · ${format(data.rooms)} rooms`);
        set('onlinePercentage', total ? `${percentage}%` : '—');
        set('connectivityDescription', !total ? 'Your portfolio is ready. Add a building and enroll a device to start monitoring.' : online === total ? 'All registered devices are online. Review alarms separately for issues that need action.' : 'Review devices with delayed readings or lost connections to keep your spaces reporting.');

        const states = [online, stale, offline, never];
        ['legendOnline', 'legendStale', 'legendOffline', 'legendNever'].forEach((id, i) => set(id, format(states[i])));
        const bar = byId('connectivityBar');
        bar.querySelectorAll('span').forEach((segment, i) => {
            segment.style.width = `${total ? Math.min(100, states[i] / total * 100) : 0}%`;
            segment.hidden = states[i] === 0;
        });
        bar.setAttribute('aria-label', total ? `${format(online)} online, ${format(stale)} stale, ${format(offline)} offline, ${format(never)} never connected` : 'No devices registered');
        const badge = byId('navAlarmCount');
        badge.textContent = format(alarms);
        badge.hidden = alarms === 0;
        badge.setAttribute('aria-label', `${format(alarms)} devices with active alarms`);

        // These categories can overlap; the badge counts categories, not devices.
        const actions = [
            [alarms, 'Devices with active alarms', 'Review and acknowledge alarm events', '/admin/alarms'],
            [offline + stale, 'Devices need a connection check', `${format(offline)} offline · ${format(stale)} stale`, '/device-capabilities-manager'],
            [gatewayIssues, 'Gateways need a connection check', 'Review connectivity and recent uplinks', '/gateway-monitor'],
            [never, 'Devices have never connected', 'Check enrollment and initial setup', '/device-capabilities-manager']
        ].filter(([count]) => count > 0);
        const attention = byId('attentionList');
        const items = actions.map(([count, title, description, url]) => {
            const link = document.createElement('a');
            link.className = 'attention-item'; link.href = url;
            const amount = document.createElement('strong'); amount.textContent = format(count);
            const copy = document.createElement('span'); copy.textContent = title;
            const detail = document.createElement('small'); detail.textContent = description;
            copy.append(detail); link.append(amount, copy); return link;
        });
        if (!items.length) {
            const empty = document.createElement('p'); empty.className = 'attention-empty';
            empty.textContent = total ? 'All caught up. No active alarms or connection issues reported.' : 'Start with your estate, then add gateways and devices. Your next actions will appear here.';
            items.push(empty);
        }
        // Do not replace a link while someone is using it during an automatic refresh.
        if (!attention.contains(document.activeElement)) attention.replaceChildren(...items);
        set('attentionCount', `${actions.length} ${actions.length === 1 ? 'category' : 'categories'}`);
    }

    async function loadSummary() {
        if (loading || sessionExpired) return;
        if (!navigator.onLine) {
            connectionStatus('Offline', true);
            showNotice(`You are offline. ${lastSuccess ? 'Showing the last successful snapshot.' : 'Connect to load your portfolio.'} We will retry when the connection returns.`);
            byId('summaryMetrics').setAttribute('aria-busy', 'false');
            return;
        }
        loading = true;
        refresh.disabled = true; refresh.classList.add('is-loading');
        refresh.querySelector('span').textContent = 'Refreshing…';
        byId('summaryMetrics').setAttribute('aria-busy', 'true');
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch('/admin/summary', { headers: { Accept: 'application/json' }, cache: 'no-store', signal: controller.signal });
            if (response.status === 401 || response.status === 403 || response.redirected) {
                sessionExpired = true;
                throw new Error('session');
            }
            if (!response.ok) throw new Error('request');
            const data = await response.json();
            if (!data.devices || !data.gateways) throw new Error('response');
            render(data);
            lastSuccess = Date.now();
            byId('lastUpdated').dateTime = new Date(lastSuccess).toISOString();
            byId('lastUpdated').title = new Date(lastSuccess).toLocaleString();
            relativeTime();
            byId('summaryNotice').hidden = true;
            connectionStatus('Data synced');
        } catch (error) {
            connectionStatus(sessionExpired ? 'Session expired' : 'Update failed', true);
            showNotice(sessionExpired ? 'Your session has expired.' : `${error.name === 'AbortError' ? 'The update timed out.' : 'We could not refresh your portfolio.'} ${lastSuccess ? 'Showing the last successful snapshot.' : 'Data is unavailable.'} Use Refresh to try again.`, sessionExpired);
            if (!lastSuccess) {
                set('connectivityDescription', 'Connection data is unavailable. Refresh to try again.');
                byId('connectivityBar').setAttribute('aria-label', 'Connection data unavailable');
                byId('attentionList').textContent = 'Actions will appear after your portfolio loads.';
            }
        } finally {
            clearTimeout(timeout); loading = false;
            refresh.disabled = sessionExpired; refresh.classList.remove('is-loading');
            refresh.querySelector('span').textContent = 'Refresh';
            byId('summaryMetrics').setAttribute('aria-busy', 'false');
        }
    }

    refresh.addEventListener('click', loadSummary);
    window.addEventListener('online', loadSummary);
    window.addEventListener('offline', () => loadSummary());
    document.addEventListener('visibilitychange', () => { if (!document.hidden) loadSummary(); });
    setInterval(() => { if (!document.hidden) loadSummary(); }, 30000);
    setInterval(relativeTime, 10000);
    loadSummary();

    const filter = byId('toolFilter');
    const clear = byId('clearToolFilter');
    function filterTools() {
        const query = filter.value.trim().toLowerCase();
        let count = 0;
        document.querySelectorAll('.tool-group').forEach(group => {
            let visible = 0;
            const category = group.querySelector('h3').textContent.toLowerCase();
            group.querySelectorAll(':scope > a').forEach(link => {
                const matches = `${category} ${link.textContent}`.toLowerCase().includes(query);
                link.hidden = !matches; if (matches) { visible++; count++; }
            });
            group.hidden = visible === 0;
        });
        clear.hidden = !query;
        byId('toolFilterStatus').hidden = !query;
        set('toolFilterStatus', count ? `${count} ${count === 1 ? 'tool matches' : 'tools match'} your search.` : 'No matching tools. Try a different term or clear the filter.');
    }
    filter.addEventListener('input', filterTools);
    clear.addEventListener('click', () => { filter.value = ''; filterTools(); filter.focus(); });
});
