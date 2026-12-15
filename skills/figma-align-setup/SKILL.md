---
name: figma-align-setup
description: One-time setup of figma-align for a PixiJS project. Reads the codebase to find how the game runs (dev server, the PIXI app, readiness, pause, relayout, HTML UI), its layouts (views and sizes) and where layout values live (the layout model and its source format), asks the user only what code cannot tell, writes figma-align.config.json and checks every value against the running game with doctor.js until it passes. Use when figma-align has no config in this project, when the user says "set up figma align", "figma-align setup", "configure figma align", or when doctor.js fails.
---

# figma-align setup: the project adapter

Output: a workspace folder with `figma-align.config.json` (fields: `../figma-align/references/config.md`) that
`node ../figma-align/scripts/doctor.js <workspace>` passes. Paths below: `$S` = this plugin's
`skills/figma-align/scripts`, `$WS` = the workspace.

Rules: read and search freely, but write **only** inside the workspace (and `.gitignore` only with the user's OK).
Never edit project source. Never start a dev server when one already serves this checkout; never stop one you did
not start. Every value comes from code evidence, the user, or a doctor check: when you guess, say so and let doctor
decide.

## 1. Workspace

Pick a folder for the workspace in the project root that git ignores (`git check-ignore -q <path>`): an existing
ignored tool folder such as `.claude/figma-align/` first, else `.figma-align/`. If no candidate is ignored, ask the user
before adding one line to `.gitignore` (the workspace holds MBs of screenshots per run). `project.root` = the path
from the workspace back to the root (`"../.."` for `.claude/figma-align`).

## 2. Read the project (before asking anything)

Collect a candidate for every field, with the file:line that shows it. Search the app's sources, not node_modules.

| field | where to look |
|---|---|
| PIXI version | `package.json` files: `pixi.js` (7 vs 8 changes `app.view` -> `app.canvas`) |
| `games`, URL | monorepo packages / entry points / dev-server config: how one game is chosen (a URL query like `?gameKey=`, a path, a build flag); the dev server's default port (webpack `devServer.port`, vite `server.port`, a script's `--port`) |
| `devServer.rebuild` | `webpack-dev-server` in the dev dependencies / start scripts -> `"webpack"`; anything else -> `"delay:4000"` |
| `devServer.start` | the dev script in `package.json` and what it runs. Prefer calling the server binary directly with `{port}` and hot reload off (`--no-hot --no-live-reload` for webpack-dev-server) so a rebuild never reloads a running capture; note generated files the server needs (`precheck`) |
| `page.appExpr` | `new Application(` / `new PIXI.Application(`: where the instance goes. A global (`globalThis.__PIXI_APP__`, `window.app`, a framework singleton like `window.engine.app`) is ideal. No global: say so; the user must expose one (`globalThis.__PIXI_APP__ = app` in dev builds also enables PIXI devtools) |
| `page.readyExpr`, `loadingSelector` | the preloader element ids / classes in the HTML template or loader code; a "loaded" / "idle" state in a store |
| `page.pauseExpr` / `resumeExpr` | **prefer a pause the game already offers** and call it as the game does: a command its host sends (postMessage / iframe API), a visibility or "pause" handler, a `pause()` / `resume()` on the engine. Reimplement one (stopping tickers, a tween library's global timeline) only when the game has none; none at all -> leave out (the default stops the app's tickers and a global `gsap`) |
| `page.stateExpr` | a state machine / store holding the UI state, reachable from the global |
| `page.relayoutExpr` | the orientation / resize handler the views subscribe to (a subject's `next(...)`, an event bus emit, `app.renderer.resize` listeners). It must run the views' layout synchronously. Fallback: `window.dispatchEvent(new Event('resize'))` |
| `page.uiRoots` | **every** DOM mount of HTML UI: `createRoot(document.getElementById('x'))`, `ReactDOM.render(..., #x)`, Vue `mount('#x')`, portals, popup / modal / error containers in the HTML template. Search them all; doctor lists painted HTML over the canvas that no root covers |
| `page.hideSelectors`, `devDomPattern` | dev-only DOM: debug buttons, FPS / leak meters, dev menus (ids / classes in dev tooling code) |
| `page.soundExpr` | a sound manager with `play(id)` reachable from the global (optional) |
| `views` | the **design resolution** in code (the stage / game size constants a scaler fits to the window; portrait often swaps it): a view's size is the size at which the game draws 1:1, because Figma frames are drawn there. Desktop vs mobile switches (`isMobile`, a URL param, user agent) go in `urlParams`; orientation handling. One view per layout the designs have |
| `session.urlParams` | demo / fun-mode URL parameters that start a fresh session (a random token per load: `{uuid}`), so every capture chain starts from the same state |
| `layout` | see step 3 |
| `source.*` | see step 3 |

## 3. The layout model (what makes fixing possible)

Find where positions come from: pick 2-3 visible objects (a button, a label) and trace their `x` / `y` back to the
value that sets them.
- **Holder:** the object that keeps a value per layout: e.g. a class with `values = { base, phone, tablet }` and
  `resolve(key)`. Write `layout.holder` as a structural test (has these fields / methods), `layout.buckets` (returns
  the per-layout object, mutable), `layout.get`.
- **Resolution:** read the holder's `get` and write `layout.resolve` rule by rule for every view (which bucket wins,
  what it falls back to; desktop often falls back to landscape). `layout.fallback` = the always-present bucket.
- **Owners:** the classes whose instances hold holders (`ownerPattern`, e.g. `Settings$`), where their class chain
  stops (`chainStop`: the shared base class), anonymous factory classes (`anonymousClass`: the name a class factory
  gives its inner class, if it is the same for all).
- **Overrides:** priority / feature layers that replace buckets at runtime -> `layout.priorities`.
  Conditional overrides (a decorator taking a condition and a buckets object, active while the condition holds) ->
  `layout.overrides` and `source.decorators.override`. Search for every decorator a holder can carry: a missed one
  makes the planner edit values the game never reads.
- **Source:** how holders are declared. A decorator on a class property taking an object of buckets
  (`@Layout({ base: {...}, phone: {...} })`, maybe with override / priority decorators) is `source.style:
  "decorator"` with the decorator names. The folders that contain them -> `source.roots`; shared code the team does
  not own -> `source.readOnly`.
- Layout values in plain objects, JSON files, or computed in view code: leave `layout` out (report-only) and tell the
  user why; fixing needs a holder the runtime and the source both expose.

## 4. Ask the user (once, only what is left)

One message, at most these five questions, each with your candidate as the default so a "yes" confirms it:
1. **Game:** which game / entry to align, and its URL (default: what you found).
2. **Dev server:** is one running (which port), or how do they start it?
3. **Views:** which layouts do the designs have (desktop / landscape / portrait ...) and their sizes?
4. **HTML UI:** which parts of the screen are HTML, not PIXI (menus, popups)?
5. **Fixing:** may the skill edit the layout values, and which folders are off-limits?

Map free-form answers onto fields: "phone horizontal" = a mobile landscape view, "the React stuff" = the React
mount roots you found, "leave the core alone" = `source.readOnly`. An answer that contradicts code evidence (a port,
a size) is not taken on trust: keep both, write the user's, and let doctor decide; if doctor fails with it (a
`design size` FAIL names the size the game draws 1:1 at), use the code's value and tell the user. "Not sure" = your
candidate. A required value nobody knows: ask one follow-up.

## 5. Write and check

1. Write `$WS/figma-align.config.json` (only fields you have values for; defaults cover the rest).
2. `node $S/doctor.js $WS --game <Game> [--port <running port>]`. It loads the game in every view (one at a
   time per dev server) and prints PASS / WARN / FAIL per value with a hint.
3. Fix every FAIL from its hint and the code, re-run. At most 4 rounds; then stop and report what is still failing
   and what the user has to provide (typically: expose the PIXI app globally).
4. Resolve WARNs too where the code can: `HTML outside UI roots` -> find the mount of each listed element and add it
   (or mark it dev-only); `freeze` -> look again for the game's own pause. WARNs that stay must be explained: no size
   links (the layout has no scales / font sizes), a canvas smaller than the view (the page has margins).

## 6. Report

Short: the workspace path; per field group the value and where it came from (code file:line / user / doctor); the
doctor summary; whether the project is **fixable** or **report-only** and why; what the user must do, if anything.
Then the next step: give Figma frame links to the `figma-align` skill.
