#pragma once

static const char calibrationPage[] = R"HTML(
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LCD calibration</title>
<style>
  body { margin: 24px auto; padding: 0 16px; max-width: 680px; font: 16px system-ui, sans-serif; }
  canvas { display: block; width: 100%; max-width: 640px; height: auto; background: #222; touch-action: none; cursor: crosshair; }
  button { font: inherit; padding: 7px 12px; margin: 4px 4px 4px 0; }
  output { font-weight: bold; }
</style>
<h1>LCD calibration</h1>
<p>Refresh the photo, then draw a green crop around the full number area. Save to start automatic BLE readings. The camera resumes after restart. Change the 20-second default in Pulse under Configuration.</p>
<canvas id="preview" width="320" height="240" aria-label="Camera snapshot with crop outline"></canvas>
<p id="coordinates"></p>
<button id="refresh" disabled>Refresh photo</button>
<button id="reset" disabled>Use default</button>
<button id="save" disabled>Save crop and start readings</button>
<button id="test" disabled>Test saved crop</button>
<button id="boxes" disabled>Show digit boxes</button>
<p id="status" role="status">Loading calibration...</p>
<p>Reading <output id="reading">-</output></p>
<button id="send" disabled>Send reading to main node over BLE</button>
<p><a href="/">Camera controls</a></p>
<script>
const canvas = document.querySelector('#preview');
const ctx = canvas.getContext('2d');
const coordinates = document.querySelector('#coordinates');
const refresh = document.querySelector('#refresh');
const reset = document.querySelector('#reset');
const save = document.querySelector('#save');
const test = document.querySelector('#test');
const showBoxes = document.querySelector('#boxes');
const send = document.querySelector('#send');
const status = document.querySelector('#status');
const reading = document.querySelector('#reading');
let current, defaults, saved, photo, start, pointer, beforeDrag;
let busy = false;
let digitBoxes = [];

function valid(box) {
  return box.width >= 16 && box.height >= 24;
}

function matchesSaved() {
  return saved && ['x', 'y', 'width', 'height'].every(key => saved[key] === current[key]);
}

function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (photo) ctx.drawImage(photo, 0, 0);
  if (current) {
    const {x, y, width, height} = current;
    ctx.strokeStyle = '#38ff76';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + .5, y + .5, Math.max(0, width - 1), Math.max(0, height - 1));
    ctx.strokeStyle = '#ffcb45';
    for (const [left, top, w, h] of digitBoxes) {
      ctx.strokeRect(left + .5, top + .5, w - 1, h - 1);
    }
    coordinates.textContent = 'x=' + x + ', y=' + y + ', width=' + width + ', height=' + height;
  }
  refresh.disabled = busy || !current;
  reset.disabled = busy || !current;
  save.disabled = busy || !photo || !current || !valid(current);
  test.disabled = busy || !current || !matchesSaved();
  showBoxes.disabled = test.disabled;
  send.disabled = busy || !/^-?\d+(\.\d+)?$/.test(reading.textContent.trim());
}

async function request(path, options) {
  const response = await fetch(path, {cache: 'no-store', ...options});
  if (!response.ok) throw new Error(await response.text());
  return response;
}

async function operation(action) {
  if (busy) return;
  busy = true;
  draw();
  try {
    await action();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    draw();
  }
}

async function displayPhoto(response) {
  const next = await createImageBitmap(await response.blob());
  if (next.width !== canvas.width || next.height !== canvas.height) {
    next.close();
    if (photo) photo.close();
    photo = null;
    throw new Error('Set the camera resolution to QVGA (320 x 240), then refresh the photo.');
  }
  if (photo) photo.close();
  photo = next;
}

async function capture() {
  digitBoxes = [];
  reading.textContent = '-';
  status.textContent = 'Capturing photo...';
  await displayPhoto(await request('/capture'));
  status.textContent = matchesSaved() ? 'Showing saved crop.' : 'Review the crop, then save it to start automatic readings.';
}

async function detect() {
  digitBoxes = [];
  draw();
  reading.textContent = '-';
  status.textContent = 'Reading the display on the camera...';
  reading.textContent = await (await request('/reading')).text();
  status.textContent = 'Saved crop is active. The hotspot stays on while automatic BLE readings run.';
}

async function detectWithBoxes() {
  digitBoxes = [];
  reading.textContent = '-';
  status.textContent = 'Finding digits on the camera...';
  draw();
  const response = await request('/calibration/boxes');
  const boxes = JSON.parse(response.headers.get('X-LCD-Boxes'));
  const value = response.headers.get('X-LCD-Reading');
  await displayPhoto(response);
  digitBoxes = boxes;
  reading.textContent = value;
  status.textContent = boxes.length ? 'Yellow boxes show the recognized digits.' : 'No confident digit boxes for this frame.';
}

function imagePoint(event) {
  const bounds = canvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(canvas.width, Math.round((event.clientX - bounds.left) * canvas.width / bounds.width))),
    y: Math.max(0, Math.min(canvas.height, Math.round((event.clientY - bounds.top) * canvas.height / bounds.height)))
  };
}

canvas.addEventListener('pointerdown', event => {
  if (busy || !photo || pointer !== undefined || event.button !== 0) return;
  beforeDrag = current;
  pointer = event.pointerId;
  start = imagePoint(event);
  canvas.setPointerCapture(pointer);
});
function updateDrag(event) {
  const end = imagePoint(event);
  digitBoxes = [];
  current = {
    x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y)
  };
  reading.textContent = '-';
  draw();
}
canvas.addEventListener('pointermove', event => {
  if (event.pointerId === pointer) updateDrag(event);
});
canvas.addEventListener('pointerup', event => {
  if (event.pointerId !== pointer) return;
  updateDrag(event);
  pointer = undefined;
  if (!valid(current)) {
    current = beforeDrag;
    status.textContent = 'Draw a crop at least 16 pixels wide and 24 pixels high.';
  } else {
    status.textContent = 'Review the crop, then save it to start automatic readings.';
  }
  draw();
});
canvas.addEventListener('lostpointercapture', () => {
  if (pointer === undefined) return;
  pointer = undefined;
  current = beforeDrag;
  draw();
});

refresh.onclick = () => operation(capture);
reset.onclick = () => {
  current = {...defaults};
  digitBoxes = [];
  reading.textContent = '-';
  status.textContent = 'Default crop selected.';
  draw();
};
save.onclick = () => operation(async () => {
  const {x, y, width, height} = current;
  await request('/calibration/crop', {
    method: 'POST',
    headers: {'Content-Type': 'text/plain'},
    body: [x, y, width, height].join(',')
  });
  saved = {...current};
  reading.textContent = '-';
  status.textContent = 'Crop saved. Hotspot remains on; automatic BLE readings are starting.';
  draw();
});
test.onclick = () => operation(detect);
showBoxes.onclick = () => operation(detectWithBoxes);
send.onclick = () => operation(async () => {
  const value = reading.textContent.trim();
  if (!/^-?\d+(\.\d+)?$/.test(value)) {
    throw new Error('Get a valid reading before sending it to the main node.');
  }
  status.textContent = 'Advertising the reading to the main node over BLE...';
  await request('/send-reading', {
    method: 'POST',
    headers: {'Content-Type': 'text/plain'},
    body: value
  });
  status.textContent = 'Advertised ' + value + ' to the main node over BLE.';
});

operation(async () => {
  const data = await (await request('/calibration/crop')).json();
  defaults = data.defaults;
  current = data.crop;
  saved = data.saved ? {...current} : null;
  await capture();
});
</script>
</html>
)HTML";
