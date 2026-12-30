"""Read the mounted camera's LCD from an image, directory, ZIP, or /capture.

Print one tab-separated row per image with the source and XX.X or UNREADABLE.
Install dependencies with: python -m pip install opencv-python-headless
"""
import argparse
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

import cv2
import numpy as np

# Segment order: top, upper right, lower right, bottom, lower left, upper left, middle.
DIGITS = np.array([
    [1, 1, 1, 1, 1, 1, 0],
    [0, 1, 1, 0, 0, 0, 0],
    [1, 1, 0, 1, 1, 0, 1],
    [1, 1, 1, 1, 0, 0, 1],
    [0, 1, 1, 0, 0, 1, 1],
    [1, 0, 1, 1, 0, 1, 1],
    [1, 0, 1, 1, 1, 1, 1],
    [1, 1, 1, 0, 0, 0, 0],
    [1, 1, 1, 1, 1, 1, 1],
    [1, 1, 1, 1, 0, 1, 1],
], dtype=np.float32)

# Each segment is sampled three times along its length.
SEGMENTS = np.array([
    [[-.12, -1], [0, -1], [.12, -1]],
    [[.25, -.87], [.25, -.75], [.25, -.63]],
    [[.25, -.37], [.25, -.25], [.25, -.13]],
    [[-.12, 0], [0, 0], [.12, 0]],
    [[-.25, -.37], [-.25, -.25], [-.25, -.13]],
    [[-.25, -.87], [-.25, -.75], [-.25, -.63]],
    [[-.12, -.5], [0, -.5], [.12, -.5]],
], dtype=np.float32)


def read_display(gray):
    """Return a fixed-point text reading, or None when the layout is unclear."""
    gray = cv2.resize(gray, (320, 240)).astype(np.float32)
    # Subtract the local background to suppress slow lighting changes and glare.
    contrast = cv2.GaussianBlur(gray, (0, 0), 7) - cv2.GaussianBlur(gray, (0, 0), 1)
    candidate_scores = np.where(
        contrast == cv2.dilate(contrast, np.ones((7, 7), np.uint8)), contrast, 0
    )
    # Coordinates refer to the reference 320 x 240 camera framing.
    candidate_scores[:55] = candidate_scores[190:] = 0
    candidate_scores[:, :130] = candidate_scores[:, 260:] = 0
    glare_y, glare_x = np.where(gray >= 248)
    if glare_x.size >= 30:
        # The mounted illuminator reflects below and left of the decimal.
        center_x, center_y = int(np.median(glare_x)), int(np.median(glare_y))
        candidate_scores[:, :max(0, center_x + 10)] = 0
        candidate_scores[:, center_x + 62:] = 0
        candidate_scores[:max(0, center_y - 65)] = 0
        candidate_scores[max(0, center_y - 13):] = 0
    peaks = np.flatnonzero(candidate_scores.ravel() > 5)
    if not len(peaks):
        return None
    peaks = peaks[np.argsort(candidate_scores.ravel()[peaks])[-80:]]
    dot_y, dot_x = np.unravel_index(peaks, gray.shape)

    # Search nearby geometries relative to each possible decimal point.
    height, pitch, lean, tilt, offset = np.meshgrid(
        np.arange(40, 95, 3), [.70, .77, .84, .91], [.10, .18, .25], [0, .04, .08], [-.10, 0, .08],
        indexing="ij",
    )
    height, pitch, lean, tilt, offset = (item.reshape(-1, 1, 1, 1) for item in (height, pitch, lean, tilt, offset))
    cells = np.array([-1.5, -.5, .5]).reshape(1, 3, 1, 1)
    sx, sy = SEGMENTS[..., 0], SEGMENTS[..., 1]
    dx = height * (pitch * cells + sx * pitch / .75 - sy * lean + offset)
    dy = height * (sy + tilt * (cells + .5)) - 2

    dx = np.rint(dx).astype(np.int16)
    dy = np.rint(dy).astype(np.int16)
    contrast = cv2.dilate(contrast, np.ones((5, 5), np.uint8))
    outcomes = {}
    for x, y in zip(dot_x, dot_y):
        xx = x + dx
        yy = y + dy
        valid = ((xx >= 0) & (xx < 320) & (yy >= 0) & (yy < 240)).all(axis=(1, 2, 3))
        if not valid.any():
            continue
        # Median rejects one stray sample per segment. Penalize both missing
        # lit segments and unexpected dark segments where the digit should be blank.
        levels = np.median(contrast[yy[valid], xx[valid]], axis=-1)
        relative = np.clip((levels - 1) / 12, 0, 1)
        costs = np.abs(relative[..., None, :] - DIGITS).sum(axis=-1)
        digits = (costs - .23 * DIGITS.sum(axis=-1)).argmin(axis=-1)
        errors = np.take_along_axis(costs, digits[..., None], axis=-1)[..., 0]
        scores = 3 - errors.sum(axis=-1) + DIGITS[digits].sum(axis=(1, 2)) * .30
        dot = contrast[y, x] - max(0, contrast[y - 9, x], contrast[y + 9, x])
        scores += np.clip(dot, -20, 30) * .05
        for index in np.argsort(scores)[-12:]:
            if errors[index].max() > 1.75:
                continue
            first, second, third = digits[index]
            reading = f"{first}{second}.{third}"
            outcomes[reading] = max(outcomes.get(reading, -np.inf), scores[index])

    # Reject weak fits and cases where two different readings fit nearly equally.
    ranked = sorted(outcomes, key=outcomes.get, reverse=True)
    if not ranked or outcomes[ranked[0]] < 4.5:
        return None
    if len(ranked) > 1 and outcomes[ranked[0]] - outcomes[ranked[1]] < .20:
        return None
    return ranked[0]


def images(source):
    if source.startswith(("http://", "https://")):
        url = source.rstrip("/")
        if not url.endswith("/capture"):
            url += "/capture"
        with urlopen(url, timeout=5) as response:
            yield url, response.read(5 * 1024 * 1024 + 1)
        return
    path = Path(source)
    if path.suffix.lower() == ".zip":
        with ZipFile(path) as archive:
            for name in sorted(archive.namelist()):
                if Path(name).suffix.lower() in {".jpg", ".jpeg", ".png"}:
                    yield name, archive.read(name)
    elif path.is_dir():
        for image in sorted(path.iterdir()):
            if image.is_file() and image.suffix.lower() in {".jpg", ".jpeg", ".png"}:
                yield image.name, image.read_bytes()
    else:
        yield path.name, path.read_bytes()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="Image, directory, ZIP archive, or camera URL")
    args = parser.parse_args()
    count = 0
    for name, data in images(args.source):
        gray = None
        if 0 < len(data) <= 5 * 1024 * 1024:
            gray = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE)
        reading = read_display(gray) if gray is not None else None
        print(f"{name}\t{reading if reading is not None else 'UNREADABLE'}", flush=True)
        count += 1
    if not count:
        parser.error("no supported images found")


if __name__ == "__main__":
    main()
