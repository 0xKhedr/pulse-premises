/* On-demand help uses the same keyboard behavior as the workspace search. */
document.addEventListener('DOMContentLoaded', () => {
    const triggers = [...document.querySelectorAll('[data-help-trigger]')];
    if (!triggers.length || document.getElementById('workspaceGuide')) return;
    const content = {
        '/admin': [
            ['Read your portfolio', 'Online means a device is communicating. It can still have an active alarm. The connectivity chart separates online, stale, offline and never-connected devices; the next-actions panel links to the relevant tools.'],
            ['Keep data current', 'The overview refreshes every 30 seconds while visible. If an update fails, the last successful snapshot remains visible with a notice. Use Refresh to retry.'],
            ['Find your next tool', 'Filter management tools on this page, or press Ctrl+K (Command+K on macOS) to search the workspace.']
        ],
        '/admin/setup': [
            ['Build your estate', 'Create a client, then a site, building and floor. Devices must belong to a valid floor; rooms are optional.'],
            ['Add your maps', 'Upload a site map or floor plan in the relevant section, then use the map editors to draw building footprints or rooms. Use placement tools to position devices and gateways.'],
            ['Move between sections', 'Choose a section tab, or use the Left and Right arrow keys while a tab is focused. You can bookmark the current section using its URL.']
        ],
        '/client-portal': [
            ['Explore your spaces', 'Choose a floor from Allowed Locations to see its map. Select a device to open its details. Your administrator controls which locations and readings are available to you.'],
            ['Understand device states', 'The map legend explains connection and alert colors. Hover or focus a device marker for its details. Offline status takes priority over alarms on the map.'],
            ['Download reports', 'The Exports tab contains reports for your allowed areas only. Selecting a floor limits the alarm-history export to that floor. The Activity Log tab shows recent events.']
        ],
        '/floor-live-view': [
            ['Choose a floor', 'Use the location controls to choose a floor and load its plan. Hover or focus a device to inspect its readings, connection state and last-seen time.'],
            ['Read the legend', 'Device colors distinguish online, offline, alert and stale readings. Offline status takes priority over alerts. Open a device to review its details.']
        ],
        '/gateway-monitor': [
            ['Check connectivity', 'Review gateway status and recent uplinks. If a gateway is offline, check its power, network connection and network-server configuration.'],
            ['Place your gateways', 'Use the gateway placement tool to associate network hardware with the correct location on your maps.']
        ],
        '/admin/alarms': [
            ['Review events', 'Inspect the device, severity and message before acknowledging or resolving an alarm. Acknowledging records that an event has been seen; resolution records that it has been addressed.'],
            ['Configure notifications', 'Use Alarm settings to manage notification recipients and templates. Sensor profiles define the rules that evaluate readings.']
        ],
        '/sensor-profile-manager': [
            ['Match the firmware', 'Sensor profiles describe payload decoding, telemetry fields and alarm rules. Choose a profile that matches the firmware running on your device.'],
            ['Change a device profile', 'Open Devices and use Change profile. Check the decoder synchronization result and retry synchronization if the network server was unavailable.']
        ],
        '/sensor-catalog-manager': [
            ['Register sensor models', 'The catalog describes supported sensor hardware. Payload decoding and alarm rules are managed separately under Sensor profiles.']
        ]
    };
    const topics = content[location.pathname] || [
        ['Work in your workspace', 'Use the sidebar to move between monitoring and management tools. Press Ctrl+K (Command+K on macOS) to find a page.'],
        ['Use the keyboard', 'Press Tab to move through controls. Use the Left and Right arrow keys to switch section tabs, and Escape to close search or mobile navigation.']
    ];
    const guide = document.createElement('dialog');
    guide.id = 'workspaceGuide'; guide.className = 'workspace-guide'; guide.setAttribute('aria-labelledby', 'workspaceGuideTitle');
    const header = document.createElement('header');
    const heading = document.createElement('h2'); heading.id = 'workspaceGuideTitle'; heading.textContent = 'Page guide';
    const close = document.createElement('button'); close.type = 'button'; close.className = 'secondary-button'; close.textContent = 'Close';
    header.append(heading, close); guide.append(header);
    topics.forEach(([title, description]) => {
        const section = document.createElement('section');
        const titleEl = document.createElement('h3'); titleEl.textContent = title;
        const copy = document.createElement('p'); copy.textContent = description;
        section.append(titleEl, copy); guide.append(section);
    });
    const footer = document.createElement('footer'); footer.textContent = 'For account access or building configuration help, contact your system administrator.';
    guide.append(footer); document.body.append(guide);
    let opener = null;
    triggers.forEach(trigger => trigger.addEventListener('click', () => {
        opener = trigger; guide.showModal(); document.body.classList.add('guide-open'); close.focus();
    }));
    close.addEventListener('click', () => guide.close());
    guide.addEventListener('close', () => { document.body.classList.remove('guide-open'); opener?.focus(); });
    guide.addEventListener('click', event => {
        if (event.target !== guide) return;
        const rect = guide.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) guide.close();
    });
});
