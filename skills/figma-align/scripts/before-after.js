// The proof at the end of the loop: one self-contained HTML page (images embedded) with, per screen and view,
// the overlay of the first run next to the overlay of the final run (the Figma frame at 100%, the game at 50% on
// top), every object flagged in either run with its offset before -> after, and the configuration edit
// (file:line, from -> to) that moved it.
// Usage: node before-after.js --before <run dir> --after <run dir> [--ledger <ledger.json>] [--accepted <accepted.json>]
//        [--fixplan <fixplan.json>] [--notes <notes.json>] [--out <file.html>]
//   --before   the first full run (iteration 1), --after the final full check
//   --ledger   the edits; only those made between the two runs are shown
//   --accepted reviewed false positives: listed apart, not counted
//   --fixplan  escalations to explain what is still off (default: <after>/fixplan.json when it exists)
//   --notes    [{ "match": "<regex on the path>", "views": [...], "states": [...], "note": "..." }]: a reason or a
//              hand fix (file:line) for rows the ledger does not explain
// Writes <after>/before-after.html unless --out is given.
'use strict';
const fs = require('fs');
const path = require('path');
const im = require('./lib/imaging');

const argv = process.argv.slice(2);
const opt = (k) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : null);
const { loadConfig, gameOf, readJSON } = require('./lib/config');
if (!opt('--before') || !opt('--after')) {
    console.error('usage: node before-after.js --before <run dir> --after <run dir> [--ledger f] [--accepted f] [--fixplan f] [--notes f] [--out f]');
    process.exit(1);
}
const beforeDir = path.resolve(opt('--before'));
const afterDir = path.resolve(opt('--after'));
const CFG = loadConfig(afterDir);
const REPO = CFG.root;
const outFile = path.resolve(opt('--out') || path.join(afterDir, 'before-after.html'));
const sumB = readJSON(path.join(beforeDir, 'summary.json'));
const sumA = readJSON(path.join(afterDir, 'summary.json'));
const optJSON = (f, d) => (f && fs.existsSync(f) ? readJSON(f) : d);
const accepted = optJSON(opt('--accepted'), []);
// this run's notes, then the game's (<game dir>/notes.json, next to the plan: classifications that hold for every run)
const notes = optJSON(opt('--notes'), []).concat(optJSON(path.join(afterDir, '..', '..', 'notes.json'), []));
const fixplan = optJSON(opt('--fixplan') || path.join(afterDir, 'fixplan.json'), { escalate: [] });
const ledger = optJSON(opt('--ledger'), { edits: [] });
const game = gameOf(CFG, afterDir) || path.basename(path.dirname(path.dirname(afterDir)));

// reason codes: a short word in the report, explained once in the legend. Built in; the config's report.reasons adds
// or rewords them ({ "<code>": "<explanation>" }). A notes.json / accepted.json entry sets one with "kind".
const REASONS = Object.assign(
    {
        offset: 'Value off: the position in the code was a bit off from Figma; fixed by changing the value.',
        size: 'Size off: the scale or font size in the code differed from Figma; fixed by changing the value.',
        asset: 'Asset differs: the art we were given (texture, SVG, animation) is not the same as in Figma. No code value sets it: it needs a new export, not a code change.',
        live: 'Live value: server or session data (counters, history, clock, ids). It never equals the design.',
        state: 'Different game state: the design shows chips, lists or a mode that the capture does not (or the other way round).',
        match: 'Wrong match: repeated art was matched with the wrong copy. Not a real difference.',
        escalated: 'The planner could not tie it to one layout value: see the note next to it.',
    },
    (CFG.report && CFG.report.reasons) || {},
);
const usedReasons = new Set();
const matches = (rules, view, state, p) => rules.find((a) => new RegExp(a.match).test(p) && (!a.views || a.views.includes(view)) && (!a.states || a.states.includes(state)));
const BAD = new Set(['off', 'minor']);
const isOk = (it) => !!it && /^ok/.test(it.verdict);
const fmt = (v) => (typeof v !== 'number' ? '' : (v > 0 ? '+' : '') + (Math.round(v * 10) / 10).toString());
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const short = (p) => String(p || '').split('/').slice(-3).join('/');

// ---------- the edits made between the two runs, with their place in the source now
const tB = Date.parse(sumB.created), tA = Date.parse(sumA.created);
const edits = ledger.edits.filter((e) => e.status !== 'dry' && Date.parse(e.at) >= tB && Date.parse(e.at) <= tA);
for (const e of edits) {
    e.rel = path.relative(REPO, e.file).replace(/\\/g, '/');
    e.line = null;
    if (!fs.existsSync(e.file)) e.where = 'file missing';
    else if (e.status === 'applied') {
        const t = fs.readFileSync(e.file, 'utf8');
        const at = t.indexOf(e.after);
        if (at < 0) e.where = 'changed again since';
        else {
            const a = e.before.split(/\r?\n/), b = e.after.split(/\r?\n/);
            let i = 0;
            while (i < b.length - 1 && a[i] === b[i]) i++;
            e.line = t.slice(0, at).split('\n').length + i;
        }
    }
    e.value = `${e.priority ? '[' + e.priority + '] ' : ''}${e.bucket}.${e.key} ${e.from === undefined || e.from === null ? '(new)' : e.from} → ${e.to}`;
    e.place = `${e.rel}${e.line ? ':' + e.line : ''}`;
    // the changed lines of the declaration (the ledger keeps its text before and after)
    const a = e.before.split(/\r?\n/), b = e.after.split(/\r?\n/);
    e.diff = a.flatMap((l, i) => (l === b[i] ? [] : ['- ' + l.trim(), '+ ' + (b[i] || '').trim()]));
}
// links to an edit's line: VS Code (local), and the repository browser when the config's report.sourceUrl is set
// ({path}, {line}, {branch}; it shows the pushed branch, so the change is there only after a push)
let BRANCH = '';
try { BRANCH = require('child_process').execSync('git rev-parse --abbrev-ref HEAD', { cwd: REPO, encoding: 'utf8' }).trim(); } catch (err) {}
const SOURCE_URL = (CFG.report && CFG.report.sourceUrl) || '';
const linksOf = (e) => {
    const abs = path.resolve(REPO, e.rel).replace(/\\/g, '/');
    const name = path.basename(e.rel) + (e.line ? ':' + e.line : '');
    let h = `<a href="vscode://file/${encodeURI(abs)}${e.line ? ':' + e.line : ''}" title="${esc(e.place)}">${esc(name)}</a>`;
    if (SOURCE_URL) h += ` <a class="dim" href="${esc(SOURCE_URL.replace('{path}', encodeURI(e.rel)).replace('{line}', e.line || 1).replace('{branch}', encodeURIComponent(BRANCH)))}">repo</a>`;
    return h;
};
// the applied edits that moved an object: recorded with the edit (objects), else the object's own configuration links
const editsFor = (view, it) =>
    edits.filter((e) => {
        if (e.status !== 'applied' || !it) return false;
        if (e.objects) return e.objects.some((o) => o === `${view}|${it.path}` || `${view}|${it.path}`.startsWith(o + '/'));
        const dpos = [...(it.cfg || []).map((c) => c.dpo), ...Object.keys(it.pr || {})];
        return dpos.includes(e.dpo) && e.expect && e.expect[view] !== undefined;
    });
const escalationFor = (view, p) => (fixplan.escalate || []).find((x) => (x.view === view && x.path === p) || (x.because || []).some((b) => b.view === view && b.path === p));

// ---------- one comparison: its result json and its overlay
const resultOf = (dir, tag) => {
    const f = path.join(dir, 'compare', tag + '.json');
    return fs.existsSync(f) ? readJSON(f) : null;
};
function overlay(res) {
    const ref = im.readPNG(res.figma);
    let g = im.readPNG(res.game);
    if (g.w !== ref.w || g.h !== ref.h) g = im.resize(g, ref.w, ref.h);
    return 'data:image/png;base64,' + im.encodePNG(im.blend(ref, g, 0.5)).toString('base64');
}
// the same object in the other run: same source and path, the nearest box when the path repeats
function counterpart(res, it) {
    if (!res) return null;
    const list = (it.src === 'figma' ? res.A : res.B).filter((x) => x.path === it.path);
    const d = (x) => Math.hypot(x.x + x.w / 2 - (it.x + it.w / 2), x.y + x.h / 2 - (it.y + it.h / 2));
    return list.sort((p, q) => d(p) - d(q))[0] || null;
}
const counts = (res, view, state) => {
    const c = { off: 0, minor: 0, 'not found': 0 };
    if (res) for (const f of res.flagged) if (c[f.verdict] !== undefined && !matches(accepted, view, state, f.path)) c[f.verdict]++;
    return c;
};

// ---------- per state and view: the variant with the fewest differences in the final run
const groups = new Map();
for (const r of sumA.results) {
    const k = `${r.state}|${r.view}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
}
const screens = [];
for (const list of groups.values()) {
    const scored = list.map((r) => {
        const c = counts(resultOf(afterDir, r.tag), r.view, r.state);
        return { r, n: c.off + c.minor };
    });
    scored.sort((a, b) => a.n - b.n || a.r.alt - b.r.alt);
    const r = scored[0].r;
    const resA = resultOf(afterDir, r.tag);
    const resB = resultOf(beforeDir, r.tag);
    const rB = sumB.results.find((x) => x.tag === r.tag);
    screens.push({ r, rB, resA, resB, variants: list.length });
}

// ---------- rows: every object flagged before or after
function rowsOf(s) {
    const { r, resA, resB } = s;
    const rows = [];
    const add = (b, a) => {
        const it = b || a;
        if (!it) return;
        const row = { path: it.path, src: it.src || (it.cls ? 'game' : 'figma'), b, a };
        const bBad = b && (BAD.has(b.verdict) || b.verdict === 'not found');
        if (a && a.verdict === 'not found') row.status = 'not matched';
        else if (bBad && isOk(a)) row.status = 'fixed';
        else if (bBad && a && BAD.has(a.verdict)) row.status = 'still off';
        else if (!bBad && a && BAD.has(a.verdict)) row.status = 'new';
        else row.status = a ? a.verdict : 'gone';
        const acc = matches(accepted, r.view, r.state, row.path);
        if (acc) row.accepted = acc.reason || 'accepted';
        const note = matches(notes, r.view, r.state, row.path);
        if (note) row.note = note.note;
        const x = escalationFor(r.view, row.path);
        if (x) row.escalated = x.reason;
        row.edits = editsFor(r.view, a || b);
        row.kind = (note && note.kind) || (acc && acc.kind) || (x && row.status !== 'fixed' ? 'escalated' : '');
        rows.push(row);
    };
    const seen = new Set();
    for (const f of resB ? resB.flagged : []) {
        const it = { ...f, src: f.src };
        const a = counterpart(resA, it);
        if (a) seen.add(a);
        add(f, a ? { ...a, src: f.src } : null);
    }
    for (const f of resA ? resA.flagged : []) {
        const a0 = counterpart(resA, f);
        if (a0 && seen.has(a0)) continue;
        const b = counterpart(resB, f);
        add(b ? { ...b, src: f.src } : null, f);
    }
    // a child moves with its parent: it takes the edits of the nearest flagged ancestor
    for (const row of rows.filter((x) => !x.edits.length && x.src === 'game')) {
        const anc = rows.filter((x) => x.edits.length && x.src === 'game' && row.path.startsWith(x.path + '/')).sort((p, q) => q.path.length - p.path.length)[0];
        if (anc) row.edits = anc.edits;
    }
    // a fixed row's reason is what its edit changed
    for (const row of rows) if (!row.kind && row.edits.length) row.kind = row.edits.some((e) => /(^|\.)(scale|scaleX|scaleY|fontSize)$/.test(e.key)) ? 'size' : 'offset';
    const rank = { new: 0, 'still off': 1, 'not matched': 2, fixed: 3 };
    const mag = (row) => Math.max(...[row.b, row.a].filter(Boolean).map((x) => Math.hypot(x.dx || 0, x.dy || 0)));
    rows.sort((p, q) => (rank[p.status] ?? 4) - (rank[q.status] ?? 4) || mag(q) - mag(p));
    return rows;
}

// ---------- the page
// compact: the offset coloured by its verdict (hover: the verdict)
const VC = { off: 'bad', minor: 'warn', 'not found': 'nf' };
const where = (x) => (!x ? '<span class="dim">-</span>' : x.dx === undefined || x.verdict === 'not found' ? `<span class="${VC[x.verdict] || 'dim'}">${esc(x.verdict)}</span>` : `<span class="${VC[x.verdict] || 'ok'}" title="${esc(x.verdict)}">${fmt(x.dx)}, ${fmt(x.dy)}${x.scale && x.scale !== 1 ? ' ×' + x.scale : ''}</span>`);
const STATUS = { fixed: 'ok', 'still off': 'bad', new: 'bad', 'not matched': 'nf' };
let h = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Figma align before / after - ${esc(game)}</title><style>
body{font:13px/1.45 Segoe UI,Arial,sans-serif;background:#1b1b1f;color:#ddd;margin:20px 28px}h1{font-size:20px;margin:0 0 4px}
h2{font-size:16px;margin:40px 0 6px;border-top:1px solid #444;padding-top:16px}h3{font-size:13px;margin:14px 0 4px;color:#aaa}
table{border-collapse:collapse;margin:8px 0}td,th{border:1px solid #444;padding:3px 8px;text-align:left;vertical-align:top}
th{background:#2a2a30}a{color:#7ab7ff}.dim{color:#888}.ok{color:#5ad17a}.warn{color:#ffc800}pre.diff{margin:4px 0;font-size:12px}.bad{color:#ff5a5a}.nf{color:#c070ff}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:start}.pair figure{margin:0}
.pair figcaption{font-weight:600;margin-bottom:4px}.pair img{width:100%;border:1px solid #333;cursor:zoom-in}
.port .pair{max-width:1100px}#lb{display:none;position:fixed;inset:0;background:#000d;overflow:auto;cursor:zoom-out;z-index:9}
#lb img{display:block;margin:20px auto}details{margin:8px 0}summary{cursor:pointer;color:#aaa}code{color:#9cdcfe}
</style></head><body>
<h1>Figma align: before / after, ${esc(game)}</h1>
<p class="dim">Before: ${esc(path.basename(beforeDir))} (${esc(sumB.created)}). After: ${esc(path.basename(afterDir))} (${esc(sumA.created)}).<br>
Each picture is the Figma frame at 100% with the game screenshot at 50% on top. Where the game matches the design the
picture is sharp; where it does not, the element shows twice. Click a picture to see it at full size.
Offsets are game minus Figma in px: dx &gt; 0 = the game is to the right, dy &gt; 0 = lower.</p>
<table><tr><th>screen</th><th>view</th><th>Figma frame</th><th>off</th><th>minor</th><th>not found</th><th>mean pixel diff</th></tr>`;
const arrow = (b, a) => `${b === undefined ? '-' : b} → <b class="${a > 0 ? 'bad' : 'ok'}">${a}</b>`;
for (const s of screens) {
    const cB = counts(s.resB, s.r.view, s.r.state), cA = counts(s.resA, s.r.view, s.r.state);
    const has = !!s.resB;
    h += `<tr><td><a href="#${esc(s.r.tag)}">${esc(s.r.state)}</a></td><td>${s.r.view}</td><td>${esc(s.r.frame.name)} <span class="dim">${esc(s.r.frame.id)}</span></td>`;
    for (const v of ['off', 'minor', 'not found']) h += `<td>${arrow(has ? cB[v] : undefined, cA[v])}</td>`;
    h += `<td>${s.rB ? s.rB.global.meanAbsDiff : '-'} → ${s.r.global.meanAbsDiff}</td></tr>`;
}
h += '</table>';
h += '<!--REASONS-->';

if (edits.length) {
    h += `<details><summary>${edits.length} configuration edits</summary>`;
    h += '<table><tr><th>id</th><th>file:line</th><th>value</th><th>DPO</th><th>moves</th><th>status</th></tr>';
    for (const e of edits) {
        const moves = Object.entries(e.expect || {}).map(([v, d]) => `${v} ${fmt(d)}`).join(', ');
        h += `<tr><td>${esc(e.id)}</td><td><code>${esc(e.place)}</code>${e.where ? ' <span class="dim">(' + esc(e.where) + ')</span>' : ''}</td><td>${esc(e.value)}</td><td class="dim">${esc(e.dpo)}</td><td>${esc(moves)}</td><td class="${e.status === 'applied' ? 'ok' : 'bad'}">${esc(e.status)}</td></tr>`;
    }
    h += '</table></details>';
} else h += '<p class="dim">No configuration edits were made between the two runs.</p>';

const uncovered = [...(sumA.missing || []), ...(sumA.notInPlan || []).map((x) => 'not in the plan: ' + x), ...(sumA.notCovered || []).map((n) => `${(n.frames || []).join(', ')}: ${n.reason || n.note || ''}`)];
if (uncovered.length) h += `<details><summary>${uncovered.length} Figma frames not compared</summary><pre>${esc(uncovered.join('\n'))}</pre></details>`;

for (const s of screens) {
    const { r } = s;
    h += `<section class="${r.view === 'port' ? 'port' : ''}"><h2 id="${esc(r.tag)}">${esc(r.state)}, ${r.view}: ${esc(r.frame.name)} <span class="dim">${esc(r.frame.id)}</span></h2>`;
    if (r.note) h += `<p>${esc(r.note)}</p>`;
    if (s.variants > 1) h += `<p class="dim">Variant ${r.alt ? 'alt ' + r.alt : 'main frame'} of ${s.variants}: the one with the fewest differences in the final run.</p>`;
    const cB = counts(s.resB, r.view, r.state), cA = counts(s.resA, r.view, r.state);
    const cap = (c) => `${c.off} off, ${c.minor} minor, ${c['not found']} not found`;
    h += '<div class="pair">';
    h += `<figure><figcaption>BEFORE <span class="dim">${s.resB ? cap(cB) : ''}</span></figcaption>${s.resB ? `<img src="${overlay(s.resB)}">` : '<p class="dim">Not captured in the first run.</p>'}</figure>`;
    h += `<figure><figcaption>AFTER <span class="dim">${cap(cA)}</span></figcaption><img src="${overlay(s.resA)}"></figure></div>`;

    const rows = rowsOf(s);
    const shown = rows.filter((x) => !x.accepted), acc = rows.filter((x) => x.accepted);
    if (shown.length) {
        h += '<h3>Objects</h3><table><tr><th>status</th><th>object</th><th>before</th><th>after</th><th>change</th><th>reason</th><th>details</th></tr>';
        for (const x of shown) {
            const why = [
                ...x.edits.map((e) => `<code>${esc(e.place)}</code> ${esc(e.value)} <span class="dim">(${esc(e.id)})</span>${e.diff.length ? `<pre class="diff">${esc(e.diff.join('\n'))}</pre>` : ''}`),
                x.note ? esc(x.note) : '',
                // a classified note explains the row: the planner's escalation would only repeat it less well
                x.escalated && x.status !== 'fixed' && !(x.note && x.kind) ? 'escalated: ' + esc(x.escalated) : '',
            ].filter(Boolean);
            if (x.kind) usedReasons.add(x.kind);
            const change = x.edits.length ? x.edits.map((e) => `${linksOf(e)} <span class="dim">${esc(e.from)} → ${esc(e.to)}</span>`).join('<br>') : '<span class="dim">-</span>';
            const first = x.note || (x.escalated && x.status !== 'fixed' ? x.escalated : '') || (x.edits[0] ? x.edits[0].value : '');
            const details = why.length ? `<details><summary>${esc(first.length > 48 ? first.slice(0, 46) + '…' : first)}</summary>${why.join('<br>')}</details>` : '<span class="dim">-</span>';
            const reason = x.kind ? `<span title="${esc(REASONS[x.kind] || '')}">${esc(x.kind)}</span>` : '<span class="dim">-</span>';
            h += `<tr><td class="${STATUS[x.status] || 'dim'}">${esc(x.status)}</td><td title="${esc(x.path)}">${x.src === 'figma' ? '<span class="dim">figma:</span> ' : ''}${esc(short(x.path))}</td><td>${where(x.b)}</td><td>${where(x.a)}</td><td>${change}</td><td>${reason}</td><td>${details}</td></tr>`;
        }
        h += '</table>';
    } else h += '<p class="ok">Nothing flagged in either run.</p>';
    if (acc.length) {
        h += `<details><summary>${acc.length} accepted as not a layout difference</summary><table><tr><th>object</th><th>before</th><th>after</th><th>reason</th><th>why</th></tr>`;
        for (const x of acc) {
            if (x.kind) usedReasons.add(x.kind);
            h += `<tr><td title="${esc(x.path)}">${esc(short(x.path))}</td><td>${where(x.b)}</td><td>${where(x.a)}</td><td>${esc(x.kind || '-')}</td><td>${esc(x.accepted)}</td></tr>`;
        }
        h += '</table></details>';
    }
    h += '</section>';
}
h += `<div id="lb"><img></div><script>
document.addEventListener('click', function (e) {
  var lb = document.getElementById('lb');
  if (e.target.closest('#lb')) { lb.style.display = 'none'; return; }
  if (e.target.tagName === 'IMG' && e.target.closest('.pair')) { lb.querySelector('img').src = e.target.src; lb.style.display = 'block'; lb.scrollTop = 0; }
});
document.addEventListener('keydown', function (e) { if (e.key === 'Escape') document.getElementById('lb').style.display = 'none'; });
</script></body></html>`;
const legend = [...usedReasons].map((k) => `<tr><td><b>${esc(k)}</b></td><td>${esc(REASONS[k] || 'not in the legend: add it to report.reasons in the config')}</td></tr>`).join('');
h = h.replace('<!--REASONS-->', legend ? `<h3>Reasons</h3><table>${legend}</table>` : '');
fs.writeFileSync(outFile, h);

const tally = (k) => screens.reduce((n, s) => n + rowsOf(s).filter((x) => !x.accepted && x.status === k).length, 0);
console.log(`${screens.length} screens: ${tally('fixed')} fixed, ${tally('still off')} still off, ${tally('new')} new, ${tally('not matched')} not matched; ${edits.length} edits`);
console.log(`${outFile} (${(fs.statSync(outFile).size / 1048576).toFixed(1)} MB)`);
