import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderFloorPlanPng } from '../server/mock-floorplans.mjs';
import { MOCK_APP_IDS } from '../server/mock-data.mjs';
import { ID_PATTERN } from '../server/ids.mjs';

test('mock site identifiers are valid TTS/Pulse identifiers with mock- prefix', () => {
  assert.ok(MOCK_APP_IDS.length >= 3);
  for (const id of MOCK_APP_IDS) {
    assert.ok(id.startsWith('mock-'), `${id} must start with mock-`);
    assert.match(id, ID_PATTERN);
  }
});

test('renderFloorPlanPng generates a valid 1200x800 PNG buffer', async () => {
  const png = await renderFloorPlanPng({
    title: 'Test Floor',
    subtitle: 'Unit test plan',
    rooms: [{ x: 80, y: 80, w: 400, h: 300, label: 'Lab A', sub: 'Sensors' }],
    corridors: [{ x: 480, y: 80, w: 80, h: 300 }],
    fixtures: [{ kind: 'desk-grid', x: 100, y: 150, rows: 2, cols: 2, dw: 80, dh: 40, gapX: 20, gapY: 20 }],
  });
  assert.equal(png.width, 1200);
  assert.equal(png.height, 800);
  assert.ok(Buffer.isBuffer(png.data));
  // PNG magic bytes: 89 50 4E 47
  assert.equal(png.data[0], 0x89);
  assert.equal(png.data[1], 0x50);
  assert.equal(png.data[2], 0x4e);
  assert.equal(png.data[3], 0x47);
});
