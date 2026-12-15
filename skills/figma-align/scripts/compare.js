// Compares every capture of a run with its Figma frame(s) (main + alt) in parallel and writes the summary + report.
// Usage: node compare.js <plan.json> <figma dir> <run dir> [--only s1,s2] [--views desk,port] [--jobs N] [--reuse]
//        [--accepted <accepted.json>]   (default: accepted.json next to the plan; its items stay out of the images)
//        node compare.js <plan.json> --ref <reference run dir> <run dir> ...   (self-test: a capture is the reference)
//   <figma dir> = the folder with frames.json and frames/<frame id with '-'>.png
// Writes <run dir>/compare/<state>_<view>[_altN].json + images, <run dir>/summary.json and <run dir>/report.html.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const argv = process.argv.slice(2);
const opt = (k) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : null);
const refRun = opt('--ref');
const pos = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && /^--(only|views|jobs|ref|radius|accepted)$/.test(argv[i - 1])));
const [planFile, figmaDirArg, runDirArg] = refRun ? [pos[0], null, pos[1]] : pos;
if (!planFile || !runDirArg || (!refRun && !figmaDirArg)) {
    console.error('usage: node compare.js <plan.json> <figma dir> <run dir> [--only s1,s2] [--views v1,v2] [--jobs N] [--reuse] | --ref <ref run>');
    process.exit(1);
}
const { loadConfig, readJSON } = require('./lib/config');
const plan = readJSON(planFile);
const CFG = loadConfig(planFile);
const runDir = path.resolve(runDirArg);
const only = opt('--only') ? opt('--only').split(',') : null;
const viewsWanted = opt('--views') ? opt('--views').split(',') : null;
const jobs = Number(opt('--jobs') || Math.max(2, os.cpus().length - 2));
const outDir = path.join(runDir, 'compare');
fs.mkdirSync(outDir, { recursive: true });
const ALIGN = path.join(__dirname, 'align.js');
const figmaDir = figmaDirArg ? path.resolve(figmaDirArg) : null;
const framesJson = figmaDir ? path.join(figmaDir, 'frames.json') : null;
const frames = framesJson && fs.existsSync(framesJson) ? readJSON(framesJson).frames : [];
const framePng = (id) => path.join(figmaDir, 'frames', id.replace(':', '-') + '.png');
// plan.ignore: a regex or a list of regexes (game paths and Figma layer paths) for what can never match the design
const ignore = plan.ignore ? [].concat(plan.ignore).map((r) => `(?:${r})`).join('|') : null;
// reviewed false positives: kept out of the review images (default: accepted.json next to the plan)
// won't fix: accepted.json plus the classified entries ("kind") of the game's notes.json, both next to the plan
const gameDir = path.dirname(path.resolve(planFile));
const fromFile = (f) => (fs.existsSync(f) ? readJSON(f) : []);
const wontFix = fromFile(opt('--accepted') || path.join(gameDir, 'accepted.json')).concat(fromFile(path.join(gameDir, 'notes.json')).filter((n) => n.kind));
const acceptedFile = path.join(outDir, '_wontfix.json');
fs.writeFileSync(acceptedFile, JSON.stringify(wontFix, null, 1));

// ---------- the comparisons to make
const tasks = [];
const missing = [];
for (const c of plan.captures) {
    const keep = !!(only && !only.includes(c.state)); // with --only the other screens keep their earlier results
    const targets = refRun
        ? (c.views || plan.views || CFG.viewNames).map((v) => [v, ['ref']])
        : Object.entries(c.frames || {}).map(([v, id]) => [v, [id, ...((c.alt && c.alt[v]) || [])]]);
    for (const [view, ids] of targets) {
        if (viewsWanted && !viewsWanted.includes(view)) continue;
        const cap = path.join(runDir, view, `cap_${c.state}.png`);
        if (!fs.existsSync(cap)) {
            if (!keep) missing.push(`${c.state} ${view}: no capture`);
            continue;
        }
        ids.forEach((id, k) => {
            const tag = `${c.state}_${view}${k ? '_alt' + k : ''}`;
            const resFile = path.join(outDir, tag + '.json');
            let figma;
            const a = [];
            if (refRun) {
                figma = path.join(path.resolve(refRun), view, `cap_${c.state}.png`);
                if (!fs.existsSync(figma)) return missing.push(`${tag}: no reference capture ${figma}`);
            } else {
                if (!frames.find((f) => f.id === id)) return missing.push(`${tag}: Figma frame ${id} is not in frames.json`);
                figma = framePng(id);
                if (!fs.existsSync(figma)) return missing.push(`${tag}: no ${figma}`);
                a.push('--frame-json', framesJson, '--frame-id', id);
            }
            a.unshift('--figma', figma, '--game', cap, '--out', outDir, '--tag', tag);
            const dump = cap.replace(/\.png$/, '.json');
            if (fs.existsSync(dump)) a.push('--dump', dump);
            if (ignore) a.push('--ignore', ignore);
            if (plan.valuesRe) a.push('--values', plan.valuesRe);
            if (!refRun && fs.existsSync(acceptedFile)) a.push('--accepted', acceptedFile, '--view', view, '--state', c.state);
            if (opt('--radius')) a.push('--radius', opt('--radius'));
            const fresh = fs.existsSync(resFile) && (keep || (argv.includes('--reuse') && fs.statSync(resFile).mtimeMs > fs.statSync(cap).mtimeMs));
            tasks.push({ c, view, k, tag, args: a, resFile, skip: fresh || keep });
        });
    }
}

const runAlign = (t) =>
    new Promise((res) => {
        const p = spawn(process.execPath, [ALIGN, ...t.args], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (err += d));
        p.on('close', (code) => res({ code, out, err }));
    });

(async () => {
    const t0 = Date.now();
    const queue = tasks.filter((t) => !t.skip);
    const logs = {};
    await Promise.all(
        Array.from({ length: Math.min(jobs, queue.length) }, async () => {
            while (queue.length) {
                const t = queue.shift();
                const r = await runAlign(t);
                if (r.code !== 0) missing.push(`${t.tag}: align.js failed\n${r.err.trim().split('\n').slice(0, 6).join('\n')}`);
                logs[t.tag] = r.out;
            }
        }),
    );
    const results = [];
    for (const t of tasks) {
        if (!fs.existsSync(t.resFile)) continue;
        const r = readJSON(t.resFile);
        results.push({ state: t.c.state, view: t.view, alt: t.k, tag: t.tag, frame: r.frame, global: r.global, gameState: r.state, figmaElements: r.figmaElements, gameObjects: r.gameObjects, flagged: r.flagged, ignored: r.ignored || { figma: 0, game: 0, figmaLayers: [], gameObjects: [] }, values: r.values.length, warnings: r.warnings, dump: r.dump, note: t.c.note || '' });
    }
    // coverage: every Figma frame must be compared (frames / alt) or listed in plan.notCovered
    const used = new Set();
    for (const c of plan.captures) {
        Object.values(c.frames || {}).forEach((id) => used.add(id));
        Object.values(c.alt || {}).forEach((ids) => ids.forEach((id) => used.add(id)));
    }
    (plan.notCovered || []).forEach((n) => n.frames.forEach((id) => used.add(id)));
    const notInPlan = refRun ? [] : frames.filter((f) => !used.has(f.id)).map((f) => `${f.id} ${f.view} "${f.name}"`);
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify({ created: new Date().toISOString(), reference: refRun ? 'capture' : 'figma', results, missing, notCovered: plan.notCovered || [], notInPlan }, null, 1));
    writeReport(results, missing, notInPlan);

    const n = (r, v) => r.flagged.filter((f) => f.verdict === v && !f.accepted).length;
    console.log(`${tasks.length - tasks.filter((t) => t.skip).length} comparisons in ${((Date.now() - t0) / 1000).toFixed(1)}s (${jobs} at a time)`);
    console.log('screen'.padEnd(28) + 'global'.padEnd(10) + 'off'.padEnd(5) + 'minor'.padEnd(7) + 'not found'.padEnd(11) + 'accepted'.padEnd(10) + 'ignored (figma/game)');
    for (const r of results) console.log(`${r.tag.padEnd(28)}${(r.global.dx + ',' + r.global.dy).padEnd(10)}${String(n(r, 'off')).padEnd(5)}${String(n(r, 'minor')).padEnd(7)}${String(n(r, 'not found')).padEnd(11)}${String(r.flagged.filter((f) => f.accepted).length).padEnd(10)}${r.ignored.figma}/${r.ignored.game}${r.warnings.length ? '  WARN ' + r.warnings.join('; ') : ''}`);
    for (const m of missing) console.log('NOT COMPARED', m);
    for (const m of notInPlan) console.log('FRAME NOT IN THE PLAN', m);
    console.log(`report: ${path.join(runDir, 'report.html')}`);
})();

function writeReport(results, missing, notInPlan) {
    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const fmt = (v) => (typeof v === 'number' ? (v > 0 ? '+' : '') + v.toFixed(1) : '');
    let h = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Figma align - ${esc(plan.game)}</title><style>
body{font:13px/1.4 Segoe UI,Arial,sans-serif;background:#1b1b1f;color:#ddd;margin:20px}h1{font-size:20px}
h2{font-size:16px;margin-top:36px;border-top:1px solid #444;padding-top:14px}table{border-collapse:collapse;margin:8px 0}
td,th{border:1px solid #444;padding:3px 7px;text-align:left;vertical-align:top}th{background:#2a2a30}
.off{color:#ff5a5a}.minor{color:#ffc800}.nf{color:#c070ff}img{max-width:100%;border:1px solid #333;margin:6px 0}
.imgs{display:grid;grid-template-columns:1fr 1fr;gap:10px}.small{color:#999}</style></head><body>
<h1>Figma align - ${esc(plan.game)} - ${new Date().toLocaleString('en-GB')}</h1>
<table><tr><th>screen</th><th>view</th><th>reference</th><th>global shift</th><th>off</th><th>minor</th><th>not found</th><th>accepted</th><th>ignored (figma / game)</th></tr>`;
    for (const r of results) {
        const c = (v) => r.flagged.filter((f) => f.verdict === v && !f.accepted).length;
        h += `<tr><td><a href="#${r.tag}">${esc(r.state)}${r.alt ? ' (alt ' + r.alt + ')' : ''}</a></td><td>${r.view}</td><td>${esc(r.frame.name)} <span class="small">${esc(r.frame.id)}</span></td><td>${r.global.dx}, ${r.global.dy}</td><td class="off">${c('off')}</td><td class="minor">${c('minor')}</td><td class="nf">${c('not found')}</td><td class="small">${r.flagged.filter((f) => f.accepted).length}</td><td class="small">${r.ignored.figma} / ${r.ignored.game}</td></tr>`;
    }
    h += '</table>';
    if (missing.length) h += `<h2>Not compared</h2><pre>${esc(missing.join('\n'))}</pre>`;
    if (notInPlan.length) h += `<h2>Figma frames missing from the plan</h2><pre>${esc(notInPlan.join('\n'))}</pre>`;
    for (const r of results) {
        h += `<h2 id="${r.tag}">${esc(r.state)} - ${r.view}${r.alt ? ' (alt ' + r.alt + ')' : ''} - ${esc(r.frame.name)}</h2>`;
        if (r.note) h += `<p>${esc(r.note)}</p>`;
        h += `<p class="small">game state ${esc(r.gameState)}; global shift ${r.global.dx},${r.global.dy}; mean pixel diff ${r.global.meanAbsDiff}; game objects ${esc(JSON.stringify(r.gameObjects))}</p>`;
        h += '<table><tr><th>#</th><th>verdict</th><th>dx</th><th>dy</th><th>scale</th><th>score</th><th>object</th><th>configuration</th></tr>';
        for (const f of r.flagged.filter((f) => !f.accepted)) {
            const cls = f.verdict === 'off' ? 'off' : f.verdict === 'minor' ? 'minor' : 'nf';
            const cfg = f.pr ? 'probe: ' + Object.keys(f.pr).join(', ') : f.cfg ? f.cfg.map((x) => `${x.dpo} (${x.ax})`).join(', ') : '';
            h += `<tr><td>${f.mark || ''}</td><td class="${cls}">${f.verdict}</td><td>${fmt(f.dx)}</td><td>${fmt(f.dy)}</td><td>${f.scale && f.scale !== 1 ? f.scale : ''}</td><td>${f.score ?? ''}</td><td>${f.src === 'game' ? esc(f.path) : 'figma: ' + esc(f.path)}</td><td class="small">${esc(cfg)}</td></tr>`;
        }
        h += '</table>';
        const img = (s) => (fs.existsSync(path.join(outDir, r.tag + s)) ? `<a href="compare/${r.tag}${s}"><img src="compare/${r.tag}${s}"></a>` : '');
        h += `<div class="imgs">${img('_overlay.png')}${img('_marks.png')}${img('_diff.png')}</div>${img('_side.png')}${img('_sheet.png')}`;
        // WON'T FIX: what can never match or was classified, folded away (still measured, no crops)
        const acc = r.flagged.filter((f) => f.accepted), ig = r.ignored;
        const n = acc.length + r.values + ig.figma + ig.game;
        if (n) {
            h += `<details class="small"><summary>WON'T FIX: ${acc.length} classified, ${r.values} live values, ${ig.figma + ig.game} ignored</summary>`;
            if (acc.length) h += '<table><tr><th>reason</th><th>verdict</th><th>object</th><th>why</th></tr>' + acc.map((f) => `<tr><td>${esc(f.kind || 'accepted')}</td><td>${f.verdict}</td><td>${esc(f.path)}</td><td>${esc(f.accepted)}</td></tr>`).join('') + '</table>';
            if (ig.figma || ig.game) h += `<p>ignored by the plan, not measured. Figma: ${esc(ig.figmaLayers.join(', ') || '-')}; game: ${esc(ig.gameObjects.join(', ') || '-')}</p>`;
            if (r.values) h += `<p>live values (not compared; Figma | game):</p>${img('_values.png')}`;
            h += '</details>';
        }
    }
    fs.writeFileSync(path.join(runDir, 'report.html'), h + '</body></html>');
}
