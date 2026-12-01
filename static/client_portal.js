// Shared live-floor, device, gateway, activity, and export behaviour for the client portal pages.

const params = new URLSearchParams(window.location.search);
const userId = params.get("user_id") || "1";

let structureData = null;
let selectedFloorId = null;
let currentLiveData = null;
let floorImageObserver = null;

function escapeHtml(value) {
    if (value === null || value === undefined) {
        return "";
    }

    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function showError(message, retry) {
    const box = document.createElement('div'); box.className = 'empty'; box.setAttribute('role', 'status');
    const copy = document.createElement('p'); copy.textContent = message; box.append(copy);
    if (retry) {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Try again';
        button.addEventListener('click', retry); box.append(button);
    }
    const area = document.getElementById('viewerArea');
    area.classList.remove('empty'); area.replaceChildren(box);
}

async function loadStructure() {
    try {
        const res = await fetch(`/client-portal/${userId}/allowed-structure`);

        if (!res.ok) {
            showError("Could not load your locations. Try again or contact your administrator if access is unavailable.", loadStructure);
            return;
        }

        structureData = await res.json();

        document.getElementById("clientSubtitle").innerText =
            `${structureData.user.name} - ${structureData.user.email}`;

        drawTree(structureData.structure);

    } catch (error) {
        showError("Could not connect to your workspace. Check your connection and try again.", loadStructure);
    }
}

function drawTree(structure) {
    const tree = document.getElementById("tree");
    tree.innerHTML = "";

    if (!structure || structure.length === 0) {
        tree.innerHTML = `<div class="empty">No allowed locations for this user.</div>`;
        return;
    }

    structure.forEach(client => {
        const clientDiv = document.createElement("div");
        clientDiv.className = "tree-client";

        clientDiv.innerHTML = `<div class="tree-title">Client: ${escapeHtml(client.name)}</div>`;

        client.sites.forEach(site => {
            const siteDiv = document.createElement("div");
            siteDiv.className = "tree-site";
            siteDiv.innerHTML = `Site: ${escapeHtml(site.name)}`;

            site.buildings.forEach(building => {
                const buildingDiv = document.createElement("div");
                buildingDiv.className = "tree-building";
                buildingDiv.innerHTML = `Building: ${escapeHtml(building.name)}`;

                building.floors.forEach(floor => {
                    const btn = document.createElement("button");
                    btn.className = "floor-btn";
                    btn.type = 'button';
                    btn.setAttribute('aria-pressed', 'false');
                    btn.id = "floorBtn_" + floor.id;

                    let floorLabel = floor.name || ("Floor " + floor.floor_number);

                    if (
                        floor.floor_number &&
                        floor.name &&
                        floor.name.toLowerCase() === ("floor " + floor.floor_number).toLowerCase()
                    ) {
                        floorLabel = floor.name;
                    }

                    btn.innerText = floorLabel;
                    btn.onclick = () => loadFloor(floor.id);
                    buildingDiv.appendChild(btn);
                });

                siteDiv.appendChild(buildingDiv);
            });

            clientDiv.appendChild(siteDiv);
        });

        tree.appendChild(clientDiv);
    });
}

function drawPermissions(permissions) {
    const box = document.getElementById("permissions");

    box.innerHTML = `
        <span class="perm on">Access: ${escapeHtml(permissions.access_level)}</span>
        <span class="perm ${permissions.can_view_devices ? "on" : "off"}">Devices: ${permissions.can_view_devices ? 'view' : 'no access'}</span>
        <span class="perm ${permissions.can_view_gateways ? "on" : "off"}">Gateways: ${permissions.can_view_gateways ? 'view' : 'no access'}</span>
        <span class="perm ${permissions.can_view_alarms ? "on" : "off"}">Alarms: ${permissions.can_view_alarms ? 'view' : 'no access'}</span>
        <span class="perm ${permissions.can_view_telemetry ? "on" : "off"}">Telemetry: ${permissions.can_view_telemetry ? 'view' : 'no access'}</span>
        <span class="perm ${permissions.can_manage_email_settings ? "on" : "off"}">Email settings: ${permissions.can_manage_email_settings ? 'manage' : 'no access'}</span>
    `;
}

let floorRequest = null;
async function loadFloor(floorId) {
    floorRequest?.abort();
    const controller = new AbortController();
    floorRequest = controller;
    selectedFloorId = floorId;

    document.querySelectorAll(".floor-btn").forEach(btn => {
        btn.classList.remove("active");
        btn.setAttribute('aria-pressed', 'false');
    });

    const activeBtn = document.getElementById("floorBtn_" + floorId);

    if (activeBtn) {
        activeBtn.classList.add("active");
        activeBtn.setAttribute('aria-pressed', 'true');
        document.getElementById('floorTitle').textContent = activeBtn.textContent;
    }

    document.getElementById('detailsBox').style.display = 'none';
    document.getElementById('permissions').replaceChildren();
    showError('Loading floor and live readings…');
    const timeout = setTimeout(() => controller.abort('timeout'), 15000);
    try {
        const res = await fetch(`/client-portal/${userId}/floors/${floorId}/live`, { signal: controller.signal });
        if (floorRequest !== controller) return;
        if (!res.ok) {
            showError(res.status === 403 ? 'You do not have permission to open this floor.' : 'Could not load this floor. Please try again.', () => loadFloor(floorId));
            return;
        }
        const data = await res.json();
        if (floorRequest !== controller) return;
        currentLiveData = data;
        document.getElementById('floorTitle').innerText = data.floor.name || ('Floor ' + floorId);
        drawPermissions(data.permissions);
        drawFloor();
    } catch (error) {
        if (floorRequest !== controller) return;
        showError(controller.signal.reason === 'timeout' ? 'Loading this floor timed out. Please try again.' : 'Could not connect to this floor. Check your connection and try again.', () => loadFloor(floorId));
    } finally { clearTimeout(timeout); }
}

function drawFloor() {
    floorImageObserver?.disconnect();
    const floor = currentLiveData.floor;

    if (!floor.image_path) {
        showError("This floor does not have an uploaded image.");
        return;
    }

    document.getElementById("viewerArea").innerHTML = `
        <div id="clientMapLegend" style="margin-bottom:12px"></div>
        <div class="viewer" id="viewer">
            <img id="floorImage" src="${escapeHtml(floor.image_path)}" alt="Floor plan: ${escapeHtml(floor.name || 'Selected floor')}">
        </div>
    `;
    DeviceMap.legend(document.getElementById('clientMapLegend'));

    const img = document.getElementById("floorImage");

    img.onload = function() {
        if (img !== document.getElementById('floorImage')) return;
        drawDevices();
        drawGateways();
    };

    img.onerror = function() {
        if (img !== document.getElementById('floorImage')) return;
        showError('The floor plan image could not be loaded. Please try again.', () => loadFloor(selectedFloorId));
    };
    if ('ResizeObserver' in window) {
        floorImageObserver = new ResizeObserver(() => {
            if (img !== document.getElementById('floorImage') || !img.clientWidth || !img.clientHeight) return;
            drawDevices(); drawGateways();
        });
        floorImageObserver.observe(img);
    }
}

function drawDevices() {
    const viewer = document.getElementById("viewer");
    if (!viewer) return;
    if (!currentLiveData.permissions.can_view_devices) {
        viewer.querySelectorAll('.node-marker').forEach(marker => marker.remove());
        return;
    }

    const img = document.getElementById("floorImage");
    const floor = currentLiveData.floor;
    const existing = new Map(Array.from(viewer.querySelectorAll('.node-marker')).map(marker => [marker.dataset.deviceId, marker]));
    const retained = new Set();

    const deviceEntries = (currentLiveData.floor_devices || [])
        .map(device => ({device, room: null}));

    currentLiveData.rooms.forEach(room => {
        if (!room.devices) {
            return;
        }

        room.devices.forEach(device => deviceEntries.push({device, room}));
    });

    deviceEntries.forEach(({device, room}) => {
            const x = device.x ?? room?.x, y = device.y ?? room?.y;
            if (x === null || x === undefined || y === null || y === undefined) {
                return;
            }

            const marker = existing.get(device.device_id) || document.createElement("div");
            marker.className = "node-marker";
            DeviceMap.renderMarker(marker, device, room, {
                showReadings: Boolean(currentLiveData.permissions.can_view_telemetry),
                showAlerts: Boolean(currentLiveData.permissions.can_view_alarms),
            });

            marker.style.left = (x * img.clientWidth / floor.image_width) + "px";
            marker.style.top = (y * img.clientHeight / floor.image_height) + "px";

            marker.onclick = async function(event) {
                event.stopPropagation();

                showDetails(`
                    <h3>Device Details</h3>
                    <p><strong>Label:</strong> ${escapeHtml(device.label || "--")}</p>
                    <p><strong>Device ID:</strong> ${escapeHtml(device.device_id)}</p>
                    <p><strong>Type:</strong> ${escapeHtml(device.node_type)}</p>
                    <p><strong>Room:</strong> ${escapeHtml(device.room || room?.room_name || "Floor only")}</p>
                    <p><strong>Position:</strong> X ${escapeHtml(device.x)} / Y ${escapeHtml(device.y)}</p>
                    <hr>
                    <p class="muted">Loading telemetry...</p>
                `);

                await loadDeviceTelemetry(device, room);
            };

            viewer.appendChild(marker);
            retained.add(marker);
    });
    existing.forEach(marker => { if (!retained.has(marker)) marker.remove(); });
}

async function loadDeviceTelemetry(device, room) {
    const box = document.getElementById("detailsBox");

    let baseHtml = `
        <h3>Device Details</h3>
        <p><strong>Label:</strong> ${escapeHtml(device.label || "--")}</p>
        <p><strong>Device ID:</strong> ${escapeHtml(device.device_id)}</p>
        <p><strong>Type:</strong> ${escapeHtml(device.node_type)}</p>
        <p><strong>Room:</strong> ${escapeHtml(device.room || room?.room_name || "Floor only")}</p>
        <p><strong>Position:</strong> X ${escapeHtml(device.x)} / Y ${escapeHtml(device.y)}</p>
    `;

    if (!currentLiveData.permissions.can_view_telemetry) {
        box.innerHTML = baseHtml + `
            <hr>
            <h3>Live Telemetry</h3>
            <p class="muted">Telemetry permission is disabled for this user.</p>
        `;
        return;
    }

    try {
        const res = await fetch(`/client-portal/${userId}/devices/${device.device_id}/latest-telemetry`);

        if (!res.ok) {
            box.innerHTML = baseHtml + `
                <hr>
                <h3>Live Telemetry</h3>
                <p class="muted">Could not load telemetry.</p>
            `;
            return;
        }

        const data = await res.json();
        const telemetry = data.telemetry || {};

        let telemetryHtml = `
            <hr>
            <h3>Live Telemetry</h3>
        `;

        if (Object.keys(telemetry).length === 0) {
            telemetryHtml += `<p class="muted">No telemetry received yet.</p>`;
        } else {
            Object.keys(telemetry).forEach(key => {
                const value = telemetry[key];

                if (
                    key === "alarm_active" ||
                    key === "alarm_message" ||
                    key === "received_by_gateways" ||
                    key === "gateway_id" ||
                    key === "rssi" ||
                    key === "snr" ||
                    key === "spreading_factor" ||
                    key === "bandwidth" ||
                    key === "frequency"
                ) {
                    return;
                }

                if (key === "temperature") {
                    telemetryHtml += `<p><strong>Temperature:</strong> ${escapeHtml(value)} °C</p>`;
                }

                else if (key === "humidity") {
                    telemetryHtml += `<p><strong>Humidity:</strong> ${escapeHtml(value)} %</p>`;
                }

                else if (key === "battery_percent") {
                    telemetryHtml += `<p><strong>Battery:</strong> 🔋 ${escapeHtml(value)}%</p>`;
                }

                else if (key === "battery_voltage") {
                    telemetryHtml += `<p><strong>Battery Voltage:</strong> ${escapeHtml(value)} V</p>`;
                }

                else if (key === "battery_status") {
                    let color = "#22c55e";

                    if (value === "low") color = "#f97316";
                    if (value === "critical") color = "#ef4444";

                    telemetryHtml += `
                        <p>
                            <strong>Battery Status:</strong>
                            <span style="color:${color};font-weight:bold;">
                                ${escapeHtml(String(value).toUpperCase())}
                            </span>
                        </p>
                    `;
                }

                else if (key === "signal_status") {
                    let color = "#22c55e";

                    if (value === "weak") color = "#f97316";
                    if (value === "poor") color = "#ef4444";

                    telemetryHtml += `
                        <p>
                            <strong>Connection Quality:</strong>
                            <span style="color:${color};font-weight:bold;">
                                ${escapeHtml(String(value).toUpperCase())}
                            </span>
                        </p>
                    `;
                }

                else if (key === "local_updated_at") {
                    return;
                }

                else {
                    telemetryHtml += `<p><strong>${escapeHtml(key)}:</strong> ${escapeHtml(value)}</p>`;
                }
            });
        }

        const alarmClass = data.alarm_active ? "color:#ef4444;font-weight:bold;" : "color:#22c55e;font-weight:bold;";

        telemetryHtml += `
            <p><strong>Alarm:</strong> <span style="${alarmClass}">${escapeHtml(data.alarm_message || "OK")}</span></p>
            <p><strong>Last Update:</strong> ${escapeHtml(data.updated_at || telemetry.local_updated_at || "--")}</p>
        `;

        box.innerHTML = baseHtml + telemetryHtml;

    } catch (e) {
        box.innerHTML = baseHtml + `
            <hr>
            <h3>Live Telemetry</h3>
            <p class="muted">Telemetry loading error.</p>
        `;
    }
}

function drawGateways() {
    const viewer = document.getElementById("viewer");
    if (!viewer) return;
    viewer.querySelectorAll('.gateway-marker').forEach(marker => marker.remove());
    if (!currentLiveData.permissions.can_view_gateways) {
        return;
    }

    const img = document.getElementById("floorImage");
    const floor = currentLiveData.floor;

    currentLiveData.gateways.forEach(gw => {
        if (gw.x === null || gw.y === null) {
            return;
        }

        const marker = document.createElement("div");
        const status = gw.status || "unknown";

        marker.className = "gateway-marker " + status;
        marker.innerHTML = "📡";
        marker.title = gw.label || gw.name || gw.gateway_id;

        marker.style.left = (gw.x * img.clientWidth / floor.image_width) + "px";
        marker.style.top = (gw.y * img.clientHeight / floor.image_height) + "px";

        marker.onclick = function(event) {
            event.stopPropagation();

            showDetails(`
                <h3>Gateway Details</h3>
                <p><strong>Name:</strong> ${escapeHtml(gw.name || "--")}</p>
                <p><strong>Label:</strong> ${escapeHtml(gw.label || "--")}</p>
                <p><strong>Gateway ID:</strong> ${escapeHtml(gw.gateway_id)}</p>
                <p><strong>Status:</strong> ${escapeHtml(status.toUpperCase())}</p>
                <p><strong>Last Seen:</strong> ${escapeHtml(gw.last_seen || "--")}</p>
                <p><strong>Position:</strong> X ${escapeHtml(gw.x || "--")} / Y ${escapeHtml(gw.y || "--")}</p>
                <p><strong>Note:</strong> ${escapeHtml(gw.location_note || "--")}</p>
            `);
        };

        viewer.appendChild(marker);
    });
}

function showDetails(html) {
    const box = document.getElementById("detailsBox");
    box.style.display = "block";
    box.innerHTML = html;
}

async function loadClientActivityLog() {
    const box = document.getElementById("clientActivityLog");

    if (!box) {
        console.log("clientActivityLog element not found");
        return;
    }

    box.innerHTML = "Loading activity...";

    try {
        const response = await fetch(`/client-portal/${userId}/activity-log?limit=50`);

        if (!response.ok) {
            throw new Error("Failed to load activity log");
        }

        const logs = await response.json();

        if (!logs || logs.length === 0) {
            box.innerHTML = `
                <div class="activity-empty">
                    No recent activity found.
                </div>
            `;
            return;
        }

        box.innerHTML = logs.map(function(log) {
            return `
                <div class="activity-item">
                    <div class="activity-message">
                        ${escapeHtml(log.message || "")}
                    </div>

                    <div class="activity-meta">
                        ${escapeHtml(log.timestamp || log.created_at || "")}
                        · <span class="activity-badge">${escapeHtml(log.action || "")}</span>
                    </div>
                </div>
            `;
        }).join("");

    } catch (error) {
        console.error("Activity log error:", error);

        box.innerHTML = `
            <div class="activity-error">
                Error loading activity log: ${escapeHtml(error.message)}
            </div>
        `;
    }
}

function exportClientAlarmHistoryCsv() {
    const query = new URLSearchParams();

    query.set("limit", "5000");

    if (selectedFloorId) {
        query.set("floor_id", selectedFloorId);
    }

    window.location.href = `/client-portal/${userId}/alarms/export.csv?` + query.toString();
}

function exportClientFullStructureCsv() {
    window.location.href = `/client-portal/${userId}/export/full-structure.csv`;
}

loadStructure();
loadClientActivityLog();

let refreshingMap = false;
setInterval(async () => {
    if (!selectedFloorId || refreshingMap || document.hidden) return;
    const floorId = selectedFloorId;
    refreshingMap = true;
    try {
        const response = await fetch(`/client-portal/${userId}/floors/${floorId}/live`);
        if (!response.ok || selectedFloorId !== floorId) return;
        const data = await response.json();
        if (selectedFloorId !== floorId) return;
        currentLiveData = data;
        drawDevices(); drawGateways();
    } catch (error) { console.log('Map refresh unavailable', error); }
    finally { refreshingMap = false; }
}, 10000);

