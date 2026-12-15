# pixi-figma-align

A Claude Code plugin that checks the PIXI (canvas) part of a PixiJS game against Figma frames and fixes it:

- captures every screen of the running game at the design size, in each layout (e.g. desktop, phone landscape,
  phone portrait), in headless Chrome;
- measures every PIXI object against the Figma frame: position offset in px and size ratio, and the layout value
  behind it;
- fixes the layout values (x / y, scale, font size), rebuilds, re-measures, until it matches;
- proves it: a before / after page with, per screen, the Figma frame at 100% and the game at 50% on top.

HTML UI over the canvas (React, Vue) is masked and out of scope.

## Requirements

- Claude Code with the Figma MCP server (the claude.ai Figma connector) and access to the design file.
- Node 22 or newer (no packages to install) and Google Chrome (`CHROME_PATH` if it is not in the usual place).
- A PixiJS 7 or 8 game served by a dev server, with the PIXI `Application` reachable from the page (a global such
  as `globalThis.__PIXI_APP__`).

## Install

```
/plugin install pixi-figma-align --marketplace KrisGosp/figma-align-skill
```
(older Claude Code: `/plugin marketplace add KrisGosp/figma-align-skill`, then `/plugin install pixi-figma-align@figma-align`)

## Skills

| skill | when |
|---|---|
| `figma-align-setup` | once per project: reads the codebase, asks a few questions, writes `figma-align.config.json`, checks it against the running game (`doctor.js`) |
| `figma-align` | give it Figma frame links: it maps them to game states, captures, compares, fixes and reports |

## Fixing vs report-only

Measuring and the before / after report work for any PixiJS game. Fixing needs to know where layout values live:
the config describes the layout model (objects holding a value per layout, and how each layout picks one) and the
source format. Built in: holders declared with a decorator on a class property, e.g.

```ts
@Layout({ base: { x: 1051, y: 589 }, portrait: { x: 667, y: 807, scale: 0.9 } })
public playButton: LayoutValue<IPointData>;
```

Other layouts (JSON files, plain objects, values computed in view code) are report-only for now: the findings name
the object, its offset or size and the view that owns it.

## How it measures

Normalized cross-correlation on grey + gradient images, sub-pixel; sizes by exact resampling (0.5% steps). Every
object is linked to the layout value behind it at capture time (a value that resolves to exactly its x / y, scale or
font size), and ambiguous links are settled by a probe: the value is nudged at runtime and the object watched.

What can never match the design (live counters, history, clocks, random art) is decided once in the game's plan
(`ignore`) and never measured; reviewed false positives (`accepted.json`) stay out of the review images.

See `skills/figma-align/references/config.md` for every config field.
