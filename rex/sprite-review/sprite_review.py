"""Watch sprite text and show a live comparison in a Kitty-graphics terminal."""

import argparse
import base64
from dataclasses import dataclass
from difflib import SequenceMatcher
import fcntl
import io
import os
from pathlib import Path
import re
import select
import struct
import sys
import termios
import time
import tty
import unicodedata

import numpy as np
from PIL import Image

sys.dont_write_bytecode = True
config_dir = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(config_dir / "pi/agent/skills/pixel-art/tools"))
from grid import CHECK, parse, to_image


ESC = "\x1b"
DELETE_IMAGE = f"{ESC}_Ga=d,d=I,i=1,q=2{ESC}\\"
INPUT_TOKEN = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[@-~]|\x1b[^\[O]|[^\x1b]")
WHEEL_REPORT = re.compile(rb"\x1b\[<(\d+);(\d+);(\d+)M")
SCROLL_KEYS = {
    b"j": (1, 0), b"\x1b[B": (1, 0), b"\x1bOB": (1, 0),
    b"k": (-1, 0), b"\x1b[A": (-1, 0), b"\x1bOA": (-1, 0),
    b"l": (0, 4), b"\x1b[C": (0, 4), b"\x1bOC": (0, 4),
    b"h": (0, -4), b"\x1b[D": (0, -4), b"\x1bOD": (0, -4),
}
WHEEL_SCROLL = {64: (-3, 0), 65: (3, 0), 66: (0, -4), 67: (0, 4)}
SIDE_BY_SIDE_MIN_COLS = 47


@dataclass
class Sprite:
    header: list[str]
    rows: list[str]
    image: Image.Image
    source_lines: list[str]

    @classmethod
    def from_text(cls, source):
        palette, rows = parse(source)
        return cls(source.partition("\n---")[0].splitlines(), rows, to_image(palette, rows),
                   source.splitlines())


def read_source(path):
    try:
        return path.read_text(encoding="utf-8"), None
    except FileNotFoundError:
        return None, "Waiting for file"
    except (OSError, UnicodeError) as exc:
        return None, str(exc)


@dataclass
class Scroll:
    top: int = 0
    left: int = 0

    def move(self, rows, cols):
        self.top += rows
        self.left += cols


@dataclass(frozen=True)
class TextBox:
    row: int
    col: int
    width: int
    height: int

    def contains(self, x, y):
        return self.col <= x < self.col + self.width and self.row <= y < self.row + self.height


def text_layout(cols, first_row, footer_row):
    height = footer_row - first_row
    if height < 1:
        return ()
    if cols >= SIDE_BY_SIDE_MIN_COLS:
        left = (cols - 3) // 2
        return (TextBox(first_row, 1, left, height),
                TextBox(first_row, left + 4, cols - left - 3, height))
    # Keep both titles visible on a narrow pane; give the extra row to the source.
    top = (height + 1) // 2
    return (TextBox(first_row, 1, cols, top),
            TextBox(first_row + top, 1, cols, height - top))


class Review:
    def __init__(self):
        self.live = None
        self.pinned = None
        self.error = "Waiting for file"
        self.scroll = (Scroll(), Scroll())
        self.active_text = self.view = 0

    def apply(self, source, error):
        if error is None:
            try:
                self.live = Sprite.from_text(source)
            except SystemExit as exc:  # The skill parser reports validation errors via sys.exit.
                error = str(exc)
            else:
                if self.pinned is None:
                    self.pinned = self.live
        self.error = error

    def handle_key(self, key, boxes):
        if key == b"p" and self.live is not None and self.error is None:
            self.pinned = self.live
            self.scroll[1].top = self.scroll[1].left = 0
            return "full"
        if key == b"v":
            self.view = (self.view + 1) % 3
            return "full"
        if key in (b"\t", b"\x1b[Z"):
            self.active_text = 1 - self.active_text
            return "text"
        if key in SCROLL_KEYS:
            self.scroll[self.active_text].move(*SCROLL_KEYS[key])
            return "text"
        mouse = WHEEL_REPORT.fullmatch(key)
        if mouse:
            button, x, y = map(int, mouse.groups())
            button &= ~28  # Ignore modifiers in SGR mouse reports.
            for i, box in enumerate(boxes):
                if box.contains(x, y) and button in WHEEL_SCROLL:
                    self.scroll[i].move(*WHEEL_SCROLL[button])
                    return "text"
        return None


def text_diff(pinned, live):
    lines = []
    for tag, i, j, a, b in SequenceMatcher(None, pinned.header, live.header).get_opcodes():
        if tag != "equal":
            lines.extend([(31, "- " + line)] for line in pinned.header[i:j])
            lines.extend([(32, "+ " + line)] for line in live.header[a:b])
    for y in range(max(len(pinned.rows), len(live.rows))):
        before = pinned.rows[y] if y < len(pinned.rows) else ""
        after = live.rows[y] if y < len(live.rows) else ""
        if before != after:
            for row, other, mark, color in ((before, after, "-", 31), (after, before, "+", 32)):
                if row:
                    lines.append([(color, f"{mark} {y:>2} ")] + [
                        (0 if other[x:x + 1] == char else color, char)
                        for x, char in enumerate(row)
                    ])
    return lines


def previews(pinned, live):
    width = max(pinned.image.width, live.image.width)
    height = max(pinned.image.height, live.image.height)
    checker = np.array(CHECK, dtype=np.uint8)[np.indices((height, width)).sum(axis=0) % 2]
    images, pixels = [], []
    for sprite in (pinned, live):
        layer = Image.new("RGBA", (width, height))
        layer.paste(sprite.image)
        rgba = np.array(layer)
        rgba[rgba[:, :, 3] == 0] = 0
        pixels.append(rgba)
        images.append(Image.alpha_composite(Image.fromarray(checker), layer))
    changed = np.any(pixels[0] != pixels[1], axis=2)
    overlay = np.array(Image.blend(images[1], Image.new("RGBA", (width, height), "#16141c"), 0.6))
    overlay[changed] = (255, 113, 170, 255)
    return [*images, Image.fromarray(overlay)], int(changed.sum())


def ceil_div(n, d):
    return (n + d - 1) // d


def terminal_size(fd):
    rows, cols, px, py = struct.unpack("HHHH", fcntl.ioctl(fd, termios.TIOCGWINSZ, bytes(8)))
    cols, rows = cols or 80, rows or 24
    return cols, rows, max(1, px // cols) if px else 8, max(1, py // rows) if py else 16


def kitty_image(image, cols, rows):
    with io.BytesIO() as buf:
        image.save(buf, "PNG")
        payload = base64.b64encode(buf.getvalue()).decode("ascii")
    # The Kitty protocol limits each base64 chunk to 4096 bytes.
    chunks = [payload[i:i + 4096] for i in range(0, len(payload), 4096)]
    first = f"a=T,f=100,i=1,q=2,C=1,c={cols},r={rows},"
    return "".join(
        f"{ESC}_G{first if i == 0 else ''}m={int(i < len(chunks) - 1)};{chunk}{ESC}\\"
        for i, chunk in enumerate(chunks)
    )


def cell_char(char):
    if not char.isprintable() or unicodedata.combining(char):
        return "?"
    return "?" if unicodedata.east_asian_width(char) in ("W", "F") else char


class Screen:
    def __init__(self, cols, rows, clear=False):
        self.cols, self.rows = cols, rows
        self.parts = [DELETE_IMAGE, f"{ESC}[2J"] if clear else []

    def write_line(self, row, spans, column=1, offset=0, width=None):
        if not 1 <= row <= self.rows or not 1 <= column <= self.cols:
            return
        self.parts.append(f"{ESC}[{row};{column}H")
        available = self.cols - column + 1
        end = offset + (available if width is None else min(available, width))
        index = 0
        for color, text in spans:
            visible = text[max(0, offset - index):max(0, end - index)]
            if visible:
                self.parts.extend((f"{ESC}[0;{color}m", "".join(map(cell_char, visible))))
            index += len(text)
            if index >= end:
                break
        self.parts.append(f"{ESC}[0m")

    def render_previews(self, images, cols_px, rows_px, selected):
        width, height = images[0].size
        reserved = 10 if self.cols >= SIDE_BY_SIDE_MIN_COLS else 12
        max_rows = max(0, min(self.rows - reserved, self.rows // 3))
        max_zoom = min(18, max_rows * rows_px // height)
        labels = ("Pinned", "Live", "Delta")
        if max_zoom < 1 or (self.cols - 1) * cols_px < width:
            self.write_line(4, [(33, "Enlarge pane to see the preview")])
            return 5
        # Only switch to a single preview when three would be too small to read.
        for zoom in range(max_zoom, 1, -1):
            tile_cols = ceil_div(width * zoom, cols_px)
            stride = max(8, tile_cols + 2)
            if 2 * stride + max(tile_cols, len(labels[2])) < self.cols:
                indices = range(3)
                break
        else:
            zoom = min(max_zoom, (self.cols - 1) * cols_px // width)
            tile_cols = ceil_div(width * zoom, cols_px)
            stride = 0
            indices = (selected,)
        image_cols = stride * (len(indices) - 1) + tile_cols
        image_rows = ceil_div(height * zoom, rows_px)
        frame = Image.new("RGBA", (image_cols * cols_px, image_rows * rows_px))
        for i, index in enumerate(indices):
            frame.paste(images[index].resize((width * zoom, height * zoom), Image.Resampling.NEAREST),
                        (i * stride * cols_px, 0))
            label = labels[index] if stride else f"{labels[index]} (v: cycle previews)"
            self.write_line(4, [(1, label)], column=1 + i * stride)
        self.parts.extend((f"{ESC}[5;1H", kitty_image(frame, image_cols, image_rows)))
        return 6 + image_rows

    def flush(self):
        sys.stdout.write("".join(self.parts))
        sys.stdout.flush()


def draw_text(screen, review, boxes, clear=False):
    if not boxes:
        return
    if clear:
        # Leave the preview image alone while scrolling either text column.
        for row in range(boxes[0].row, screen.rows):
            screen.parts.append(f"{ESC}[{row};1H{ESC}[2K")
    if boxes[0].row == boxes[1].row:
        for row in range(boxes[0].row, screen.rows):
            screen.write_line(row, [(90, "│")], column=boxes[0].width + 2)

    source = [[(0, line.expandtabs(4))] for line in review.live.source_lines]
    diff = text_diff(review.pinned, review.live)
    for i, (title, lines, box, scroll) in enumerate(zip(
        ("Source", "Diff vs pinned"), (source, diff), boxes, review.scroll,
    )):
        if box.height < 1:
            continue
        visible = box.height - 1
        scroll.top = max(0, min(scroll.top, len(lines) - visible))
        longest = max((sum(len(text) for _, text in line) for line in lines), default=0)
        scroll.left = max(0, min(scroll.left, longest - box.width))
        active = i == review.active_text
        heading = [(36 if active else 1, ("> " if active else "  ") + title)]
        if lines and visible:
            end = min(len(lines), scroll.top + visible)
            heading.append((90, f"  {scroll.top + 1}-{end}/{len(lines)}"))
        screen.write_line(box.row, heading, column=box.col, width=box.width)
        if not lines and visible:
            screen.write_line(box.row + 1, [(90, "No changes yet.")], column=box.col, width=box.width)
        for row, line in enumerate(lines[scroll.top:scroll.top + visible], box.row + 1):
            screen.write_line(row, line, column=box.col, width=box.width, offset=scroll.left)


def draw(path, review, size):
    cols, rows, cell_width, cell_height = size
    screen = Screen(cols, rows, clear=True)
    screen.write_line(1, [(1, f"Sprite Review  |  {path.name}")])
    boxes = ()
    if review.live is not None:
        live, pinned = review.live, review.pinned
        images, count = previews(pinned, live)
        w, h = live.image.size
        status = f"{w}x{h}  |  {count} changed pixel{'s' if count != 1 else ''}"
        if pinned.image.size != live.image.size:
            status += f"  |  pinned: {pinned.image.width}x{pinned.image.height}"
        screen.write_line(2, [(0, status)])
        y = screen.render_previews(images, cell_width, cell_height, review.view)
        boxes = text_layout(cols, y, rows)
        draw_text(screen, review, boxes)
    if review.error:
        label = "Last valid render: " if review.live is not None else ""
        screen.write_line(3, [(33, label + review.error)])
    shortcuts = "Tab/arrows  |  p pin  |  q quit"
    if cols >= 60:
        shortcuts = "Tab + arrows: scroll  |  p pin  |  q quit  |  wheel over text"
    screen.write_line(rows, [(90, shortcuts)])
    screen.flush()
    return boxes


def watch(path):
    fd = sys.stdin.fileno()
    if not os.isatty(fd) or not sys.stdout.isatty():
        sys.exit("Sprite Review needs a terminal pane")
    review = Review()
    pending = applied = None
    last_size = None
    boxes = ()
    next_read = 0
    pending_input = b""
    saved = termios.tcgetattr(fd)
    try:
        tty.setcbreak(fd)
        sys.stdout.write(f"{ESC}[?1049h{ESC}[?25l{ESC}[?1000h{ESC}[?1006h")
        while True:
            now = time.monotonic()
            size = terminal_size(fd)
            dirty = size != last_size
            last_size = size
            if now >= next_read:
                source = read_source(path)
                # Wait for two matching reads to avoid rendering a half-written save.
                if source == pending and source != applied:
                    review.apply(*source)
                    applied = source
                    dirty = True
                pending = source
                next_read = now + 0.12
            if dirty:
                boxes = draw(path, review, size)
            if select.select([fd], [], [], 0.12)[0]:
                data = os.read(fd, 4096)
                if not data:
                    break
                pending_input += data
                full_dirty = text_dirty = False
                # Reads can contain several keys or only part of a mouse report.
                while match := INPUT_TOKEN.match(pending_input):
                    key = match.group()
                    pending_input = pending_input[match.end():]
                    if key == b"q":
                        return
                    update = review.handle_key(key, boxes)
                    full_dirty |= update == "full"
                    text_dirty |= update == "text"
                if len(pending_input) > 256:
                    pending_input = b""
                if full_dirty:
                    boxes = draw(path, review, size)
                elif text_dirty:
                    screen = Screen(*size[:2])
                    draw_text(screen, review, boxes, clear=True)
                    screen.flush()
    except KeyboardInterrupt:
        pass
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, saved)
        sys.stdout.write(f"{DELETE_IMAGE}{ESC}[?1006l{ESC}[?1000l{ESC}[?25h{ESC}[?1049l")
        sys.stdout.flush()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sprite", type=Path, help="sprite text file to watch")
    watch(parser.parse_args().sprite.expanduser())


if __name__ == "__main__":
    main()
