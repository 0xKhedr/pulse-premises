/* Local, role-aware page search. Native dialog provides modal focus handling. */
document.addEventListener('DOMContentLoaded', () => {
    const sidebar = document.getElementById('workspaceSidebar');
    if (!sidebar || document.getElementById('workspaceSearch')) return;
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = '/static/search.css?v=1'; document.head.append(css);
    const client = sidebar.dataset.workspaceRole === 'client';
    const index = client ? [
        ['My buildings', 'View your assigned spaces and live readings', '/client-portal', 'floor map devices'],
        ['Exports', 'Download reports for your allowed areas', '/client-portal#exports', 'csv reports download'],
        ['Activity log', 'Review alarms and device activity in your areas', '/client-portal#activity-log', 'events history alarms']
    ] : [
        ['Overview', 'Portfolio connectivity and next actions', '/admin', 'dashboard home'],
        ['Live floor', 'Rooms, devices and live telemetry on your floor maps', '/floor-live-view', 'sensors map readings'],
        ['Gateway monitor', 'Review gateway connectivity and uplinks', '/gateway-monitor', 'network offline'],
        ['Intermediate gateways', 'Manage BLE sensors and LilyGO LoRaWAN bridges', '/admin/ble-bridges', 'bluetooth relay sensor routes'],
        ['Alarm center', 'Review, acknowledge and resolve alarm events', '/admin/alarms', 'alerts warnings'],
        ['Alarm settings', 'Manage recipients and notification templates', '/alarm-settings-page', 'email notifications'],
        ['Buildings & assets', 'Manage clients, sites, buildings, floors and rooms', '/admin/setup', 'estate hierarchy setup'],
        ['Client access', 'Manage users, credentials and access scopes', '/admin/client-access', 'permissions password roles'],
        ['Devices', 'Enrollment, sensor profiles and device capabilities', '/device-capabilities-manager', 'hardware provisioning sensors'],
        ['Sensor profiles', 'Create or edit sensor payload decoders', '/sensor-profile-manager', 'decode rules'],
        ['Sensor catalog', 'Register supported sensor models', '/sensor-catalog-manager', 'hardware library'],
        ['Firmware modules', 'Manage compiled drivers and libraries', '/firmware-module-manager', 'code hardware'],
        ['Site map editor', 'Draw building footprints on site maps', '/site-map-editor', 'campus placement'],
        ['Floor editor', 'Create rooms on floor plans', '/floor-editor', 'map spaces'],
        ['Node placement', 'Position devices on floor maps', '/node-placement-editor', 'sensors location'],
        ['Gateway placement', 'Position gateways on maps', '/admin/gateway-placement', 'network location'],
        ['Audit log', 'Review administrative activity', '/admin/audit-log', 'history security events'],
        ['Provisioning options', 'Inspect device and node setup data', '/admin/provision-options', 'enrollment firmware']
    ];

    const dialog = document.createElement('dialog');
    dialog.id = 'workspaceSearch'; dialog.className = 'sb-search-modal';
    dialog.setAttribute('aria-labelledby', 'workspaceSearchTitle');
    dialog.innerHTML = `<div class="sb-search-heading"><h2 id="workspaceSearchTitle">Find your next tool</h2><button class="sb-search-close" type="button">Close</button></div>
        <div class="sb-search-input-wrapper"><label for="workspaceSearchInput">Search pages and tools</label><input id="workspaceSearchInput" type="search" class="sb-search-input" placeholder="Try floors, alarms or profiles" autocomplete="off" autofocus aria-controls="workspaceSearchResults"></div>
        <div class="sb-search-results" id="workspaceSearchResults" aria-label="Matching pages"></div>
        <div class="sb-search-footer"><span id="workspaceSearchCount" role="status"></span><span>Arrow keys to browse · Enter to open · Esc to close</span></div>`;
    document.body.append(dialog);
    const input = dialog.querySelector('input');
    const results = dialog.querySelector('.sb-search-results');
    const count = dialog.querySelector('#workspaceSearchCount');
    let opener = null;

    function render() {
        const terms = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const rank = item => item[0].toLowerCase().includes(terms.join(' ')) ? 0 : terms.every(term => item[0].toLowerCase().includes(term)) ? 1 : 2;
        const matches = index.filter(item => terms.every(term => `${item[0]} ${item[1]} ${item[3]}`.toLowerCase().includes(term))).sort((a, b) => rank(a) - rank(b));
        const links = matches.map(([title, description, url]) => {
            const link = document.createElement('a'); link.className = 'sb-search-item'; link.href = url;
            const name = document.createElement('span'); name.className = 'sb-search-item-title'; name.textContent = title;
            const detail = document.createElement('span'); detail.className = 'sb-search-item-desc'; detail.textContent = description;
            link.append(name, detail); return link;
        });
        results.replaceChildren(...links);
        if (!matches.length) {
            const empty = document.createElement('p'); empty.className = 'sb-search-empty';
            empty.textContent = 'No matching tools. Try a broader term, such as “floor” or “alarm”.'; results.append(empty);
        }
        count.textContent = `${matches.length} ${matches.length === 1 ? 'page' : 'pages'} found`;
    }

    function openSearch() {
        if (dialog.open) return;
        // Close the mobile drawer before the modal takes focus.
        if (sidebar.classList.contains('is-open')) document.getElementById('workspaceMenu').click();
        opener = document.activeElement;
        input.value = ''; render(); dialog.showModal();
        document.body.classList.add('search-open'); input.focus();
    }
    dialog.querySelector('.sb-search-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
        document.body.classList.remove('search-open'); opener?.focus();
    });
    dialog.addEventListener('click', event => {
        if (event.target === dialog) {
            const rect = dialog.getBoundingClientRect();
            if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
        }
        if (event.target.closest('.sb-search-item')) dialog.close();
    });
    input.addEventListener('input', render);
    dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); dialog.close(); return; }
        const links = [...results.querySelectorAll('a')];
        const current = links.indexOf(document.activeElement);
        if (event.key === 'ArrowDown' && (document.activeElement === input || current >= 0)) {
            event.preventDefault(); links[Math.min(current + 1, links.length - 1)]?.focus();
        } else if (event.key === 'ArrowUp' && current >= 0) {
            event.preventDefault(); (current === 0 ? input : links[current - 1]).focus();
        } else if (event.key === 'Enter' && document.activeElement === input && links.length) {
            event.preventDefault(); links[0].click();
        }
    });
    document.addEventListener('keydown', event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault(); if (dialog.open) dialog.close(); else openSearch();
        }
    });
    document.querySelectorAll('[data-search-trigger]').forEach(trigger => trigger.addEventListener('click', openSearch));
    if (/Mac|iPhone|iPad/.test(navigator.platform)) document.querySelectorAll('[data-search-trigger] kbd').forEach(key => { key.textContent = '⌘ K'; });
});
