import { env, integer } from './config.mjs';
import { query } from './db.mjs';

// Indoor RSSI localization for BLE trackers heard by one or more placed BLE bridges.
// Uses a log-distance path-loss model:
//   - 1 bridge: proximity at bridge position (low confidence)
//   - 2 bridges: inverse-distance-squared weighted interpolation (medium confidence)
//   - 3+ bridges: scale-free weighted multilateration initialized at weighted centroid (high confidence)
// Works in both floor-plan pixel coordinates and site-map lon/lat without requiring
// a calibrated pixels-per-meter factor.

/** Converts RSSI (dBm) into a relative distance estimate (meters) via log-distance path loss. */
export function rssiToDistance(rssi, txPower = Number(env('BLE_TX_POWER_DBM', '-59')), pathLossN = Number(env('BLE_PATH_LOSS_N', '2.5'))) {
  const n = Number.isFinite(pathLossN) && pathLossN > 0.5 ? pathLossN : 2.5;
  const p0 = Number.isFinite(txPower) ? txPower : -59;
  const clamped = Math.max(-120, Math.min(-20, Number(rssi)));
  return Math.max(0.25, Math.pow(10, (p0 - clamped) / (10 * n)));
}

/** Ray-casting point-in-polygon test (same convention as frontend types.ts). */
export function pointInPolygon(x, y, polygon) {
  const ring = polygon?.coordinates?.[0];
  if (!Array.isArray(ring) || ring.length < 4) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Pure position estimator from placed bridge sightings.
 * Each sighting: { bridge_device_id, rssi, x, y, building_id, floor_id, age_seconds? }.
 * Returns { building_id, floor_id, x, y, bridge_count, confidence, spread, bridges } or null.
 */
export function estimatePosition(sightings, { txPower, pathLossN } = {}) {
  const valid = sightings
    .filter(s => s && Number.isFinite(Number(s.x)) && Number.isFinite(Number(s.y)) && Number.isFinite(Number(s.rssi)))
    .map(s => {
      const distance = rssiToDistance(s.rssi, txPower, pathLossN);
      const age = Math.max(0, Number(s.age_seconds || 0));
      // Mild freshness decay so older sightings carry slightly less weight.
      const freshness = Math.exp(-age / 120);
      const weight = freshness / Math.max(distance * distance, 0.25);
      return { ...s, x: Number(s.x), y: Number(s.y), rssi: Number(s.rssi), distance, weight };
    });

  if (!valid.length) return null;

  // Pick the floor (or site map when floor_id is null) with the highest total signal weight.
  const byFloor = new Map();
  for (const s of valid) {
    const key = s.floor_id ?? '__site__';
    if (!byFloor.has(key)) byFloor.set(key, { floor_id: s.floor_id ?? null, building_id: s.building_id ?? null, totalWeight: 0, maxRssi: -999, items: [] });
    const group = byFloor.get(key);
    group.totalWeight += s.weight;
    if (s.rssi > group.maxRssi) group.maxRssi = s.rssi;
    group.items.push(s);
  }
  const best = [...byFloor.values()].sort((a, b) => b.totalWeight - a.totalWeight || b.maxRssi - a.maxRssi)[0];
  const group = best.items.sort((a, b) => b.rssi - a.rssi);
  const count = group.length;

  // Weighted centroid (exact for 1 bridge, weighted interpolation for 2, initial guess for 3+).
  let sumW = 0, cx = 0, cy = 0;
  for (const s of group) {
    sumW += s.weight;
    cx += s.weight * s.x;
    cy += s.weight * s.y;
  }
  let x = cx / sumW;
  let y = cy / sumW;

  if (count >= 3) {
    // Estimate an initial coordinate-units-per-meter scale from bridge pairs, then
    // refine (x, y, scale) with damped Gauss-Newton multilateration.
    const scales = [];
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        const sep = Math.hypot(group[i].x - group[j].x, group[i].y - group[j].y);
        const sumD = group[i].distance + group[j].distance;
        if (sep > 1e-6 && sumD > 0) scales.push(sep / sumD);
      }
    }
    scales.sort((a, b) => a - b);
    let scale = scales.length ? scales[Math.floor(scales.length / 2)] : 1;
    const minScale = scale * 0.25;
    const maxScale = scale * 4;

    // Bounding box of bridges (+20% margin) to prevent noisy RSSI from diverging.
    const xs = group.map(s => s.x), ys = group.map(s => s.y);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const padX = Math.max((maxX - minX) * 0.25, 1e-5);
    const padY = Math.max((maxY - minY) * 0.25, 1e-5);

    const lambda = 1e-3;
    for (let iter = 0; iter < 20; iter++) {
      // 3x3 normal equations for [dx, dy, dScale]
      const A = [[lambda, 0, 0], [0, lambda, 0], [0, 0, lambda]];
      const b = [0, 0, 0];
      for (const s of group) {
        const rx = x - s.x;
        const ry = y - s.y;
        const dist = Math.hypot(rx, ry) || 1e-6;
        const residual = dist - scale * s.distance;
        const j0 = rx / dist;
        const j1 = ry / dist;
        const j2 = -s.distance;
        const J = [j0, j1, j2];
        for (let r = 0; r < 3; r++) {
          b[r] -= s.weight * J[r] * residual;
          for (let c = 0; c < 3; c++) A[r][c] += s.weight * J[r] * J[c];
        }
      }
      const delta = solve3x3(A, b);
      if (!delta) break;
      x = Math.max(minX - padX, Math.min(maxX + padX, x + delta[0]));
      y = Math.max(minY - padY, Math.min(maxY + padY, y + delta[1]));
      scale = Math.max(minScale, Math.min(maxScale, scale + delta[2]));
      if (Math.hypot(delta[0], delta[1]) < 1e-4) break;
    }
  }

  // Round appropriately: pixels on a floor plan, 7 decimals for lon/lat on site map.
  const isFloor = best.floor_id != null;
  const rx = isFloor ? Math.round(x) : Number(x.toFixed(7));
  const ry = isFloor ? Math.round(y) : Number(y.toFixed(7));
  const confidence = count >= 4 ? 'very_high' : count === 3 ? 'high' : count === 2 ? 'medium' : 'low';

  return {
    building_id: best.building_id,
    floor_id: best.floor_id,
    x: rx,
    y: ry,
    bridge_count: count,
    confidence,
    bridges: group.map(s => ({ bridge_device_id: s.bridge_device_id, rssi: s.rssi })),
  };
}

function solve3x3(M, v) {
  const a = M.map((row, i) => [...row, v[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    if (Math.abs(a[pivot][col]) < 1e-12) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    for (let r = col + 1; r < 3; r++) {
      const factor = a[r][col] / a[col][col];
      for (let c = col; c < 4; c++) a[r][c] -= factor * a[col][c];
    }
  }
  const out = [0, 0, 0];
  for (let r = 2; r >= 0; r--) {
    let sum = a[r][3];
    for (let c = r + 1; c < 3; c++) sum -= a[r][c] * out[c];
    out[r] = sum / a[r][r];
    if (!Number.isFinite(out[r])) return null;
  }
  return out;
}

/** Loads recent sightings from placed bridges for a tracker and computes its indoor position + zone. */
export async function locateTracker(applicationId, deviceId, at = new Date(), referenceRssi) {
  const windowSeconds = Math.max(10, integer('BLE_TRACKER_WINDOW_SECONDS', 120));
  const cutoff = new Date(at.getTime() - windowSeconds * 1000);
  const rows = await query(
    `SELECT s.bridge_device_id, s.rssi, s.observed_at, s.sample_age, b.building_id, b.floor_id, b.x, b.y
     FROM pulse.ble_sightings s
     JOIN pulse.end_devices b ON b.application_id=s.application_id AND b.device_id=s.bridge_device_id
     WHERE s.application_id=$1 AND s.device_id=$2 AND s.observed_at >= $3
       AND b.role='ble_bridge' AND b.placed AND b.x IS NOT NULL AND b.y IS NOT NULL`,
    [applicationId, deviceId, cutoff],
  );
  const sightings = rows.map(r => ({
    bridge_device_id: r.bridge_device_id,
    rssi: Number(r.rssi),
    building_id: r.building_id,
    floor_id: r.floor_id,
    x: Number(r.x),
    y: Number(r.y),
    age_seconds: Math.max(0, (at.getTime() - new Date(r.observed_at).getTime()) / 1000) + Number(r.sample_age || 0),
  })).filter(s => s.age_seconds <= windowSeconds);
  const estimate = estimatePosition(sightings, { txPower: referenceRssi });
  if (!estimate) return null;

  // Match the estimated point against zones on the same floor (or site map).
  const zones = estimate.floor_id
    ? await query('SELECT id, geometry FROM pulse.zones WHERE application_id=$1 AND floor_id=$2', [applicationId, estimate.floor_id])
    : await query('SELECT id, geometry FROM pulse.zones WHERE application_id=$1 AND floor_id IS NULL', [applicationId]);
  const zone = zones.find(z => pointInPolygon(estimate.x, estimate.y, z.geometry));
  return { ...estimate, zone_id: zone?.id ?? null };
}
