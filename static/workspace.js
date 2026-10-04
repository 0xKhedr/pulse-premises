document.addEventListener('DOMContentLoaded', () => {
    const menu = document.getElementById('workspaceMenu');
    const nav = document.getElementById('workspaceSidebar');
    const scrim = document.getElementById('workspaceScrim');
    const mobile = window.matchMedia('(max-width: 820px)');
    const main = document.getElementById('mainContent');
    const toggleMenu = (open, restoreFocus = true) => {
        if (!nav || !menu || !scrim) return;
        open = open && mobile.matches;
        const returnToMenu = !open && restoreFocus && nav.contains(document.activeElement);
        nav.classList.toggle('is-open', open); scrim.classList.toggle('is-visible', open);
        menu.setAttribute('aria-expanded', String(open));
        menu.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
        document.body.classList.toggle('menu-open', open);
        nav.inert = mobile.matches && !open;
        if (main) main.inert = open;
        if (nav.inert) nav.setAttribute('aria-hidden', 'true'); else nav.removeAttribute('aria-hidden');
        if (open) { nav.setAttribute('role', 'dialog'); nav.setAttribute('aria-modal', 'true'); }
        else { nav.removeAttribute('role'); nav.removeAttribute('aria-modal'); }
        if (open) nav.querySelector('.nav-close, a[href]')?.focus();
        else if (returnToMenu) menu.focus();
    };
    menu?.addEventListener('click', () => toggleMenu(!nav.classList.contains('is-open')));
    scrim?.addEventListener('click', () => toggleMenu(false));
    document.getElementById('workspaceClose')?.addEventListener('click', () => toggleMenu(false));
    nav?.addEventListener('click', event => { if (event.target.closest('a[href]') && mobile.matches) toggleMenu(false); });
    mobile.addEventListener('change', () => toggleMenu(false));
    toggleMenu(false, false);
    document.addEventListener('keydown', event => {
        if (!nav?.classList.contains('is-open')) return;
        if (event.key === 'Escape') { event.preventDefault(); toggleMenu(false); }
        if (event.key === 'Tab') {
            const stops = [...nav.querySelectorAll('a[href], button:not([disabled])')].filter(el => el.getClientRects().length);
            const first = stops[0], last = stops[stops.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
    });
    nav?.querySelectorAll('.nav-item.active').forEach(link => link.setAttribute('aria-current', 'page'));
    let tabGroup = 0;
    function tabs(host, groups) {
        if (!host || groups.every(group => !group.nodes.length)) return;
        const bar = document.createElement('div'); bar.className = 'section-tabs';
        bar.setAttribute('role', 'tablist'); bar.setAttribute('aria-label', 'Page sections'); host.prepend(bar);
        const buttons = [], panels = [];
        const prefix = `section-${tabGroup++}`;
        const primary = tabGroup === 1;
        const slugs = groups.filter(group => group.nodes.length).map(group => group.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
        const select = (index, updateHash = false) => {
            buttons.forEach((button, i) => { button.setAttribute('aria-selected', String(i === index)); button.tabIndex = i === index ? 0 : -1; panels[i].hidden = i !== index; });
            if (primary && updateHash) history.replaceState(null, '', `#${slugs[index]}`);
            window.dispatchEvent(new Event('resize'));
        };
        groups.filter(group => group.nodes.length).forEach((group, index) => {
            const button = document.createElement('button'); button.type = 'button'; button.textContent = group.label;
            button.id = `${prefix}-tab-${index}`; button.setAttribute('role', 'tab'); button.setAttribute('aria-controls', `${prefix}-panel-${index}`);
            const panel = document.createElement('section'); panel.className = 'tab-panel'; panel.id = `${prefix}-panel-${index}`;
            panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', button.id);
            panel.tabIndex = 0;
            const grid = document.createElement('div'); grid.className = 'grid';
            group.nodes.forEach(node => grid.append(node)); panel.append(grid); host.append(panel);
            buttons.push(button); panels.push(panel); bar.append(button);
            button.addEventListener('click', () => select(index, true));
            button.addEventListener('keydown', event => {
                let target;
                if (event.key === 'ArrowRight') target = (index + 1) % buttons.length;
                if (event.key === 'ArrowLeft') target = (index - 1 + buttons.length) % buttons.length;
                if (event.key === 'Home') target = 0;
                if (event.key === 'End') target = buttons.length - 1;
                if (target !== undefined) { event.preventDefault(); select(target, true); buttons[target].focus(); }
            });
        });
        const fromHash = () => Math.max(0, slugs.indexOf(location.hash.slice(1)));
        select(primary ? fromHash() : 0);
        if (primary) window.addEventListener('hashchange', () => select(fromHash()));
        host.addEventListener('click', event => {
            const action = event.target.closest('[onclick]')?.getAttribute('onclick') || '';
            const target = action.includes('editAccess(') ? 'accessUser' : action.includes('selectCredentialsUser(') ? 'credentialsUser' : null;
            if (target) { const index = panels.findIndex(panel => panel.contains(document.getElementById(target))); if (index >= 0) select(index, true); }
        });
    }
    const path = location.pathname;
    const container = document.querySelector('.workspace-content > .container');
    if (path === '/admin/setup') {
        const cards = [...container.querySelectorAll(':scope > .grid > .card')];
        const matching = section => cards.filter(card => card.dataset.assetSection === section);
        tabs(container, [
            {label: 'Organization', nodes: matching('organization')},
            {label: 'Buildings & floors', nodes: matching('buildings')},
            {label: 'Gateways', nodes: matching('gateways')},
            {label: 'Devices', nodes: matching('devices')},
            {label: 'Structure & tools', nodes: matching('tools')}
        ]);
        // Separate creation, updates and map uploads inside each asset card.
        const formGroups = [
            [['clientName', 'Create client'], ['clientEditSelect', 'Edit client']],
            [['siteClientSelect', 'Create site'], ['siteEditSelect', 'Edit site'], ['siteMapSelect', 'Site map']],
            [['buildingSiteSelect', 'Create building'], ['buildingEditSelect', 'Edit building']],
            [['floorBuildingSelect', 'Create floor'], ['floorEditSelect', 'Edit floor'], ['floorImageSelect', 'Floor plan']]
        ];
        formGroups.forEach(groups => {
            const card = document.getElementById(groups[0][0])?.closest('.card');
            if (!card) return;
            const starts = groups.map(([id]) => document.getElementById(id).previousElementSibling);
            const status = card.querySelector('.status');
            const sections = groups.map(([id, label], index) => {
                const wrapper = document.createElement('div');
                let node = starts[index]; const end = starts[index + 1] || status;
                while (node && node !== end) { const next = node.nextElementSibling; wrapper.append(node); node = next; }
                return {label, nodes: [wrapper]};
            });
            const host = document.createElement('div'); card.insertBefore(host, status); tabs(host, sections);
        });
    }
    if (path === '/admin/client-access') {
        const cards = [...container.querySelectorAll(':scope > .grid > .card, :scope > .card')];
        const get = title => cards.filter(card => card.querySelector('h2')?.textContent.trim() === title);
        tabs(container, [
            {label: 'Users', nodes: get('Users')}, {label: 'Create user', nodes: get('Create Client User')},
            {label: 'Grant access', nodes: get('Give Access')}, {label: 'Credentials', nodes: get('Client Login Credentials')},
            {label: 'Access records', nodes: get('Access Records')}
        ]);
    }
    if (path === '/alarm-settings-page') {
        const host = document.getElementById('settingsArea');
        if (host) tabs(host, [...host.querySelectorAll('.card')].filter(card => card.querySelector('h2')).map(card => ({label: card.querySelector('h2').textContent.trim(), nodes: [card]})));
    }
    if (path === '/admin/provision-options') tabs(container, [...container.querySelectorAll(':scope > .card')].map(card => ({label: card.querySelector('h2').textContent.trim(), nodes: [card]})));
    if (path === '/client-portal') {
        const content = document.querySelector('.workspace-content');
        const activities = [...content.querySelectorAll(':scope > .activity-container')];
        const host = document.createElement('div'); container.before(host);
        tabs(host, [{label: 'Live view', nodes: [container]}, ...activities.map(node => ({label: node.querySelector('h2')?.textContent.trim() || 'Activity', nodes: [node]}))]);
    }
    document.querySelectorAll('.workspace-content table').forEach(table => {
        if (!table.parentElement.classList.contains('table-wrap')) { const wrap = document.createElement('div'); wrap.className = 'table-wrap'; table.before(wrap); wrap.append(table); }
    });
    // Keyboard users must be able to scroll wide data tables independently.
    const updateTableFocus = () => document.querySelectorAll('.workspace-content .table-wrap').forEach(wrap => {
        const overflow = wrap.scrollWidth > wrap.clientWidth;
        if (overflow) { wrap.tabIndex = 0; wrap.setAttribute('role', 'region'); wrap.setAttribute('aria-label', 'Scrollable data table'); }
        else { wrap.removeAttribute('tabindex'); wrap.removeAttribute('role'); wrap.removeAttribute('aria-label'); }
    });
    updateTableFocus();
    window.addEventListener('resize', updateTableFocus);
    document.querySelectorAll('.workspace-content input[id], .workspace-content select[id], .workspace-content textarea[id]').forEach(control => {
        const label = control.previousElementSibling;
        if (label?.tagName === 'LABEL' && !label.htmlFor) label.htmlFor = control.id;
    });
    document.querySelectorAll('.section-tabs[role=tablist]').forEach(bar => {
        const buttons = [...bar.querySelectorAll('[role=tab]')];
        if (buttons.some(button => button.id.startsWith('section-'))) return;
        bar.addEventListener('keydown', event => {
            const index = buttons.indexOf(event.target); let target;
            if (event.key === 'ArrowRight') target = (index + 1) % buttons.length;
            if (event.key === 'ArrowLeft') target = (index - 1 + buttons.length) % buttons.length;
            if (event.key === 'Home') target = 0;
            if (event.key === 'End') target = buttons.length - 1;
            if (target !== undefined) { event.preventDefault(); buttons[target].click(); buttons[target].focus(); }
        });
    });
    if ('serviceWorker' in navigator) window.addEventListener('load', () => {
        navigator.serviceWorker.register('/service-worker.js').catch(error => console.warn('Offline assets unavailable:', error));
    });
});
