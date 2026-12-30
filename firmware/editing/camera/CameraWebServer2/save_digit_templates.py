"""Build a labeled LCD digit template library from saved snapshots."""
import csv
import io
from pathlib import Path
import tkinter as tk
from tkinter import filedialog, messagebox, ttk
from zipfile import BadZipFile, ZipFile

from PIL import Image, ImageTk


ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT / "digit_templates"
IMAGE_TYPES = {".jpg", ".jpeg", ".png", ".bmp"}
LABELS = "0123456789."


class TemplateViewer:
    def __init__(self, root, source):
        self.root = root
        self.archive = ZipFile(source) if source.is_file() else None
        entries = self.archive.namelist() if self.archive else (
            path.relative_to(source).as_posix()
            for path in source.rglob("*") if path.is_file()
        )
        self.names = sorted(name for name in entries if Path(name).suffix.lower() in IMAGE_TYPES)
        if not self.names:
            self.close()
            raise ValueError("No supported photos found.")
        self.source = source
        self.index = 0
        self.start = None
        self.box = None

        root.title("Save LCD digit templates")
        panel = ttk.Frame(root, padding=12)
        panel.pack()
        self.heading = ttk.Label(panel, wraplength=640)
        self.heading.pack(anchor="w")
        self.canvas = tk.Canvas(panel, highlightthickness=0, cursor="crosshair")
        self.canvas.pack(pady=8)
        self.canvas.bind("<ButtonPress-1>", self.begin)
        self.canvas.bind("<B1-Motion>", self.drag)
        self.canvas.bind("<ButtonRelease-1>", self.end)

        controls = ttk.Frame(panel)
        controls.pack(fill="x")
        self.previous = ttk.Button(controls, text="Previous", command=lambda: self.move(-1))
        self.previous.pack(side="left")
        self.next = ttk.Button(controls, text="Next", command=lambda: self.move(1))
        self.next.pack(side="left", padx=6)
        ttk.Label(controls, text="Digit").pack(side="left", padx=(12, 4))
        self.label = tk.StringVar(value="0")
        ttk.Combobox(
            controls, textvariable=self.label, values=tuple(LABELS),
            state="readonly", width=3,
        ).pack(side="left")
        self.save_button = ttk.Button(controls, text="Save template", command=self.save)
        self.save_button.pack(side="right")
        self.status = ttk.Label(panel, wraplength=640)
        self.status.pack(anchor="w", pady=(8, 0))

        self.show()

    def close(self):
        if self.archive:
            self.archive.close()

    def move(self, direction):
        target = self.index + direction
        if 0 <= target < len(self.names):
            self.index = target
            self.show()

    def show(self):
        name = self.names[self.index]
        self.start = self.box = self.image = self.photo = None
        self.canvas.delete("all")
        self.heading.config(text=f"{self.index + 1} / {len(self.names)}   {name}")
        self.previous.config(state="normal" if self.index else "disabled")
        self.next.config(state="normal" if self.index + 1 < len(self.names) else "disabled")
        self.save_button.config(state="disabled")

        try:
            source = io.BytesIO(self.archive.read(name)) if self.archive else self.source / name
            with Image.open(source) as image:
                self.image = image.convert("RGB")
        except (OSError, ValueError, BadZipFile) as error:
            self.status.config(text=f"Could not open photo: {error}")
            return

        width, height = self.image.size
        scale = min(640 / width, 480 / height)
        self.view_width = max(1, round(width * scale))
        self.view_height = max(1, round(height * scale))
        preview = self.image.resize((self.view_width, self.view_height), Image.Resampling.NEAREST)
        self.photo = ImageTk.PhotoImage(preview)
        self.canvas.config(width=self.view_width, height=self.view_height)
        self.canvas.create_image(0, 0, anchor="nw", image=self.photo)
        self.status.config(text="Draw a snug box around one digit, then choose its label.")

    def image_point(self, event):
        x = min(max(event.x, 0), self.view_width)
        y = min(max(event.y, 0), self.view_height)
        return round(x * self.image.width / self.view_width), round(y * self.image.height / self.view_height)

    def begin(self, event):
        if self.image is not None:
            self.start = self.image_point(event)
            self.drag(event)

    def drag(self, event):
        if self.start is None:
            return
        x1, y1 = self.start
        x2, y2 = self.image_point(event)
        self.box = min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)
        self.canvas.delete("selection")
        left, top, right, bottom = self.box
        sx = self.view_width / self.image.width
        sy = self.view_height / self.image.height
        self.canvas.create_rectangle(
            left * sx, top * sy, right * sx, bottom * sy,
            outline="#00ff66", width=2, tags="selection",
        )
        self.save_button.config(state="normal" if left < right and top < bottom else "disabled")

    def end(self, event):
        self.drag(event)
        self.start = None

    def save(self):
        label = self.label.get()
        if self.box is None or label not in tuple(LABELS):
            return
        left, top, right, bottom = self.box
        if left >= right or top >= bottom:
            return
        name = self.names[self.index]
        category = "decimal" if label == "." else label
        folder = OUTPUT / category
        stem = f"{Path(name).stem}_{left}_{top}_{right - left}_{bottom - top}"
        try:
            folder.mkdir(exist_ok=True, parents=True)
            path = folder / f"{stem}.png"
            sequence = 2
            while path.exists():
                path = folder / f"{stem}_{sequence}.png"
                sequence += 1
            self.image.crop(self.box).save(path)
            manifest = OUTPUT / "templates.tsv"
            include_header = not manifest.exists() or manifest.stat().st_size == 0
            with manifest.open("a", encoding="utf-8", newline="") as file:
                writer = csv.writer(file, delimiter="\t")
                if include_header:
                    writer.writerow(("label", "template", "source", "image", "x", "y", "width", "height"))
                writer.writerow((
                    label, path.relative_to(OUTPUT).as_posix(), str(self.source), name,
                    left, top, right - left, bottom - top,
                ))
        except OSError as error:
            messagebox.showerror("Could not save template", str(error), parent=self.root)
            return
        self.status.config(text=f"Saved {category}/{path.name}. Draw the next digit to continue.")
        self.box = None
        self.canvas.delete("selection")
        self.save_button.config(state="disabled")


def main():
    root = tk.Tk()
    root.withdraw()
    viewer = None
    try:
        source = next((p for p in (ROOT / "snapshots", ROOT / "snapshots.zip") if p.exists()), None)
        if source is None:
            chosen = filedialog.askopenfilename(
                parent=root, title="Select snapshots.zip", filetypes=[("ZIP archive", "*.zip")]
            )
            if not chosen:
                return
            source = Path(chosen)
        viewer = TemplateViewer(root, source)
        root.deiconify()
        root.mainloop()
    except (OSError, ValueError, BadZipFile) as error:
        messagebox.showerror("Digit templates", str(error), parent=root)
    finally:
        if viewer:
            viewer.close()
        else:
            root.destroy()


if __name__ == "__main__":
    main()
