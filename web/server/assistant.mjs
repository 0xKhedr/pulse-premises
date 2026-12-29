import { RIGHTS, requireRights } from './auth.mjs';
import { env } from './config.mjs';
import { query } from './db.mjs';
import { check } from './errors.mjs';
import { buildDashboard, computeKpi, loadSettings, METRICS, pickMetric, scopedDevices } from './dashboards.mjs';

// Smart Building Assistant: offline, rule-based helper + live PostgreSQL analytics
// + optional local Ollama fallback (ASSISTANT_LLM_URL / ASSISTANT_LLM_MODEL).
// Never writes to the database directly: mutating actions return proposals that
// the browser executes through existing /api/v3/pulse/* endpoints after user confirmation.

const MAX_MESSAGE = 500;

const GUIDE = [
  {
    id: 'page-overview',
    page: '/admin',
    title: 'Operations overview',
    keywords: ['overview', 'home', 'summary', 'portfolio', 'reports', 'csv'],
    body: 'The **Overview** page shows live counts across your sites, buildings, floors, zones, assets, devices and gateways, plus quick links to management tools and CSV reports.',
    actions: [{ type: 'navigate', label: 'Open Overview', url: '/admin' }],
  },
  {
    id: 'page-dashboards',
    page: '/dashboards',
    title: 'Statistics & Dashboards',
    keywords: ['statistics', 'dashboards', 'analytics', 'energy', 'environment', 'occupancy', 'safety', 'comfort', 'tariff', 'cost', 'kwh', 'charts', 'trends'],
    body: 'Open **Statistics** (`/dashboards`) for time-series charts, period comparisons, comfort score, energy & cost estimates, occupancy trends, safety cards, CSV reports and configurable thresholds/tariffs.',
    actions: [
      { type: 'navigate', label: 'Open Statistics', url: '/dashboards' },
      { type: 'navigate', label: 'Energy tab', url: '/dashboards?tab=energy' },
    ],
  },
  {
    id: 'page-premises',
    page: '/premises',
    title: 'Premises map & editor',
    keywords: ['premises', 'monitor', 'live', 'map', 'real-time', 'realtime', 'sse', 'readings', 'site', 'building', 'floor', 'zone', 'asset', 'floorplan', 'footprint', 'place', 'drag', 'upload'],
    body: 'Use **Premises** (`/premises`) to monitor live site GPS maps and interactive floor plans over SSE, inspect sensor readings and tracker fixes, create sites (TTS applications), draw building footprints and zones, upload floor plans, create assets, and drag devices or gateways onto maps.',
    actions: [{ type: 'navigate', label: 'Open Premises', url: '/premises' }],
  },
  {
    id: 'page-devices',
    page: '/device-capabilities-manager',
    title: 'Devices & Enrollment',
    keywords: ['device', 'devices', 'sensor', 'enroll', 'enrollment', 'join', 'downlink', 'profile', 'icon', 'name', 'add'],
    body: 'In **Devices** (`/device-capabilities-manager`), view inventory, assign sensor profiles, rename devices, toggle BLE indoor tracker mode, send LoRaWAN downlinks, or switch to the **Enrollment** tab to open a join window and approve new nodes.',
    actions: [
      { type: 'navigate', label: 'Open Devices', url: '/device-capabilities-manager' },
      { type: 'navigate', label: 'Open Enrollment', url: '/device-capabilities-manager?tab=enrollment' },
    ],
  },
  {
    id: 'page-ble',
    page: '/admin/ble-bridges',
    title: 'Intermediate gateways & Indoor RSSI trackers',
    keywords: ['ble', 'bluetooth', 'bridge', 'bridges', 'tracker', 'trackers', 'rssi', 'indoor', 'tracking', 'localization', 'trilateration'],
    body: 'In **Intermediate gateways** (`/admin/ble-bridges`), enable joined LilyGO LoRaWAN nodes as BLE bridges and manage BLE sensors. Toggle **Indoor tracker** mode on any BLE device to estimate its floor & (x, y) position from RSSI across all placed bridges (1 bridge = proximity, 2 = weighted interpolation, 3+ = multilateration).',
    actions: [{ type: 'navigate', label: 'Open Intermediate gateways', url: '/admin/ble-bridges' }],
  },
  {
    id: 'page-gateways',
    page: '/gateway-monitor',
    title: 'Gateways',
    keywords: ['gateway', 'gateways', 'lorawan', 'basics station', 'udp', 'connection key', 'eui'],
    body: '**Gateways** (`/gateway-monitor`) shows live TTS gateway health and the gateway approval inbox for unregistered gateways attempting to connect.',
    actions: [{ type: 'navigate', label: 'Open Gateways', url: '/gateway-monitor' }],
  },
  {
    id: 'page-alarms',
    page: '/admin/alarms',
    title: 'Alerts & email notifications',
    keywords: ['alarm', 'alarms', 'alert', 'alerts', 'acknowledge', 'resolve', 'threshold', 'override', 'settings', 'email', 'mail', 'smtp', 'recipients', 'template'],
    body: 'View, filter, acknowledge, resolve, and mail alerts in **Alerts** (`/admin/alarms`), configure per-device threshold overrides in **Settings** (`/admin/alarms?tab=settings`), and manage recipients, templates, and test emails in **Email alerts** (`/admin/alarms?tab=email`).',
    actions: [
      { type: 'navigate', label: 'Open Alerts', url: '/admin/alarms' },
      { type: 'navigate', label: 'Alert settings', url: '/admin/alarms?tab=settings' },
      { type: 'navigate', label: 'Email alerts', url: '/admin/alarms?tab=email' },
    ],
  },
  {
    id: 'page-profiles',
    page: '/sensor-profile-manager',
    title: 'Sensor profiles',
    keywords: ['profile', 'profiles', 'decoder', 'formatter'],
    body: 'Manage telemetry schemas, alert rules and TTS payload formatters in **Sensor profiles** (`/sensor-profile-manager`).',
    actions: [{ type: 'navigate', label: 'Open Sensor profiles', url: '/sensor-profile-manager' }],
  },
  {
    id: 'page-audit',
    page: '/admin/audit-log',
    title: 'Audit log',
    keywords: ['audit', 'log', 'history', 'events', 'csv'],
    body: 'Review administrative actions and export event history as CSV in **Audit log** (`/admin/audit-log`).',
    actions: [
      { type: 'navigate', label: 'Open Audit log', url: '/admin/audit-log' },
    ],
  },
];

const PAGE_ALIASES = [
  [['energy dashboard', 'energy tab', 'energy'], '/dashboards?tab=energy', 'Energy dashboard'],
  [['environment dashboard', 'environment tab', 'environment'], '/dashboards?tab=environment', 'Environment dashboard'],
  [['occupancy dashboard', 'occupancy tab', 'occupancy'], '/dashboards?tab=occupancy', 'Occupancy dashboard'],
  [['safety dashboard', 'safety tab', 'safety'], '/dashboards?tab=safety', 'Safety dashboard'],
  [['reports tab', 'reports'], '/dashboards?tab=reports', 'Reports'],
  [['dashboard settings'], '/dashboards?tab=settings', 'Dashboard settings'],
  [['statistics', 'dashboards', 'analytics'], '/dashboards', 'Statistics & Dashboards'],
  [['premises', 'site map', 'floor plan', 'placement', 'live floor', 'monitor', 'live map'], '/premises', 'Premises'],
  [['enrollment', 'enroll'], '/device-capabilities-manager?tab=enrollment', 'Device enrollment'],
  [['devices', 'device list'], '/device-capabilities-manager', 'Devices'],
  [['ble', 'bridges', 'intermediate gateways', 'trackers'], '/admin/ble-bridges', 'Intermediate gateways'],
  [['gateways', 'gateway monitor'], '/gateway-monitor', 'Gateways'],
  [['email alerts', 'mail alerts', 'recipients', 'email template'], '/admin/alarms?tab=email', 'Email alerts'],
  [['alert settings', 'alarm settings', 'overrides'], '/admin/alarms?tab=settings', 'Alert settings'],
  [['alerts', 'alarms'], '/admin/alarms', 'Alerts'],
  [['profiles', 'sensor profiles'], '/sensor-profile-manager', 'Sensor profiles'],
  [['audit log', 'audit'], '/admin/audit-log', 'Audit log'],
  [['overview', 'home'], '/admin', 'Overview'],
];

const METRIC_WORDS = [
  ['temperature', ['temperature', 'temp', 'hot', 'cold', 'warm']],
  ['humidity', ['humidity', 'humid', 'moisture']],
  ['co2', ['co2', 'carbon', 'air quality', 'ventilation']],
  ['pm25', ['pm25', 'pm2.5', 'particulate', 'dust']],
  ['lux', ['lux', 'light', 'illuminance', 'brightness']],
  ['occupancy', ['occupancy', 'people', 'occupants', 'crowded']],
  ['power_w', ['power', 'watt', 'watts', 'load']],
  ['energy_kwh', ['energy', 'kwh', 'electricity', 'consumption']],
  ['water_lpm', ['water', 'flow']],
];

function fold(s) {
  return String(s || '').toLowerCase().replace(/₂/g, '2').replace(/pm2\.5/g, 'pm25').trim();
}

function detectRange(text) {
  if (/\b(1\s*h|last hour|past hour)\b/.test(text)) return '1h';
  if (/\b(7\s*d|week|7 days)\b/.test(text)) return '7d';
  if (/\b(30\s*d|month|30 days)\b/.test(text)) return '30d';
  return '24h';
}

function searchGuide(text) {
  const words = fold(text).split(/[^a-z0-9]+/).filter(w => w.length > 2);
  if (!words.length) return null;
  let best = null, bestScore = 0;
  for (const item of GUIDE) {
    let score = 0;
    const hay = `${item.title} ${item.keywords.join(' ')} ${item.body}`.toLowerCase();
    for (const w of words) {
      if (item.keywords.some(k => k === w || k.includes(w))) score += 3;
      else if (hay.includes(w)) score += 1;
    }
    if (score > bestScore) { bestScore = score; best = item; }
  }
  return bestScore >= 2 ? best : null;
}

async function askOllama(question, contextText) {
  const baseUrl = env('ASSISTANT_LLM_URL');
  const model = env('ASSISTANT_LLM_MODEL', 'llama3.2');
  if (!baseUrl) return null;
  try {
    const resp = await fetch(`${baseUrl.replace(/\/$/, '')}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        prompt: `You are the Smart Building Assistant. Answer concisely using ONLY this guide context:\n\n${contextText}\n\nQuestion: ${question}`,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    return typeof data.response === 'string' && data.response.trim() ? data.response.trim() : null;
  } catch {
    return null;
  }
}

export function suggestionsFor(page = '') {
  const clean = String(page || '').split('?')[0];
  if (clean.startsWith('/dashboards')) {
    return ['Average temperature today', 'Energy usage this week', 'Show active alerts', 'How do I set electricity tariff?'];
  }
  if (clean.startsWith('/admin/ble-bridges')) {
    return ['Show indoor trackers', 'How does RSSI tracking work?', 'How many devices are offline?', 'Open Premises'];
  }
  if (clean.startsWith('/admin/alarms')) {
    return ['Show active alerts', 'Acknowledge the latest alert', 'Open Alert settings', 'How many devices are offline?'];
  }
  return ['What can I do on this page?', 'Show active alerts', 'How many devices are offline?', 'Average temperature today'];
}

export async function answerQuestion(context, { message, page = '', application_id: appId = null }) {
  const raw = String(message || '').trim().slice(0, MAX_MESSAGE);
  const text = fold(raw);

  // 1. Greetings & help
  if (/^(hi|hello|hey|good morning|good afternoon|help|what can you do)\b/.test(text)) {
    return {
      kind: 'help',
      reply: 'Hello! I am the **Smart Building Assistant**. I can answer questions about the platform, query live sensor & alert data for your selected site, and propose guided actions (always asking for confirmation first).',
      suggestions: suggestionsFor(page),
    };
  }

  // 2. Current page help
  if (/(what is this page|what can i do (on|here)|help with this page|explain this page)/.test(text)) {
    const clean = String(page || '').split('?')[0];
    const match = GUIDE.find(g => g.page === clean || (clean.startsWith('/sites/') && g.page === '/premises')) || GUIDE[0];
    return {
      kind: 'knowledge',
      reply: match.body,
      source: { title: match.title },
      actions: match.actions,
      suggestions: suggestionsFor(page),
    };
  }

  // 3. Direct navigation ("open ...", "go to ...")
  if (/^(open|go to|show me|navigate to|take me to)\b/.test(text)) {
    for (const [aliases, url, label] of PAGE_ALIASES) {
      if (aliases.some(a => text.includes(a))) {
        return {
          kind: 'action',
          reply: `Opening **${label}**.`,
          auto: true,
          actions: [{ type: 'navigate', label: `Open ${label}`, url }],
          suggestions: suggestionsFor(url),
        };
      }
    }
  }

  // 4. Site-scoped live data & guided actions
  if (appId) {
    await requireRights(context, appId, RIGHTS.devicesRead);

    // Acknowledge / resolve latest alarm proposal
    if (/(acknowledge|ack|resolve).*(alarm|alert)/.test(text)) {
      const action = /resolve/.test(text) ? 'resolve' : 'acknowledge';
      const open = await query(
        `SELECT id, device_id, alarm_message, severity FROM pulse.alarms
         WHERE application_id=$1 AND resolved_at IS NULL ${action === 'acknowledge' ? 'AND acknowledged_at IS NULL' : ''}
         ORDER BY created_at DESC LIMIT 1`,
        [appId],
      );
      if (!open.length) {
        return { kind: 'data', reply: `There are no open alerts to ${action} on site **${appId}**.`, suggestions: ['Show active alerts', 'Open Statistics'] };
      }
      const a = open[0];
      return {
        kind: 'action',
        reply: `I found an open **${a.severity || 'warning'}** alert on \`${a.device_id}\`: _${a.alarm_message}_.\n\nConfirm below to **${action}** it.`,
        actions: [
          {
            type: 'api',
            label: `${action === 'resolve' ? 'Resolve' : 'Acknowledge'} alert on ${a.device_id}`,
            method: 'POST',
            url: `/api/v3/pulse/applications/${encodeURIComponent(appId)}/alarms/${encodeURIComponent(a.id)}/${action}`,
            body: {},
            confirm: true,
          },
        ],
      };
    }

    // Open enrollment window proposal
    if (/(open|start).*(enrollment|join|scan)/.test(text)) {
      return {
        kind: 'action',
        reply: `Ready to open a 10-minute over-the-air LoRaWAN enrollment window for site **${appId}**. Confirm to start listening for join requests.`,
        actions: [
          {
            type: 'api',
            label: 'Open 10-minute enrollment window',
            method: 'POST',
            url: `/api/v3/pulse/applications/${encodeURIComponent(appId)}/enrollment/open`,
            body: { seconds: 600 },
            confirm: true,
          },
          { type: 'navigate', label: 'Open Enrollment tab', url: '/device-capabilities-manager?tab=enrollment' },
        ],
      };
    }

    // Active alerts status
    if (/(active|open|current|show|list).*(alarm|alert)/.test(text) || /^(alarms?|alerts?)\??$/.test(text)) {
      const open = await query(
        `SELECT device_id, severity, alarm_message, created_at FROM pulse.alarms
         WHERE application_id=$1 AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 5`,
        [appId],
      );
      if (!open.length) {
        return { kind: 'data', reply: `All clear — there are **0 active alerts** on site **${appId}**.`, actions: [{ type: 'navigate', label: 'Open Alerts', url: '/admin/alarms' }] };
      }
      const lines = open.map(a => `- \`${a.device_id}\` (**${a.severity || 'warning'}**): ${a.alarm_message}`);
      return {
        kind: 'data',
        reply: `Found **${open.length}** active alert(s) on **${appId}**:\n${lines.join('\n')}`,
        actions: [{ type: 'navigate', label: 'Open Alerts', url: '/admin/alarms' }],
        suggestions: ['Acknowledge the latest alert', 'Resolve the latest alert'],
      };
    }

    // Offline / online device counts
    if (/(offline|online|stale|how many devices|device status)/.test(text)) {
      const cfg = await loadSettings();
      const devs = await scopedDevices(appId);
      const nowMs = Date.now();
      const online = devs.filter(d => d.last_seen_at && (nowMs - new Date(d.last_seen_at).getTime()) / 1000 <= cfg.freshness_seconds).length;
      const offline = devs.length - online;
      return {
        kind: 'data',
        reply: `Site **${appId}** has **${devs.length}** device(s): **${online}** online and **${offline}** offline/stale (freshness window: ${cfg.freshness_seconds}s).`,
        actions: [{ type: 'navigate', label: 'Open Devices', url: '/device-capabilities-manager' }],
      };
    }

    // Indoor trackers summary
    if (/(tracker|trackers|rssi tracking|indoor position)/.test(text)) {
      const devs = (await scopedDevices(appId)).filter(d => d.role === 'ble_tracker');
      if (!devs.length) {
        return {
          kind: 'data',
          reply: `No BLE indoor trackers are enabled on **${appId}** yet. Toggle **Indoor tracker** mode on any BLE device under **Intermediate gateways** or **Devices**.`,
          actions: [{ type: 'navigate', label: 'Open Intermediate gateways', url: '/admin/ble-bridges' }],
        };
      }
      const lines = devs.map(d => {
        const bridges = d.telemetry?.tracking_bridge_count ?? 0;
        const conf = d.telemetry?.tracking_confidence ?? 'none';
        const place = [d.building_name, d.floor_name, d.zone_name].filter(Boolean).join(' › ') || 'Unplaced';
        return `- **${d.name || d.device_id}** (\`${d.device_id}\`): ${place} · ${bridges} bridge(s) (${conf})`;
      });
      return {
        kind: 'data',
        reply: `**${devs.length}** indoor tracker(s) on **${appId}**:\n${lines.join('\n')}`,
        actions: [{ type: 'navigate', label: 'Open Premises', url: '/premises' }],
      };
    }

    // Live metric query (temperature, humidity, CO2, PM2.5, occupancy, power, energy, water)
    const metricHit = METRIC_WORDS.find(([, words]) => words.some(w => text.includes(w)));
    if (metricHit) {
      const [metric] = metricHit;
      const range = detectRange(text);
      if (metric === 'energy_kwh') {
        const energy = await buildDashboard(appId, 'energy', { range });
        const kwh = energy.kpis.energy_kwh.value;
        const cost = energy.kpis.cost.value;
        const reply = kwh == null
          ? `No energy readings recorded for **${appId}** in the last **${range}**.`
          : `Energy consumption on **${appId}** (${range}): **${kwh} kWh**${cost != null ? ` (est. **${cost} ${energy.kpis.cost.currency}**)` : ''}.`;
        return {
          kind: 'data',
          reply,
          actions: [{ type: 'navigate', label: 'Open Energy dashboard', url: '/dashboards?tab=energy' }],
        };
      }
      const cfg = await loadSettings();
      const devs = await scopedDevices(appId);
      const kpi = computeKpi(devs, metric, cfg);
      const m = METRICS[metric];
      if (/(highest|max|warmest|hottest|worst)/.test(text)) {
        const ranked = devs
          .map(d => ({ name: d.zone_name || d.floor_name || d.name || d.device_id, v: pickMetric(d.telemetry, metric) }))
          .filter(item => item.v != null)
          .sort((a, b) => b.v - a.v);
        if (ranked.length) {
          return {
            kind: 'data',
            reply: `Highest **${m.label}** on **${appId}**: **${ranked[0].name}** at **${ranked[0].v} ${m.unit}**.`,
            actions: [{ type: 'navigate', label: 'Open Statistics', url: '/dashboards' }],
          };
        }
      }
      const reply = kpi.value == null
        ? `No live **${m.label}** readings on **${appId}** right now (state: \`${kpi.state}\`).`
        : `Current **${m.label}** on **${appId}**: **${kpi.value} ${m.unit}** across **${kpi.n}** live sensor(s)${kpi.status ? ` (status: **${kpi.status}**)` : ''}.`;
      return {
        kind: 'data',
        reply,
        actions: [{ type: 'navigate', label: 'Open Statistics', url: '/dashboards' }],
      };
    }
  }

  // 5. Website guide search
  const hit = searchGuide(text);
  if (hit) {
    return {
      kind: 'knowledge',
      reply: hit.body,
      source: { title: hit.title },
      actions: hit.actions,
      suggestions: suggestionsFor(page),
    };
  }

  // 6. Optional local Ollama fallback
  const llm = await askOllama(raw, GUIDE.map(g => `### ${g.title}\n${g.body}`).join('\n\n'));
  if (llm) {
    return { kind: 'knowledge', reply: llm, source: { title: 'Local AI' }, suggestions: suggestionsFor(page) };
  }

  return {
    kind: 'fallback',
    reply: 'I did not catch that yet. Try asking about live sensor metrics (temperature, CO₂, energy, occupancy), active alerts, indoor trackers, or how to use any page.',
    suggestions: suggestionsFor(page),
  };
}

export function assistantRoutes(add) {
  add('GET', '/assistant/suggestions', async context => ({
    suggestions: suggestionsFor(context.query.get('page') || ''),
  }));

  add('POST', '/assistant/chat', async context => {
    const message = context.body.message;
    check(typeof message === 'string' && message.trim().length > 0, 'message is required');
    return answerQuestion(context, {
      message,
      page: typeof context.body.page === 'string' ? context.body.page : '',
      application_id: typeof context.body.application_id === 'string' && context.body.application_id ? context.body.application_id : null,
    });
  });
}
