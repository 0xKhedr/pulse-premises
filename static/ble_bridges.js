document.addEventListener('DOMContentLoaded', () => {
    const message = document.getElementById('bleMessage');
    const rows = document.getElementById('bleSensors');
    let state = null;
    let loadSequence = 0;
    let mutating = false;
    function notice(text, error = false) { message.textContent = text; message.dataset.error = String(error); }
    async function api(path, options = {}) {
        const response = await fetch(path, {credentials:'same-origin', ...options, headers:{'Content-Type':'application/json'}});
        if (response.status === 401 || response.status === 403 || response.redirected) throw new Error('Your session expired or administrator access is required. Sign in again.');
        const body = await response.json();
        if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : 'The request was rejected. Check the fields and try again.');
        return body;
    }
    function options(select, devices, selected, placeholder) {
        select.replaceChildren();
        if (placeholder) select.add(new Option(placeholder,''));
        devices.forEach(device => select.add(new Option(device.label || device.device_id,device.device_id)));
        if (selected) select.value = selected;
    }
    async function saveRoute(sensor, bridge, enabled) {
        await mutate(() => api(`/ble-sensors/${encodeURIComponent(sensor.device_id)}`, {method:'PATCH',body:JSON.stringify({bridge_device_id:bridge,enabled})}), 'Sensor route saved.');
    }
    async function mutate(action, success) {
        if (mutating) return;
        mutating=true;
        ++loadSequence; // An older refresh must not overwrite a pending edit.
        const controls=['bridgeForm','sensorForm','bleBridges','bleSensors'].flatMap(id =>
            [...document.getElementById(id).querySelectorAll('input,select,button')].map(node => [node,node.disabled]));
        controls.push([document.getElementById('bleRefresh'),document.getElementById('bleRefresh').disabled]);
        controls.forEach(([node]) => { node.disabled=true; });
        try { await action(); notice(success); await load(false); }
        catch(error) { if(state) render(); notice(error.message,true); }
        finally { mutating=false; controls.forEach(([node,disabled]) => { if(node.isConnected) node.disabled=disabled; }); }
    }
    function render() {
        document.getElementById('bleSetup').hidden = state.key_configured;
        const deviceSelect = document.getElementById('bridgeDevice');
        const sensorBridge = document.getElementById('sensorBridge');
        options(deviceSelect,state.candidates.filter(d => d.device_role !== 'ble_bridge'),deviceSelect.value,'Select a joined LoRaWAN node');
        options(sensorBridge,state.bridges,sensorBridge.value,'Select a bridge');
        const bridgeRows=document.getElementById('bleBridges'); bridgeRows.replaceChildren();
        document.getElementById('bleBridgesEmpty').hidden=state.bridges.length!==0;
        state.bridges.forEach(bridge => {
            const row=document.createElement('tr');
            const linked=state.sensors.filter(sensor => sensor.bridge_device_id===bridge.device_id).length;
            [bridge.label || bridge.device_id,bridge.dev_eui,bridge.connection_state.replaceAll('_',' '),String(linked)].forEach(value => {
                const td=document.createElement('td'); td.textContent=value; row.append(td);
            });
            const actions=document.createElement('td'); const disable=document.createElement('button');
            disable.type='button'; disable.className='secondary'; disable.textContent='Disable bridge'; disable.disabled=linked>0;
            if(linked) disable.title='Reassign or remove linked sensors first';
            disable.addEventListener('click',async () => {
                await mutate(() => api(`/ble-bridges/${encodeURIComponent(bridge.device_id)}`,{method:'PUT',body:JSON.stringify({enabled:false})}), 'Bridge disabled.');
            });
            actions.append(disable); row.append(actions); bridgeRows.append(row);
        });
        rows.replaceChildren();
        document.getElementById('bleEmpty').hidden = state.sensors.length !== 0;
        state.sensors.forEach(sensor => {
            const row = document.createElement('tr');
            function cell(text) { const td=document.createElement('td'); td.textContent=text; row.append(td); return td; }
            const name=cell(sensor.label || sensor.device_id);
            const id=document.createElement('span'); id.className='ble-id'; id.textContent=sensor.sensor_id; name.append(id);
            cell(sensor.connection_state.replaceAll('_',' '));
            const route=cell(''); const select=document.createElement('select'); select.className='ble-route-select'; select.setAttribute('aria-label',`Bridge for ${sensor.label || sensor.sensor_id}`);
            options(select,state.bridges,sensor.bridge_device_id); route.append(select);
            select.addEventListener('change',async () => { await saveRoute(sensor,select.value,sensor.enabled); });
            cell(sensor.last_rssi == null ? '—' : `${sensor.last_rssi} dBm`);
            cell(sensor.last_received_at ? new Date(sensor.last_received_at.replace(' ','T')+'Z').toLocaleString() : 'Waiting for first sample');
            const reception=cell(''); const label=document.createElement('label'); label.className='ble-toggle'; const toggle=document.createElement('input'); toggle.type='checkbox'; toggle.checked=sensor.enabled;
            toggle.setAttribute('aria-label',`Enable reception for ${sensor.label || sensor.sensor_id}`); label.append(toggle,document.createTextNode('Enabled')); reception.append(label);
            toggle.addEventListener('change',async () => { await saveRoute(sensor,sensor.bridge_device_id,toggle.checked); });
            const management=cell(''); const remove=document.createElement('button'); remove.type='button'; remove.className='secondary'; remove.textContent='Remove sensor';
            remove.addEventListener('click',async () => {
                if (!confirm(`Remove ${sensor.label || sensor.sensor_id}? Broadcasts will be ignored until you explicitly register this sensor again.`)) return;
                await mutate(() => api(`/devices/${encodeURIComponent(sensor.device_id)}`,{method:'DELETE'}),'BLE sensor removed.');
            });
            management.append(remove);
            rows.append(row);
        });
    }
    async function load(showNotice=true) {
        const sequence=++loadSequence;
        try { const latest=await api('/ble-bridges'); if(sequence!==loadSequence) return; state=latest; render(); if(showNotice) notice('Updated.'); }
        catch(error) { if(sequence===loadSequence) notice(error.message,true); }
    }
    document.getElementById('bridgeForm').addEventListener('submit',async event => {
        event.preventDefault();
        const device=document.getElementById('bridgeDevice').value;
        await mutate(() => api(`/ble-bridges/${encodeURIComponent(device)}`,{method:'PUT',body:JSON.stringify({enabled:true})}), 'BLE bridge enabled.');
    });
    document.getElementById('sensorForm').addEventListener('submit',async event => {
        event.preventDefault();
        const body={sensor_id:document.getElementById('sensorId').value.trim()}; const label=document.getElementById('sensorLabel').value.trim(); if(label) body.label=label;
        const bridge=document.getElementById('sensorBridge').value;
        await mutate(async () => { await api(`/ble-bridges/${encodeURIComponent(bridge)}/sensors`,{method:'POST',body:JSON.stringify(body)}); event.target.reset(); }, 'Sensor registered.');
    });
    document.getElementById('bleRefresh').addEventListener('click',() => load());
    setInterval(() => { if (!document.hidden && !mutating && !document.querySelector('#bleSensors select:focus')) load(false); },30000);
    load();
});
