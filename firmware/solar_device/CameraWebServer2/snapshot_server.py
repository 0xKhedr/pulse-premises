import argparse
import threading
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import urlopen

from flask import Flask, send_from_directory

SNAPSHOT_DIR = Path(__file__).resolve().parent / "snapshots"
app = Flask(__name__)


def capture_loop(camera_url, interval, stop):
    capture_url = camera_url.rstrip("/") + "/capture"
    while not stop.is_set():
        try:
            with urlopen(capture_url, timeout=5) as response:
                jpeg = response.read(5 * 1024 * 1024 + 1)
            if len(jpeg) > 5 * 1024 * 1024 or not (
                jpeg.startswith(b"\xff\xd8") and jpeg.endswith(b"\xff\xd9")
            ):
                raise ValueError("Camera response was not a complete JPEG under 5 MiB")

            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
            destination = SNAPSHOT_DIR / f"{stamp}.jpg"
            temporary = destination.with_suffix(".tmp")
            try:
                temporary.write_bytes(jpeg)
                temporary.replace(destination)
            finally:
                temporary.unlink(missing_ok=True)
            print(f"Saved {destination.name}", flush=True)
        except (OSError, ValueError) as error:
            print(f"Capture failed: {error}", flush=True)
        stop.wait(interval)


@app.get("/")
def index():
    return """
    <!doctype html>
    <html lang="en">
      <meta charset="utf-8">
      <title>Camera snapshots</title>
      <h1>Latest camera snapshot</h1>
      <p id="status" role="status">Waiting for a snapshot…</p>
      <img id="snapshot" alt="Latest camera snapshot" hidden
           style="max-width: 100%; height: auto">
      <script>
        const snapshot = document.getElementById("snapshot");
        const status = document.getElementById("status");
        function refresh() {
          const next = new Image();
          next.onload = () => {
            snapshot.src = next.src;
            snapshot.hidden = false;
            status.hidden = true;
            setTimeout(refresh, 2000);
          };
          next.onerror = () => setTimeout(refresh, 2000);
          next.src = "/latest.jpg?" + Date.now();
        }
        refresh();
      </script>
    </html>
    """


@app.get("/latest.jpg")
def latest_snapshot():
    latest = max(SNAPSHOT_DIR.glob("*.jpg"), default=None)
    if latest is None:
        return "No snapshot has been saved yet.", 404
    return send_from_directory(SNAPSHOT_DIR, latest.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Save periodic ESP32-CAM snapshots.")
    parser.add_argument("camera_url", help="Camera base URL, e.g. http://192.168.4.2")
    parser.add_argument("--interval", type=float, default=5, help="Seconds between captures")
    args = parser.parse_args()
    if not 0 < args.interval < float("inf"):
        parser.error("--interval must be a finite positive number")

    SNAPSHOT_DIR.mkdir(exist_ok=True)
    stop = threading.Event()
    worker = threading.Thread(
        target=capture_loop, args=(args.camera_url, args.interval, stop), daemon=True
    )
    worker.start()
    try:
        app.run(host="127.0.0.1", port=5000, use_reloader=False)
    finally:
        stop.set()
        worker.join()
