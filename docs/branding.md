# TraceCage branding

All assets are hand-written SVG in `docs/assets/` — no font files required; they render
with the system monospace/sans stack.

## Palette

These colors are used by the SVG assets below. The dashboard has its own, quieter palette, defined as
custom properties at the top of `packages/dashboard/src/ui/styles.css`.

| Token | Hex | Use |
| --- | --- | --- |
| `--bg` | `#0d1117` | Page/banner background |
| `--bg-alt` | `#161b22` | Raised surfaces (chips, cards) |
| `--border` | `#30363d` | Hairlines, grid lines, muted outlines |
| `--fg` | `#e6edf3` | Primary text |
| `--muted` | `#8b949e` | Secondary text |
| `--blue` | `#58a6ff` | Accent — cage bars, links, "running" state |
| `--green` | `#3fb950` | Success, the dot inside the cage mark |
| `--red` | `#f85149` | Errors |
| `--amber` | `#d29922` | Warnings, "no MCP called" |

## The mark

Four vertical bars inside a rounded square (the "cage"), with a green dot — the traced
call — held inside. `wordmark.svg` pairs it with the `TraceCage` wordmark: `Trace` in
`--fg`, `Cage` in `--blue`, monospace.

## Files

| File | Size | Use |
| --- | --- | --- |
| `assets/wordmark.svg` | 460×112 | Logo lockup with dark backing — safe on any background |
| `assets/banner.svg` | 1280×320 | README / social header |
| `assets/badge.svg` | 196×28 | Shields-style "tested with TraceCage" badge |

## Usage

- Keep the dark backing on `wordmark.svg` — `--fg` text is invisible on light surfaces.
- Don't recolor the cage dot: `--green` means "a clean traced call"; it's the brand cue.
- Badge embeds in READMEs as
  `[![tested with TraceCage](https://raw.githubusercontent.com/fxckcode/tracecage/main/docs/assets/badge.svg)](https://github.com/fxckcode/tracecage)`.
