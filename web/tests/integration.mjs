import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import WebSocket from 'ws';

const temporary=await mkdtemp(path.join(os.tmpdir(),'sbms-fullstack-'));
Object.assign(process.env,{DB_FILE:path.join(temporary,'integration.db'),UPLOAD_DIR:path.join(temporary,'uploads'),ADMIN_EMAIL:'admin@preview.local',ADMIN_PASSWORD:'Preview123!',PREVIEW_MODE:'true',THINGSBOARD_ENABLED:'false',TTN_AUTO_SETUP_ENABLED:'false',ALERT_EMAIL_ENABLED:'false',COOKIE_SECURE:'false',TTN_APP_ID:'integration',TTN_WEBHOOK_SECRET:'integration-secret',SBMS_API_URL:'http://127.0.0.1:1'});
const {seedPreview}=await import('../server/preview.mjs');seedPreview();
const {run,get,all,closeDatabase}=await import('../server/db.mjs');
run('UPDATE sensor_profile_rules SET debounce_seconds=0,cooldown_seconds=0');const sensorEui=get("SELECT dev_eui FROM devices WHERE device_id='preview-sensor-1'").dev_eui;closeDatabase();
let app,base,admin;
let output='';const sockets=[];
async function login(email,password='Preview123!'){
  const response=await fetch(base+'/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,password})});
  assert.equal(response.status,200);const data=await response.json();return {...data,cookie:response.headers.get('set-cookie').split(';')[0]};
}
async function connect(cookie){const socket=new WebSocket(base.replace('http:','ws:')+'/ws/alarms',{headers:{...(cookie?{cookie}:{}),origin:base}});sockets.push(socket);await once(socket,'open');return socket;}
async function webhook(temperature){const response=await fetch(base+'/ttn-webhook',{method:'POST',headers:{'content-type':'application/json','x-webhook-secret':'integration-secret'},body:JSON.stringify({end_device_ids:{device_id:'preview-sensor-1',dev_eui:sensorEui,application_ids:{application_id:'integration'}},uplink_message:{f_port:1,decoded_payload:{temperature,humidity:50}}})});assert.equal(response.status,200,await response.clone().text());return response;}
before(async()=>{
  const portServer=http.createServer();portServer.listen(0,'127.0.0.1');await once(portServer,'listening');const port=portServer.address().port;await new Promise(resolve=>portServer.close(resolve));base=`http://127.0.0.1:${port}`;
  app=spawn(process.execPath,['server.mjs','--port',String(port)],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,PREVIEW_MODE:'false',SBMS_PREVIEW_MODE:'false',HOSTNAME:'127.0.0.1',NEXT_TELEMETRY_DISABLED:'1'},stdio:['ignore','pipe','pipe'],windowsHide:true});
  app.stdout.on('data',data=>{output+=data;});app.stderr.on('data',data=>{output+=data;});
  const deadline=Date.now()+30000;while(Date.now()<deadline){if(app.exitCode!==null)throw new Error(output);try{if((await fetch(base+'/healthz')).ok){admin=await login('admin@preview.local');return;}}catch{}await new Promise(resolve=>setTimeout(resolve,150));}throw new Error('Native server failed to start: '+output);
},{timeout:35000});
after(async()=>{for(const socket of sockets)socket.terminate();if(app?.exitCode===null){app.kill();await once(app,'exit');}closeDatabase();await rm(temporary,{recursive:true,force:true});});

test('the production Next.js process serves the API without a Python service',async()=>{
  const health=await (await fetch(base+'/healthz')).json();assert.equal(health.runtime,'nodejs');
  const summary=await fetch(base+'/admin/summary',{headers:{cookie:admin.cookie}});assert.equal(summary.status,200);assert.ok((await summary.json()).devices.total>=2);
  assert.equal((await fetch(base+'/me')).status,401);
});
test('React pages and all management pages are rendered by the same Node application',async()=>{
  for(const route of ['/login','/admin-login']){const response=await fetch(base+route);assert.equal(response.status,200,route);assert.match(await response.text(),/Smart Building/);}
  const site=get("SELECT id FROM sites WHERE ttn_application_id='north-campus'").id,building=get('SELECT id FROM buildings WHERE site_id=?',site).id,asset=get("SELECT id FROM assets WHERE name='Chiller 1'").id;
  const routes = [
    '/gateway-monitor', '/admin/ble-bridges', '/sensor-catalog-manager', '/firmware-module-manager', '/sensor-profile-manager',
    '/sensor-profile-editor', '/sensor-profile-editor/advanced', '/admin/provision-options', '/admin/alarms', '/admin/audit-log',
    '/alarm-settings-page', '/device-capabilities-manager', '/premises', `/premises?site=${site}`, '/monitor', `/monitor?site=${site}`,
    `/buildings/${building}`, `/assets/${asset}`, '/devices/preview-sensor-1',
  ];
  for(const route of ['/admin',...routes]){const response=await fetch(base+route,{headers:{cookie:admin.cookie}});assert.equal(response.status,200,route);const html=await response.text();assert.match(html,/System Admin/,route);assert.equal(response.headers.get('x-frame-options'),'DENY');}
  for(const route of ['/devices/missing','/buildings/999999','/assets/999999','/client-portal','/site-map-editor']){const response=await fetch(base+route,{headers:{cookie:admin.cookie}});assert.equal(response.status,404,route);}
});
test('WebSocket authentication rejects anonymous and foreign-origin connections',async()=>{
  const anonymous=await connect();const [code]=await once(anonymous,'close');assert.equal(code,1008);
  const foreign=new WebSocket(base.replace('http:','ws:')+'/ws/alarms',{headers:{cookie:admin.cookie,origin:'http://evil.test'}});sockets.push(foreign);
  const failure=await new Promise(resolve=>{foreign.on('unexpected-response',(_req,res)=>{res.resume();resolve(res.statusCode);});foreign.on('error',()=>resolve('error'));});assert.equal(failure,403);foreign.terminate();
});
test('native alarm broadcasts reach admins and close sockets of revoked sessions',async()=>{
  await fetch(base+'/users',{method:'POST',headers:{cookie:admin.cookie,'content-type':'application/json',origin:base},body:JSON.stringify({name:'Second admin',email:'second@preview.local',password:'Second123!'})});
  const second=await login('second@preview.local','Second123!');
  const a=await connect(admin.cookie),b=await connect(second.cookie);const received=[[],[]];
  [a,b].forEach((socket,i)=>socket.on('message',bytes=>received[i].push(JSON.parse(bytes))));
  await webhook(35);
  const deadline=Date.now()+3000;
  while(!received.every(list=>list.some(message=>message.type==='ALARM'))&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));
  assert.ok(received[0].some(message=>message.type==='ALARM'),JSON.stringify({received,outbox:all('SELECT * FROM native_realtime_events'),latest:get("SELECT * FROM device_latest_telemetry WHERE device_id='preview-sensor-1'"),errors:output}));assert.ok(received[1].some(message=>message.type==='ALARM'));
  const premises=await (await fetch(`${base}/sites/${get("SELECT site_id FROM devices WHERE device_id='preview-sensor-1'").site_id}/premises`,{headers:{cookie:admin.cookie}})).json();
  const sensor=premises.devices.find(device=>device.device_id==='preview-sensor-1');assert.equal(sensor.zone,'Environment lab');
  const revoke=await fetch(`${base}/users/${second.user.id}`,{method:'PUT',headers:{cookie:admin.cookie,'content-type':'application/json',origin:base},body:JSON.stringify({password:'Changed123!'})});assert.equal(revoke.status,200);
  const closed=once(b,'close');await webhook(20);assert.equal((await closed)[0],1008);
});
test('uploads, exports, security headers and browser assets require no upstream app',async()=>{
  const response=await fetch(base+'/admin/export/device-inventory.csv',{headers:{cookie:admin.cookie}});assert.equal(response.status,200);assert.match(response.headers.get('content-disposition'),/attachment/);assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.match(await response.text(),/preview-sensor-1/);
  const asset=await fetch(base+'/static/vendor/fonts.css');assert.equal(asset.status,200);assert.match(await asset.text(),/DM Sans/);
  assert.equal((await fetch(base+'/service-worker.js')).status,200);assert.equal((await fetch(base+'/openapi.json')).status,200);
  const malformed=await fetch(base+'/sites',{method:'POST',headers:{cookie:admin.cookie,'content-type':'application/json'},body:'{bad'});assert.equal(malformed.status,422);
  const logout=await fetch(base+'/logout',{headers:{cookie:admin.cookie},redirect:'manual'});assert.equal(logout.status,302);assert.equal(logout.headers.get('location'),'/login');assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
});
