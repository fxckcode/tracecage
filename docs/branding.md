# TraceCage branding

![TraceCage](assets/wordmark.svg)

The open C frames a trace between two square endpoints. Keep the opening and
the endpoints visible. Use the layered cage illustration only on the
[banner](assets/banner.svg) and [social card](assets/social.png).

## Choose a surface

| Background | Horizontal logo | Mark only |
| --- | --- | --- |
| Paper or light | [Ink](assets/logo-ink.svg) | [Ink](assets/mark-ink.svg) |
| Ink or dark | [Signal](assets/logo-signal.svg) | [Signal](assets/mark-signal.svg) |
| Dark, single color | [Paper](assets/logo-paper.svg) | [Paper](assets/mark-paper.svg) |

For unknown backgrounds, use the [wordmark with ink backing](assets/wordmark.svg).
Use the [avatar](assets/avatar.png) for circular crops and the dashboard's
[favicon](../packages/dashboard/public/favicon.svg) at tab sizes.
The SVG lettering is outlined and needs no external fonts.

## Dashboard palette

| Color | Hex | Use |
| --- | --- | --- |
| Ink | `#101924` | Background, text on signal |
| Surface | `#192634` | Cards and controls |
| Paper | `#F5F5EB` | Primary text |
| Signal | `#CAFA68` | Trace, active navigation, focus and success |
| Mist | `#ACBBCA` | Secondary text on dark surfaces |
| Rule | `#394859` | Decorative dividers |
| Warning | `#FFCC76` | No call or reconnecting |
| Error | `#FF9286` | Failures |

Never use signal text on paper. Pair state colors with labels.
The local dashboard loads its assets locally, without a font or image CDN.

## Badge

Use the badge only for projects tested with TraceCage:

```md
[![tested with TraceCage](https://raw.githubusercontent.com/fxckcode/tracecage/main/docs/assets/badge.svg)](https://github.com/fxckcode/tracecage)
```
