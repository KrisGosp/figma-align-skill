---
name: figma-align
description: Figma alignment check and fix loop for the PIXI (canvas) part of a PixiJS game or app. Captures every screen of the running game at the design size in each layout (e.g. desktop, landscape, portrait), measures every PIXI object against the Figma frames (position offsets in px and size ratios, the object and the layout value behind it), then fixes the layout values (positions, scales, font sizes), rebuilds and re-measures until everything matches, and reports with before / after proof (Figma at 100%, the game at 50% on top). Use when the user gives Figma frame links and asks to check or fix the alignment, says "figma check", "figma align", "compare with Figma", "match the design", or asks whether the game matches Figma. HTML UI (React / Vue overlays) is out of scope.
---

# Figma align: measure, fix, repeat

Scripts: `scripts/` next to this file (Node 22+, no packages; Google Chrome for the captures). Everything
project-specific is in the project's `figma-align.config.json` (fields: `references/config.md`).

**No config yet?** Run the `figma-align-setup` skill first: it writes the config and checks it with `doctor.js`.
If the config exists but a run misbehaves (never ready, nothing linked, edits land nowhere), run
`node scripts/doctor.js <workspace>` and fix what it reports before anything else.

`$S` = this skill's `scripts`, `$WS` = the workspace (the folder of `figma-align.config.json`), `$W` = `$WS/<Game>`,
`$P` = `$W/plan.json`, `--port` = the dev server's port.

## 0. Rules

- **PIXI only.** HTML UI (`page.uiRoots`) is masked in the comparison and never changed.
- **What may change:** only layout values (x / y, scale, a text style's fontSize) of the holders the config's layout
  model describes, through `apply-fixes.js` or, for an escalated finding, by hand in the same declarations. Never
  `source.readOnly` folders. Follow the project's own conventions (CLAUDE.md etc.): every layout, smallest change.
- **Report-only projects** (no `layout` in the config, or `source.fix: false`): capture, compare, review and report;
  skip planning and applying. Findings name the PIXI object, its offset / size and the owner view.
- **Figma is read-only.** At most 10 Figma calls a minute, 5 in parallel.
- **The dev server must build this checkout.** `node $S/server.js status --config $WS` says which checkout the port
  serves. If it is not this one (or nothing runs) and `devServer.start` is set: `server.js start --config $WS` starts an
  own one on `devServer.ownPort` (no hot reload, so a rebuild never reloads a running capture); stop it at the end with
  `server.js stop --config $WS`. Never stop or restart a server you did not start.
- **Never edit while captures run.** Order is always: write all edits, wait for the rebuild, then capture.
- No commit, no push. Do not stop to ask between iterations: the loop runs to its end and then reports.

## 1. Figma frames

The user gives frame links (`figma.com/design/<fileKey>/...?node-id=<a>-<b>`, node id `<a>:<b>`), or a page.
1. `create_session` (file key, short task), reuse its id.
2. Per frame: `get_metadata` (fileKey, nodeId). Save the XML to `$W/figma/meta/<a>-<b>.xml`.
   For a page: `get_metadata` of the page lists its frames; take those of a view's size (`views` in the config).
3. Per frame: `get_screenshot` with `maxDimension` = the frame's longer edge, so it renders at scale 1.
   The URL lives minutes: `curl -s -f -L -o $W/figma/frames/<a>-<b>.png "<url>"` right away.
4. `node $S/figma-frame.js $W/figma/frames.json $W/figma/meta/<a>-<b>.xml [...]`: adds the frames with their view (by
   size; among views of one size by `frameName`) and visible layers. It warns when a frame has no view's size or no PNG.
5. Look at the frames (`node $S/sheet.js <out.png> 3 400 $W/figma/frames`) to know which screen each shows.

## 2. The plan: which game state is which frame

`$W/plan.json`. Top level: `game` (a key of the config's `games`), optional `views`, `readyExpr` / `stateExpr` /
`idleExpr` (override the config's for this game), `session: "fixed"` (no fresh session per chain), `ignore`, `values`,
`texts`, and game macros (`forceExpr`, `unforceExpr`, `spinMatch`, `storeExpr`). Each capture: `state`, `frames:
{<view>: <frame id>}`, optional `alt` (other variants of the screen), `steps` (how to get there from the previous
capture), `settle` (ms before the capture), `fresh: true` (starts a new chain = a new game session), `views`.
- **Baseline first.** Before mapping states, list every feature the frames show that the game decides at runtime: a
  forced result, multipliers or lucky numbers, bonus state, toggles, settings. Find how the project's dev tools set
  each one (a store, a debug panel, a URL parameter) and replicate it exactly: game-wide in the plan's `baseline`
  (steps run at the start of every chain, before its first capture), per screen in the capture's `steps`. A
  design state the game is not in makes every comparison of that screen meaningless.
- Map every frame to a capture by what it shows (name + picture). A frame for a screen the plan lacks: add a capture
  (learn object names with a short discovery capture: the `cap_*.json` dump lists every object's label path).
- Values the design shows (balance, scores, names) differ from the running session. Put the design's sample values
  in `texts` (`{ "<view>": [{ "match": "<regex on the label path>", "text": "15 000" }] }`) to measure those texts too;
  otherwise they are listed in `_values.png` to check by eye.
- **Decide up front what can never match** and put it in the plan's `ignore` (a regex or a list of regexes,
  case-insensitive, tested on game label paths + texture names and on Figma layer paths; a match takes its children
  too): live values the plan cannot set (jackpot / prize counters, history, clock, round or game ids), random or
  animated art (wheel, ball, reels, particles). Ignored elements are never measured or cropped, only counted per
  comparison ("ignored 3 / 12"). Name both sides (`"Jackpot|Odometer"`: the Figma layer and the game object may be
  named differently), and ignore the part that holds the value, not the panel around it: an ignored panel's own
  offset is never checked (the `_overlay.png` still shows it).

Plan macros (besides the step types below): any `<type>Expr` of the plan is a step type `<type>` with `{field}` filled
from the step (objects as JSON), e.g. `luckyExpr` + `{ "type": "lucky", "numbers": { "6": 250 } }`; `waitIdle`, `untilState {state: regex}`, `force {n}`, `unforce`, `spin`,
`subject {name, value}`, `untilSound {sound: regex, click}` (needs `page.soundExpr`), `clickCenter`.
`clickObj {match, at}`: `at` = [fx, fy] inside the object's box, per view as `{<view>: [fx, fy]}`, or `"$name"` from
the plan's `values`.

## 3. The loop

Run every iteration in a new run dir `$W/runs/<date>-i<N>`.

**Capture** (parallel: one Chrome per view; each chain is a new session):
```
node $S/make-scenarios.js $P $W/runs/<run> --port <port> [--only s1,s2] [--views v1,v2]
node $S/run.js $W/runs/<run>
```
`run.js` prints per view the load times, the captures and every problem (`NOT READY`, `TIMEOUT`, `NOT FOUND`,
`gave up`, `EXCEPTION`); it retries a broken run once. Then look at the captures
(`node $S/sheet.js $W/runs/<run>/caps.png 4 340 $W/runs/<run>/<view>`): each must show the intended screen, or the
comparison is meaningless. Fix the plan and re-run only those states with `--only`.

**Compare** (parallel: all comparisons at once):
```
node $S/compare.js $P $W/figma $W/runs/<run> [--only ...]
```
Prints per screen the global shift (anything but 0,0 = the canvas itself is offset), off / minor / not found, and
writes `report.html`, `summary.json`, and per comparison `compare/<state>_<view>_overlay.png` (Figma at 100%, the
game at 50% on top, nothing drawn: the proof image), `_marks.png` (cyan = Figma place, red / yellow = game place,
numbered), `_sheet.png` (per flagged item: Figma | game at the Figma place | game where it is), `_values.png`,
`_diff.png`, `_side.png`.
Sizes: every game object at least 30 px on its short side is also measured in size (`scale` = game / Figma, exact
resampling in 0.5% steps, about 0.5% precise), also when a size difference broke its 1:1 match. A size is reported
only when the match clearly improves at that size (gain >= 0.05; noise stays under 0.035) and differs by >= 1.5%;
`off` from 2%. Smaller objects are not measured in size.

**Review** every comparison's `_marks.png` and `_sheet.png` (the numbers are evidence, not the verdict). Drop false
positives and record each in `$W/accepted.json` (`[{ "match": "<regex on the path>", "views": [...], "states":
[...], "reason": "..." }]`) so it does not come back: `compare.js` reads `accepted.json` next to the plan and keeps
those items, and the classified entries (`kind`) of `$W/notes.json`, out of `_marks.png` / `_sheet.png` and the counts:
the report folds them, the live values (`_values.png`) and the ignored elements into one WON'T FIX section. A false positive that
every screen will have (a live value, random art) belongs in the plan's `ignore` instead.
- live or session values: amounts, history, clock, ids, counters, currency (unless set by `texts`);
- random or animated art: spinning reels / wheels, particles, background animation;
- state the design shows but the capture has not (a chip on the board, a filled list), or the other way round;
- a size difference on text where the Figma text is a different font, weight or wording: not a font size error;
- a low score on repeated art (grid cells) with a large offset: matched the wrong cell;
- the wrong variant: compare the `alt` results; the variant with the fewest findings is the one the game runs.
Give accepted and notes entries a reason code, `"kind"`: `asset` (the art we were given differs from Figma: no code
value sets it), `live`, `state`, `match` (wrong copy of repeated art), or one of the config's `report.reasons`. A
classification that holds for every run goes in `$W/notes.json` (same format as a run's notes).
Keep as findings: offsets and size differences of the same art, elements present on one side only, different art
or wording in the same place.

**Plan the fixes** (skip in report-only projects):
```
node $S/fixplan.js $W/runs/<run> --accepted $W/accepted.json --ledger $W/ledger.json [--min-px 0.5] [--min-score 0.75] [--min-size 0.02]
```
**Size first.** An object whose size is off by >= 2% gets a size edit, not a position edit: the new value is the old
one / scale (`fontSize` in whole px, `scale` to 3 decimals), bound through the dump's `sz` links (a holder resolving to
the object's own `scale` / `scaleX` / `scaleY`, or the object's text style: `textStyle.fontSize`). When an ancestor has
a scale value and that scale explains the offsets of the objects measured inside it (a container scaled by f moves
each child by (1 - 1/f) x its distance from the origin), the ancestor is scaled instead. Objects measured at the right
size vote "no change". In the same iteration nothing inside a size-edited object is moved (`DROPPED ... the size goes
first`): positions are measured again after the rebuild. A font change under half a px is escalated.
**Positions:** for each object off by >= 0.5 px (score >= 0.75; layout values are whole px, so from 0.5 px a 1 px edit gets closer), grouped over screens per view, it binds the axis to
the value that positions it: `probe` (measured at capture time: the holder was nudged and the object moved),
`static` (a holder resolves to exactly the object's x / y), or `ancestor <name>` (move the parent). It then simulates
the config's `layout.resolve` for every view and picks bucket edits that give each measured view its change and keep
aligned views where they are: the shared bucket when its views agree, else the view's own bucket (a new bucket
starts as a copy of the bucket the view read before, unless that is the fallback). A child is not moved when its
ancestor moves in the same view. Read the plan: an edit "also moves" a view that was not measured only when they share
the bucket; check that view is meant to move too.
**Overrides** (`layout.overrides`): when an active override gives a view its value, the edit goes into that override's
buckets (`[override N]` in the plan; `apply-fixes` finds the override decorator whose buckets hold the old value).
`ESCALATE` lines are findings the planner cannot fix by itself (no layout value positions or sizes the object, several
match, the offset differs per screen, or the value was already edited twice). Read the owner view's code (`owner`) to
find where the position comes from; fix it in the layout declaration if it reads one, else leave it for the report.
With several escalations in different components, fan out read-only subagents, one per component, each returning
the file, line and value to change; you write the changes (one writer). The ledger does not see a hand edit: record
it, and the reason for every finding left unfixed, in `$W/runs/<run>/notes.json` (`[{ "match": "<regex on the path>",
"views": [...], "states": [...], "note": "fixed by hand: <file>:<line> y 812 -> 806" }]`) for the before / after page.

**Apply** (one write barrier per iteration, then one rebuild):
```
node $S/apply-fixes.js $W/runs/<run>/fixplan.json --ledger $W/ledger.json --iteration <N> --wait-port <port> [--ids e1,e3] [--dry]
```
It finds the holder's declaration (by its class chain and property, `source.*` in the config), edits the bucket key
in place (line endings and formatting kept; a dotted key such as `textStyle.fontSize` is edited inside
`new TextStyle({ ... })`, and a missing style object is copied in), refuses when the source does not hold the value
the plan expected or the file is read-only, records `before` / `after` in the ledger, and waits for the rebuild
(exit 2 = the build has errors: revert the last edits and look). `--dry` shows the diff only.

**Verify**, in the next iteration: capture only the states the edits touched (`--only`), compare, and check every
ledger edit of the last iteration: its objects must now be under `--min-px` (and, for a size edit, within
`--min-size`). An edit that did not help (or made another screen worse) is reverted:
`node $S/apply-fixes.js --revert $W/ledger.json --ids L3 --wait-port <port>`, and its finding goes to the report as
escalated. Then plan again.

**Stop** when there is nothing actionable left, or after 5 iterations, or when an iteration fixed nothing. Then run
the full plan once more (all states and views) as the final check, run the project's linter on the changed files
(`source.lint`), and stop the server you started.

## 4. Parallelism

- Captures: one headless Chrome per view, all at once; within a view the chains run one after the other in a new
  session each, on a warm profile cache. Heavy dev bundles limit how many games can load at once (eight cold loads
  of a 50 MB bundle made one dev server time out); `make-scenarios --split chains` + `run.js --jobs N` runs every chain
  in its own Chrome on a stronger machine.
- Comparisons: all at once, one process per comparison (`--jobs`, default CPU count - 2), about 1-3 s each.
- Escalations: read-only subagents in parallel, one per component.
- Serial on purpose: writing files + the rebuild (once per iteration, so each change is traceable), Figma calls.

## 5. Report

When the loop has stopped, report per screen and view:
- what was fixed: the object, its offset / size before -> after, the file:line and value (`from -> to`) that fixed it;
- what is still different and why (escalated, false positive kept for the record, not fixable in the layout values);
- the Figma frames not covered and why; the variant chosen per screen;
- the files changed (`git diff --stat`), that nothing was committed, and where `report.html` is.
Group the same difference across screens (e.g. "the spin button is 6 px low in every portrait screen").

**Before / after page** (the proof for the user): the first iteration's run (a full run: all states and views) is
"before", the final check is "after":
```
node $S/before-after.js --before $W/runs/<date>-i1 --after $W/runs/<final run> --ledger $W/ledger.json --accepted $W/accepted.json [--notes <notes.json>] [--fixplan <last fixplan.json>]
```
It writes `<final run>/before-after.html`, one self-contained file (about 1 MB per screen and view): per screen and
view the BEFORE and AFTER overlays (Figma 100%, game 50%) side by side, every flagged object with its offset / size
before -> after and status (fixed / still off / new / not matched), the edit that fixed it (file:line, bucket.key
from -> to) or the reason it is still off (notes, escalation), the accepted false positives apart, and every ledger
edit between the two runs, one compact row per object (status, object, before / after offsets, the edited line as a VS Code link with from -> to, the reason: `offset` / `size` for an edit, else the entries' `kind` or `escalated`; details and the diff fold out) with a legend of
the codes used. It also reads `$W/notes.json`. Look at the page before you hand it over: every "new" row is a regression to explain or
revert. Give the user its full path.

## 6. Step types (drive.js)

`wait {ms}`, `shot {name}`, `capture {name, settle, probe}` (freezes the game: png + dump + probe), `clickObj {match,
at, nth, after}`, `waitObj {match, gone, max}`, `clickEval {expression}`, `click {x, y}`, `tap {x, y}`, `key {code,
key}`, `eval {expression}`, `loopUntil {expression, max, steps}`, `setTexts {texts}`, `setDpo {edits: [{ dpo, key,
value | add | mul }]}` (runtime layout change, for previews and the self-test; a dotted key such as
`textStyle.fontSize` changes the resolved style object), `navigate {url}`, `reload`, `rotate {width, height}`, `wheel`,
`cast {ms}`, `doctor`.
Label paths: each object's `label` / `name`, else the property that holds it in its parent (`ButtonsView/spinButton`),
else its class; siblings sharing a label get their index (`Sprite#3`). The dump (`cap_<state>.json`) has per object: box (CSS px), local x / y, parent scale, owner view,
`cfg` (static links), `pr` (probe effects: per holder key, [local x, local y, screen x, screen y] per unit), `sz`
(size links: `{ dpo, key, kind: scale | font, same, pos }`), `sc` (own scale when not 1), `fs` (font size of a text),
`wo` (world origin, CSS px).

## 7. Self-test (no Figma needed)

Shift a value at runtime and check that the loop finds it: write `edits.json` = `[{ "dpo": "<Owner.prop of a button
holder>", "key": "y", "add": 6, "views": ["<view>"] }]` (holder ids are in any dump's `dpos`), capture one state with
`make-scenarios ... --set-dpo edits.json`, compare against a clean run (`compare.js $P --ref <clean run> <test run>`),
and `fixplan.js` must propose that holder's `y` -6 in that view's bucket. For sizes, `{ "key": "scale", "mul": 1.04 }`
on a container's holder and `{ "key": "textStyle.fontSize", "add": 2 }` on a text's must come back as the old values.
