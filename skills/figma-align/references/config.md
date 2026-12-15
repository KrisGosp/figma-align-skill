# figma-align.config.json

The project adapter. It sits at the root of the figma-align workspace (a gitignored folder of the project, e.g.
`.figma-align/` or `.claude/figma-align/`); every script finds it by walking up from the paths it is given
(or `FIGMA_ALIGN_CONFIG`). The `figma-align-setup` skill writes it; `scripts/doctor.js` checks it against the running
game. Expressions are JavaScript evaluated **in the page** (strings); functions are arrow-function sources.

```
<ws>/figma-align.config.json
<ws>/<Game>/plan.json      which game state is which Figma frame (written by the figma-align skill)
<ws>/<Game>/figma/         frames.json, frames/*.png, meta/*.xml
<ws>/<Game>/runs/<run>/    captures, comparisons, reports
<ws>/<Game>/ledger.json, accepted.json, notes.json
```

## Fields

| field | required | what |
|---|---|---|
| `figmaAlign` | yes | format version: `1` |
| `project.root` | yes | the project root, relative to the config file (e.g. `"../.."`) |
| `project.name` | no | for reports |
| `games.<Game>.url` | yes* | the game's URL; `{port}` = the dev server port. *Or `devServer.url` for a single-game project |
| `devServer.port` | yes | the port the developer's own dev server uses |
| `devServer.ownPort` | no | the port for a server the skill starts itself (default 9600) |
| `devServer.rebuild` | yes | `"webpack"` (webpack-dev-server websocket: exact) or `"delay:<ms>"` (any bundler: wait after an edit) |
| `devServer.start` | no | how to start an own server: `{ command, args[], cwd, env, shell }`; placeholders `{port}` `{game}` `{root}` `{json:<file>:<key>}`. Without it the skill uses the developer's running server |
| `devServer.precheck` | no | `{ file, contains, hint }`: a file that must contain a string before `start` (a generated entry) |
| `page.appExpr` | yes | returns the PIXI `Application` (or an object with `.stage`, a canvas `.view`/`.canvas`, `.screen`) |
| `page.readyExpr` | no | true when the game is ready for input (default `true`; the app must exist either way) |
| `page.loadingSelector` | no | CSS selector of loading screens; ready waits until none is visible |
| `page.pauseExpr` / `page.resumeExpr` | no | the game's own pause / resume for captures. Default: stop the app's tickers (and `gsap` when global) |
| `page.stateExpr` | no | returns the game state as a string (logs, `untilState` steps) |
| `page.relayoutExpr` | yes for fixes | makes the views lay themselves out again **synchronously** (the game's resize / orientation handler); used to probe which value moves which object. Default: a `resize` event |
| `page.hideSelectors` | no | CSS selector of dev-only DOM to hide in captures (dev menus, FPS meters) |
| `page.uiRoots` | no | CSS selectors of DOM UI that is not PIXI (React / Vue roots, popups): masked, never compared. Empty = every painted DOM element counts as UI |
| `page.devDomPattern` | no | regex on id / class of dev DOM (ignored when masking) |
| `page.soundExpr` | no | returns the sound manager (an object with `play(id)`), for `untilSound` steps |
| `page.injectScript` | no | a JS file (relative to the config) injected before the page's scripts |
| `page.afterReadyMs`, `page.readyMaxMs` | no | settle time after ready (3000), ready timeout (180000) |
| `views.<name>` | yes | one per layout the designs have: `{ width, height, mobile, urlParams, frameName, default }`. `width` / `height` = the **design size**: the size at which the game draws 1:1 (doctor checks it); `mobile` = touch + mobile UA + orientation; `urlParams` added to the URL, a query string (`"device=desktop"`) or an object (`{ "device": "desktop" }`); `frameName` = regex on Figma frame names when several views share a size; `default` = the view for frames no `frameName` matches |
| `session.urlParams` | no | added to the URL for a fresh session per capture chain, a query string or an object: `"token={uuid}"`; placeholders `{uuid}`, `{uuid8}` |
| `layout` | no | the layout model. Without it the project is **report-only**: measured and reported, never fixed |
| `layout.holder` | yes | `(v) => boolean`: is `v` a layout value holder (an object with per-view buckets of values) |
| `layout.buckets` | yes | `(v) => ({ bucketName: { key: value } })`: the holder's buckets, **mutable** (the probe changes them) |
| `layout.get` | yes | `(v, key) => value`: the value the current view resolves |
| `layout.priorities` | no | `(v) => ({ list: [{ feature, priority, value }], active }) \| null`: override layers that replace buckets |
| `layout.overrides` | no | `(v) => [{ active, priority, value }]`: conditional overrides (a buckets object that replaces the holder's buckets while its condition holds; the highest active priority wins). Edits go into the active one; needs `source.decorators.override` |
| `layout.ownerPattern` | no | regex on class names of objects that hold holders (e.g. `Settings$`). Empty: any plain object holding one |
| `layout.chainStop` | no | regex: class names where a holder's class chain stops (`^(BaseSettings\|Object)$`) |
| `layout.anonymousClass` | no | regex: class names that name nothing (the inner class a class factory returns); skipped for ids and source lookup |
| `layout.fallback` | yes | the bucket every view falls back to (`defaults`) |
| `layout.resolve.<view>` | yes | how the view picks a bucket: ordered rules `{ if, read }`: the first rule whose `if` bucket exists decides; the first bucket of `read` that has the key wins; the fallback always does |
| `source.fix` | yes | may the skill edit the layout sources (false = report-only) |
| `source.style` | if fix | `"decorator"`: a class property whose holder is declared by a decorator taking an object of buckets |
| `source.decorators` | if fix | `{ default, modify, priority }` decorator names, e.g. `{ "default": "Layout", "modify": "LayoutOverride", "priority": "LayoutPriority" }` (modify / priority optional). `override`: the decorator of `layout.overrides`, taking the condition first and the buckets object after it, e.g. `@LayoutWhen(() => settings.compact, { portrait: { y: 420 } })` |
| `source.roots` | if fix | folders (relative to the root) that contain the layout sources |
| `source.extensions`, `source.exclude` | no | file types (`[".ts"]`), folder names to skip (regex alternation) |
| `source.readOnly` | no | folders never written (shared platform code, vendored packages) |
| `source.lint` | no | the formatter / linter to run on changed files: `{files}` |
| `report.reasons` | no | `{ "<code>": "<explanation>" }`: reason codes for the before / after page, added to the built-in `asset`, `live`, `state`, `match`, `escalated` |
| `report.sourceUrl` | no | link from each edit to the repository browser: `{path}`, `{line}`, `{branch}` (shows the pushed branch). Every edit also links to VS Code (`vscode://file/...`) |
| `figma.fileKey` | no | the Figma file of the designs |

## Example: resolution rules

A holder `{ defaults, landscape, portrait, desktop }` where desktop mode reads `desktop` when it exists, else
landscape like a phone held sideways:

```json
"resolve": {
  "desk": [ { "if": "desktop", "read": ["desktop", "defaults"] }, { "if": "landscape", "read": ["landscape", "defaults"] } ],
  "land": [ { "if": "landscape", "read": ["landscape", "defaults"] } ],
  "port": [ { "if": "portrait", "read": ["portrait", "defaults"] } ]
}
```

The planner simulates these rules: an edit goes into the bucket a view reads (shared when the views that read it
want the same change), else into the view's own bucket (its first rule's `if`); a new bucket starts as a copy of the
bucket the view read before, unless that is the fallback.

## Report-only projects

No `layout`, or `source.fix: false`: captures, comparisons, overlays and the before / after page all work; the
findings name the PIXI object and its offset / size, and the fix is left to the developer.
