#!/usr/bin/env python3
"""Draws every Runvo logo file: python3 make.py. Needs rsvg-convert and magick. Letters are drawn as lines, so no font is needed."""
import subprocess
from pathlib import Path
OUT = Path(__file__).parent
GREEN, INK, PAPER, AMBER, AMBER_ON_LIGHT = "#0b5d4e", "#0f2b25", "#f4fff9", "#ffc247", "#f0a010"

def line(d, colour, width): return f'<path d="{d}" fill="none" stroke="{colour}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round"/>'
def dot(x, y, r, colour): return f'<circle cx="{x}" cy="{y}" r="{r}" fill="{colour}"/>'
def svg(w, h, body, title="Runvo"): return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" role="img" aria-label="{title}"><title>{title}</title>{body}</svg>\n'

def symbol(colour, accent): return line("M19.5 49.5V21.5C19.5 15.5 24.5 13.5 29 16.2L47 27", colour, 9) + dot(37, 43.5, 6.5, accent)
def symbol_small(colour, accent): return line("M17.5 50.5V20.5C17.5 14 23 11.5 28 14.5L48 26.5", colour, 11) + dot(38.5, 45, 8, accent)

def word(colour):
    """r u n v o, x-height 32, one line width. Baseline at y=48."""
    w = 8.5
    return "".join([
        line("M0 48V20M0 34C0 25 6 19.5 15 19.5", colour, w),
        line("M27 20V35A12.5 12.5 0 0 0 52 35V20M52 35V48", colour, w),
        line("M67 48V20M67 33A12.5 12.5 0 0 1 92 33V48", colour, w),
        line("M105 20L117.5 48L130 20", colour, w),
        f'<circle cx="156" cy="34" r="14" fill="none" stroke="{colour}" stroke-width="{w}"/>'])

def logo(colour, accent): return svg(240, 64, f'<g transform="translate(-10 0)">{symbol(colour, accent)}</g><g transform="translate(65 1.5)">{word(colour)}</g>')
def tile(body, radius): return svg(64, 64, f'<rect width="64" height="64" rx="{radius}" fill="{GREEN}"/>{body}')

files = {
    "logo.svg": logo(INK, AMBER_ON_LIGHT), "logo-dark.svg": logo(PAPER, AMBER),
    "symbol.svg": svg(64, 64, symbol(INK, AMBER_ON_LIGHT)), "symbol-dark.svg": svg(64, 64, symbol(PAPER, AMBER)),
    "symbol-one-colour.svg": svg(64, 64, symbol("currentColor", "currentColor")),
    "icon.svg": tile(symbol(PAPER, AMBER), 15), "favicon.svg": tile(symbol_small(PAPER, AMBER), 14),
    # Phones cut their own shape out of this one: full colour to the edge, the symbol inside the safe middle.
    "icon-maskable.svg": tile(f'<g transform="translate(8.6 8.6) scale(.73)">{symbol(PAPER, AMBER)}</g>', 0),
}
for name, text in files.items(): (OUT / name).write_text(text)
(OUT.parent / "favicon.svg").write_text(files["favicon.svg"])  # T3 Code takes the project's icon from here
def png(source, size, target): subprocess.run(["rsvg-convert", "-w", str(size), str(OUT / source), "-o", str(OUT / target)], check=True)
for size in (16, 32, 48): png("favicon.svg", size, f"favicon-{size}.png")
png("icon-maskable.svg", 180, "apple-touch-icon.png"); png("icon.svg", 192, "icon-192.png"); png("icon.svg", 512, "icon-512.png"); png("icon-maskable.svg", 512, "icon-maskable-512.png")
subprocess.run(["magick", *[str(OUT / f"favicon-{s}.png") for s in (16, 32, 48)], str(OUT / "favicon.ico")], check=True)
