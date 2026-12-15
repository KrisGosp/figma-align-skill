// Turns the findings of a compared run into layout edits: <run dir>/fixplan.json.
// Usage: node fixplan.js <run dir> [--min-score 0.75] [--min-px 0.5] [--min-size 0.02] [--accepted <accepted.json>] [--ledger <ledger.json>]
// The views and how each resolves a holder's buckets come from the config (views, layout.resolve).
//
// For every game object that is off (score >= min-score, |dx| or |dy| >= min-px) in one or more screens:
//  1. group by view + object; the offset is the median over the screens (a spread over 2 px = not one layout error);
//  2. bind each axis to the layout value that positions the object: the runtime probe (exact), else the static
//     link (the holder resolving to exactly the object's x / y), else the nearest positioned ancestor;
//  3. per holder key and view, the change is -offset / (screen px per unit); views where the same object is
//     measured aligned must not move;
//  4. simulate layout.resolve for every view and pick the bucket edits that give each view its change and leave
//     the others where they are (edit the shared bucket when its views agree, else the view's own bucket);
//  5. a descendant is not moved in the same view and axis as its ancestor (the ancestor's move carries it).
// Sizes (scale = game / Figma, |scale - 1| >= min-size): bound to the holder key that sets the object's size (sz in the
// dump: scale / scaleX / scaleY, or textStyle.fontSize), else the nearest ancestor's scale; the new value is the old
// one / scale (fontSize whole px, scale 3 decimals), planned per bucket like a position. Size goes first: an object
// whose size (or an ancestor's) is edited is not moved in that view this iteration; its position is measured again
// after the rebuild. Only objects at least SIZE_SIDE px on their short side vote "size is right".
// What cannot be bound or planned goes to "escalate", with the owner view to read.
'use strict';
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const opt = (k, d) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : d);
const runDir = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
if (!runDir) {
    console.error('usage: node fixplan.js <run dir> [--min-score 0.75] [--min-px 0.5] [--accepted f] [--ledger f]');
    process.exit(1);
}
const { loadConfig, readJSON, resolveBucket, ownBucket, readsBefore } = require('./lib/config');
const CFG = loadConfig(runDir);
if (!CFG.layout) {
    console.error('the config has no layout model (report-only project): nothing to plan');
    process.exit(0);
}
const LAYOUT = CFG.layout;
const minScore = Number(opt('--min-score', 0.75));
const minPx = Number(opt('--min-px', 0.5));
const minSize = Number(opt('--min-size', 0.02));
const SIZE_SIDE = 30; // the same as align.js: smaller objects are not measured in size
const rnd = (v) => Math.round(v * 10000) / 10000;
const accepted = opt('--accepted') && fs.existsSync(opt('--accepted')) ? readJSON(opt('--accepted')) : [];
const ledger = opt('--ledger') && fs.existsSync(opt('--ledger')) ? readJSON(opt('--ledger')) : { edits: [] };
const summary = readJSON(path.join(runDir, 'summary.json'));
const VIEWS = CFG.viewNames;
const median = (a) => {
    const s = [...a].sort((x, y) => x - y);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const isAccepted = (view, state, p) => accepted.some((a) => new RegExp(a.match).test(p) && (!a.views || a.views.includes(view)) && (!a.states || a.states.includes(state)));

// ---------- measured objects of the main frames
const dumps = new Map();
const dumpOf = (f) => {
    if (!f) return null;
    if (!dumps.has(f)) dumps.set(f, fs.existsSync(f) ? readJSON(f) : null);
    return dumps.get(f);
};
// an object's index and its ancestors' in a dump
const chainOf = (d, i) => {
    const out = [];
    for (let a = i; a >= 0 && d.pixi[a]; a = d.pixi[a].p) out.push(a);
    return out;
};
const groups = new Map(); // view|path -> { view, path, hits: [] }
const okSeen = new Map(); // view|path -> states measured aligned
const sizeGroups = new Map(); // view|path -> { view, path, hits: [] }: size off
const sizeOk = new Map(); // view|path -> measured at the right size
const resByTag = new Map(); // tag -> the measured game objects (B), to test whether an ancestor's scale explains them
for (const r of summary.results.filter((x) => !x.alt)) {
    const res = readJSON(path.join(runDir, 'compare', `${r.tag}.json`));
    resByTag.set(r.tag, res.B);
    for (const b of res.B) {
        if (b.dx === undefined || b.score < minScore || b.verdict === 'ambiguous' || b.verdict === 'not found') continue;
        const key = `${r.view}|${b.path}`;
        if (Math.abs((b.scale || 1) - 1) >= minSize) {
            // the size first: the position of an object at the wrong size is measured again after the size fix
            if (isAccepted(r.view, r.state, b.path)) continue;
            if (!sizeGroups.has(key)) sizeGroups.set(key, { view: r.view, path: b.path, hits: [] });
            sizeGroups.get(key).hits.push({ state: r.state, tag: r.tag, dump: res.dump, ...b });
            continue;
        }
        if (Math.min(b.w, b.h) >= SIZE_SIDE) sizeOk.set(key, { view: r.view, path: b.path, item: { ...b, dump: res.dump }, states: ((sizeOk.get(key) || {}).states || []).concat(r.state) });
        if (Math.abs(b.dx) < minPx && Math.abs(b.dy) < minPx) {
            okSeen.set(key, { view: r.view, path: b.path, item: { ...b, dump: res.dump }, states: ((okSeen.get(key) || {}).states || []).concat(r.state) });
            continue;
        }
        if (isAccepted(r.view, r.state, b.path)) continue;
        if (!groups.has(key)) groups.set(key, { view: r.view, path: b.path, hits: [] });
        groups.get(key).hits.push({ state: r.state, tag: r.tag, dump: res.dump, ...b });
    }
}

// ---------- binding: which DPO key moves this object along an axis, and by how many screen px per unit
const label = (p) => String(p).split('/').pop().replace(/\[\d+\]$/, '');
function bindAxis(it, axis) {
    const si = axis === 'x' ? 2 : 3, oi = axis === 'x' ? 3 : 2, li = axis === 'x' ? 0 : 1;
    if (it.pr) {
        let best = null;
        for (const [dpo, eff] of Object.entries(it.pr)) {
            for (const key of ['x', 'y']) {
                const e = eff[key];
                if (!e || Math.abs(e[si]) < 0.5 || Math.abs(e[oi]) > 0.25 * Math.abs(e[si])) continue;
                const direct = Math.abs(e[li]) >= 0.5; // moves the object's own position, not its parent
                const rank = (direct ? 2 : 1) + (key === axis ? 0.5 : 0);
                if (!best || rank > best.rank) best = { dpo, key, k: e[si], how: direct ? 'probe' : 'probe (via parent)', rank };
            }
        }
        if (best) return best;
    }
    const links = it.cfg || [];
    let cands = links.filter((c) => c.ax === 'xy');
    if (!cands.length) cands = links.filter((c) => c.ax === axis);
    if (cands.length > 1) {
        // several equal values: prefer the DPO named after the object (doubleButton -> doubleButtonPosition)
        const l = label(it.path).toLowerCase();
        const named = cands.filter((c) => c.dpo.split('.').pop().toLowerCase().startsWith(l));
        if (named.length) cands = [named.sort((a, b) => a.dpo.length - b.dpo.length)[0]];
    }
    if (cands.length === 1) return { dpo: cands[0].dpo, key: axis, k: it.ps ? it.ps[axis === 'x' ? 0 : 1] : 1, how: 'static' };
    return cands.length > 1 ? { ambiguous: cands.map((c) => c.dpo) } : null;
}
function bind(it) {
    const out = { x: bindAxis(it, 'x'), y: bindAxis(it, 'y') };
    if ((out.x && out.x.dpo) || (out.y && out.y.dpo)) return out;
    // nothing positions the object itself: the nearest ancestor that is positioned by configuration
    const d = dumpOf(it.dump);
    if (!d) return out;
    for (let p = it.p, hops = 0; p >= 0 && hops < 6; hops++) {
        const a = d.pixi[p];
        if (!a) break;
        if (a.cfg || a.pr) {
            const ax = { x: bindAxis(a, 'x'), y: bindAxis(a, 'y') };
            for (const k of ['x', 'y']) if (ax[k] && ax[k].dpo) ax[k].how = `ancestor ${label(a.path)}`;
            if ((ax.x && ax.x.dpo) || (ax.y && ax.y.dpo)) return { ...ax, via: a.path, viaI: a.i };
        }
        p = a.p;
    }
    return out;
}

// ---------- size binding: the DPO key that sets the object's size, else the nearest ancestor's scale
function pickSize(links, it) {
    let c = links.filter((l) => l.same);
    if (!c.length) c = links.filter((l) => l.pos);
    if (!c.length) c = links;
    if (c.length > 1) {
        const l = label(it.path).toLowerCase();
        const named = c.filter((x) => x.dpo.split('.').pop().toLowerCase().startsWith(l));
        if (named.length === 1) c = named;
    }
    const keys = [...new Set(c.map((x) => `${x.dpo}|${x.key}`))];
    return keys.length === 1 ? c[0] : { ambiguous: keys.map((k) => k.replace('|', ' ')) };
}
// does a scale f (game / Figma) of ancestor `anc` explain the offsets of the other objects measured inside it?
// A container scaled by f moves each child's centre c by (1 - 1 / f) * (c - origin).
function ancestorExplains(it, anc, f) {
    const B = resByTag.get(it.tag);
    const d = dumpOf(it.dump);
    if (!B || !d || !anc.wo) return 0;
    const k = 1 - 1 / f;
    let obs = 0, res = 0, n = 0;
    for (const b of B) {
        if (b.dx === undefined || b.score < minScore || b.i === it.i || b.verdict === 'ambiguous' || !chainOf(d, b.i).includes(anc.i)) continue;
        const px = k * (b.x + b.w / 2 - anc.wo[0]), py = k * (b.y + b.h / 2 - anc.wo[1]);
        obs += b.dx * b.dx + b.dy * b.dy;
        res += (b.dx - px) ** 2 + (b.dy - py) ** 2;
        n++;
    }
    // at least 3 objects, offsets worth explaining (mean over 2 px), and the scale explains three quarters of them
    return n >= 3 && obs > 4 * n && res < 0.25 * obs ? n : 0;
}
// the nearest ancestor of `it` (in its dump) with a scale link: { a, s } or null
function scaledAncestor(it) {
    const d = dumpOf(it.dump);
    if (!d) return null;
    for (let p = it.p, hops = 0; p >= 0 && hops < 6; hops++) {
        const a = d.pixi[p];
        if (!a) break;
        const sc = (a.sz || []).filter((x) => x.kind === 'scale');
        if (sc.length) return { a, s: pickSize(sc, a) };
        p = a.p;
    }
    return null;
}
function bindSize(it) {
    if (it.sz && it.sz.length) {
        // an own size value, unless an ancestor's scale explains the offsets around it: then the whole group is scaled
        const up = it.tag && it.scale ? scaledAncestor(it) : null;
        const n = up && !up.s.ambiguous ? ancestorExplains(it, up.a, it.scale) : 0;
        if (n) return { dpo: up.s.dpo, key: up.s.key, kind: 'scale', how: `size via ancestor ${label(up.a.path)} (its scale explains the offsets of ${n} objects inside)`, via: up.a.path, viaI: up.a.i };
        const s = pickSize(it.sz, it);
        return s.ambiguous ? s : { dpo: s.dpo, key: s.key, kind: s.kind, how: s.same ? 'size (same object)' : 'size (equal value)' };
    }
    const d = dumpOf(it.dump);
    if (!d) return null;
    for (let p = it.p, hops = 0; p >= 0 && hops < 6; hops++) {
        const a = d.pixi[p];
        if (!a) break;
        const sc = (a.sz || []).filter((x) => x.kind === 'scale');
        if (sc.length) {
            const s = pickSize(sc, a);
            if (s.ambiguous) return s;
            return { dpo: s.dpo, key: s.key, kind: 'scale', how: `size via ancestor ${label(a.path)}`, via: a.path, viaI: a.i };
        }
        p = a.p;
    }
    return null;
}

// ---------- desired changes per DPO key and view
const wants = new Map(); // dpo|key -> { dpo, key, views: { view: [{ delta, hit }] }, how }
const escalate = [];
const dpoInfo = (id, hit) => {
    const d = dumpOf(hit.dump);
    if (d && d.dpos[id]) return d.dpos[id];
    for (const dd of dumps.values()) if (dd && dd.dpos[id]) return dd.dpos[id];
    return null;
};
const planned = []; // { view, i, axis, dump } for the double-correction check
for (const g of groups.values()) {
    const dx = median(g.hits.map((h) => h.dx));
    const dy = median(g.hits.map((h) => h.dy));
    const spread = Math.max(...g.hits.map((h) => Math.max(Math.abs(h.dx - dx), Math.abs(h.dy - dy))));
    const best = [...g.hits].sort((a, b) => b.score - a.score)[0];
    const because = g.hits.map((h) => ({ state: h.state, view: g.view, tag: h.tag, mark: h.mark, dx: h.dx, dy: h.dy, score: h.score }));
    if (spread > 2) {
        escalate.push({ view: g.view, path: g.path, owner: best.owner, dx, dy, because, objs: g.hits.map((h) => ({ i: h.i, dump: h.dump })), reason: `the offset differs between screens by ${spread.toFixed(1)} px: not one layout value` });
        continue;
    }
    const b = bind(best);
    for (const [axis, d] of [['x', dx], ['y', dy]]) {
        if (Math.abs(d) < minPx) continue;
        const bx = b[axis];
        if (!bx || !bx.dpo) {
            escalate.push({ view: g.view, path: g.path, owner: best.owner, axis, offset: d, because, objs: g.hits.map((h) => ({ i: h.i, dump: h.dump })), reason: bx && bx.ambiguous ? `several configuration values match: ${bx.ambiguous.join(', ')}` : 'no configuration value positions it (computed in code)' });
            continue;
        }
        const delta = Math.round(-d / bx.k);
        if (!delta) continue;
        const id = `${bx.dpo}|${bx.key}`;
        if (!wants.has(id)) wants.set(id, { dpo: bx.dpo, key: bx.key, views: {}, how: new Set(), hits: [] });
        const w = wants.get(id);
        (w.views[g.view] = w.views[g.view] || []).push({ delta, path: g.path });
        w.how.add(bx.how);
        w.hits.push(...because.map((x) => ({ ...x, path: g.path, axis, how: bx.how })));
        planned.push({ id, view: g.view, i: b.viaI !== undefined ? b.viaI : best.i, axis, dump: best.dump });
    }
}
// sizes: the wanted ratio (new value / old value) per DPO key and view
const sizePlanned = []; // { id, view, i, dump }: size edits, for "size first" and the double-correction check
for (const g of sizeGroups.values()) {
    const scale = median(g.hits.map((h) => h.scale));
    const spread = Math.max(...g.hits.map((h) => Math.abs(h.scale - scale)));
    const best = [...g.hits].sort((a, b) => b.score - a.score)[0];
    const because = g.hits.map((h) => ({ state: h.state, view: g.view, tag: h.tag, mark: h.mark, dx: h.dx, dy: h.dy, scale: h.scale, score: h.score }));
    if (spread > 0.02) {
        escalate.push({ view: g.view, path: g.path, owner: best.owner, scale, because, reason: `the size differs between screens by ${(spread * 100).toFixed(1)}%: not one layout value` });
        continue;
    }
    const b = bindSize(best);
    if (!b || !b.dpo) {
        escalate.push({ view: g.view, path: g.path, owner: best.owner, scale, because, reason: b && b.ambiguous ? `several size values match: ${b.ambiguous.join(', ')}` : 'no configuration value sets its size (scale / fontSize): computed in code' });
        continue;
    }
    const id = `${b.dpo}|${b.key}`;
    if (!wants.has(id)) wants.set(id, { dpo: b.dpo, key: b.key, size: b.kind, views: {}, how: new Set(), hits: [] });
    const w = wants.get(id);
    (w.views[g.view] = w.views[g.view] || []).push({ ratio: 1 / scale, path: g.path });
    w.how.add(b.how);
    w.hits.push(...because.map((x) => ({ ...x, path: g.path, axis: 'size', how: b.how })));
    sizePlanned.push({ id, view: g.view, i: b.viaI !== undefined ? b.viaI : best.i, dump: best.dump });
}
// objects measured at the right size vote "no change" on whatever sets their size
for (const ok of sizeOk.values()) {
    const b = bindSize(ok.item);
    if (!b || !b.dpo) continue;
    const w = wants.get(`${b.dpo}|${b.key}`);
    if (w && w.size) (w.views[ok.view] = w.views[ok.view] || []).push({ ratio: 1, path: ok.path, aligned: ok.states });
}

// aligned objects bound to a DPO key pin its views to 0
// (an object aligned in a view is a vote for "no change" on whatever positions it, its ancestor included:
// one board cell 1.5 px off among forty aligned ones must not move the board)
for (const ok of okSeen.values()) {
    const b = bind(ok.item);
    for (const axis of ['x', 'y']) {
        const bx = b[axis];
        if (!bx || !bx.dpo) continue;
        const w = wants.get(`${bx.dpo}|${bx.key}`);
        if (w && !w.size) (w.views[ok.view] = w.views[ok.view] || []).push({ delta: 0, path: ok.path, aligned: ok.states });
    }
}

// ---------- double correction: drop an edit whose object has an ancestor moved in the same view and axis
const dropped = [];
for (const p of planned) {
    const d = dumpOf(p.dump);
    if (!d) continue;
    for (let a = d.pixi[p.i] ? d.pixi[p.i].p : -1; a >= 0; a = d.pixi[a] ? d.pixi[a].p : -1) {
        const anc = planned.find((q) => q !== p && q.view === p.view && q.axis === p.axis && q.i === a && q.dump === p.dump && q.id !== p.id);
        if (anc) {
            const w = wants.get(p.id);
            if (w && w.views[p.view]) {
                dropped.push(`${p.id} in ${p.view}: its ancestor moves with ${anc.id}`);
                delete w.views[p.view];
            }
            break;
        }
    }
}

// size first: no position edit for an object whose size, or an ancestor's, is edited in the same view
for (const p of planned) {
    const d = dumpOf(p.dump);
    if (!d) continue;
    const s = sizePlanned.find((q) => q.view === p.view && q.dump === p.dump && chainOf(d, p.i).includes(q.i));
    const w = wants.get(p.id);
    if (s && w && w.views[p.view]) {
        dropped.push(`${p.id} in ${p.view}: the size goes first (${s.id}); measured again after the rebuild`);
        delete w.views[p.view];
    }
}
// the same for position findings that could not be planned: inside an object whose size changes they wait a round
for (let k = escalate.length - 1; k >= 0; k--) {
    const x = escalate[k];
    if (!x.objs) continue;
    const s = sizePlanned.find((q) => q.view === x.view && x.objs.some((o) => o.dump === q.dump && dumpOf(o.dump) && chainOf(dumpOf(o.dump), o.i).includes(q.i)));
    if (s) {
        dropped.push(`${x.path} in ${x.view}: inside ${label(s.id.split('|')[0])}, whose size changes first; measured again after the rebuild`);
        escalate.splice(k, 1);
    }
}
for (const x of escalate) delete x.objs;
// a size edit is dropped when an ancestor's size is edited in the same view (its scale carries the child)
for (const p of sizePlanned) {
    const d = dumpOf(p.dump);
    if (!d) continue;
    const up = chainOf(d, p.i).slice(1);
    const anc = sizePlanned.find((q) => q.id !== p.id && q.view === p.view && q.dump === p.dump && up.includes(q.i));
    const w = wants.get(p.id);
    if (anc && w && w.views[p.view]) {
        dropped.push(`${p.id} in ${p.view}: its ancestor's size changes with ${anc.id}`);
        delete w.views[p.view];
    }
}

// ---------- bucket planning (simulates the holder's per-view resolution, config layout.resolve)
function sim(info, edits) {
    const pd = JSON.parse(JSON.stringify(info.pd || {}));
    const has = new Set(info.has || Object.keys(pd));
    for (const e of edits) {
        if (e.copyFrom && !pd[e.bucket]) pd[e.bucket] = { ...(pd[e.copyFrom] || {}) };
        pd[e.bucket] = pd[e.bucket] || {};
        pd[e.bucket][e.key] = e.to;
        has.add(e.bucket);
    }
    return { pd, has };
}
function src(st, view, key) {
    return resolveBucket(LAYOUT, view, (b) => st.has.has(b), (b) => !!st.pd[b] && st.pd[b][key] !== undefined);
}
const valueIn = (st, view, key) => {
    const s = src(st, view, key);
    return st.pd[s] ? st.pd[s][key] : undefined;
};
// the active override (layout.overrides) that gives a view its value for key: the highest priority wins, the later
// one on a tie; it reads its own buckets the way the view reads the holder's (layout.resolve)
function activeOverride(info, view, key) {
    let best = null;
    (info && info.ov ? info.ov : []).forEach((o, idx) => {
        if (!o.on) return;
        const b = resolveBucket(LAYOUT, view, (x) => !!o.v[x], (x) => !!o.v[x] && o.v[x][key] !== undefined);
        const from = o.v[b] ? o.v[b][key] : undefined;
        if (from !== undefined && (!best || o.pr >= best.pr)) best = { idx, pr: o.pr, bucket: b, from };
    });
    return best;
}
function planBuckets(info, key, want) {
    const base = sim(info, []);
    const before = Object.fromEntries(VIEWS.map((v) => [v, valueIn(base, v, key)]));
    const target = Object.fromEntries(VIEWS.filter((v) => want[v] !== undefined).map((v) => [v, rnd(before[v] + want[v])]));
    const check = (edits) => {
        const st = sim(info, edits);
        const moves = {};
        for (const v of VIEWS) {
            const now = valueIn(st, v, key);
            if (target[v] !== undefined && now !== target[v]) return null;
            if (now !== before[v]) moves[v] = now - before[v];
        }
        return moves;
    };
    // A: edit the bucket each view reads from; views sharing a bucket must want the same change
    const bySrc = {};
    for (const v of VIEWS) (bySrc[src(base, v, key)] = bySrc[src(base, v, key)] || []).push(v);
    const a = [];
    let ok = true;
    for (const [s, vs] of Object.entries(bySrc)) {
        const ws = [...new Set(vs.filter((v) => want[v] !== undefined).map((v) => want[v]))];
        if (ws.length > 1) ok = false;
        else if (ws.length === 1 && ws[0] !== 0) a.push({ bucket: s, key, from: before[vs[0]], to: rnd(before[vs[0]] + ws[0]) });
    }
    if (ok) {
        const moves = check(a);
        if (moves) return { ops: a, moves };
    }
    // B: each view that has to change gets its own bucket; then pin every other view that moved with it
    const b = [];
    let failed = false;
    const put = (v, value) => {
        const bucket = ownBucket(LAYOUT, v);
        if (!bucket) return (failed = true);
        const st = sim(info, b);
        const e = { bucket, key, from: st.pd[bucket] ? st.pd[bucket][key] : undefined, to: value };
        // a nested key (textStyle.fontSize) the bucket lacks: its whole object is copied from the bucket the view read
        if (key.includes('.') && e.from === undefined) e.propFrom = src(st, v, key);
        if (!st.has.has(bucket)) {
            e.create = true;
            // a new bucket takes over the view for every key: start it as a copy of the bucket the view read until
            // now, unless that is the fallback (still read for the keys the new bucket lacks)
            const prev = readsBefore(LAYOUT, v, (x) => st.has.has(x));
            if (prev && prev !== LAYOUT.fallback && prev !== bucket) e.copyFrom = prev;
        } else if (e.from === undefined) e.addKey = true;
        b.push(e);
    };
    // views with an own bucket of their own first (the most specific), the rest after
    const order = [...VIEWS].sort((p, q) => (LAYOUT.resolve[q] || []).length - (LAYOUT.resolve[p] || []).length).reverse();
    for (const v of order) if (want[v]) put(v, target[v]);
    if (failed) return null;
    for (let round = 0; round < 3; round++) {
        const st = sim(info, b);
        const moved = VIEWS.filter((v) => valueIn(st, v, key) !== (target[v] !== undefined ? target[v] : before[v]));
        if (!moved.length) break;
        for (const v of moved) put(v, target[v] !== undefined ? target[v] : before[v]);
    }
    const moves = check(b);
    return moves ? { ops: b, moves } : null;
}

const edits = [];
let n = 0;
for (const w of wants.values()) {
    const firstHit = w.hits[0];
    const info = dpoInfo(w.dpo, { dump: (summary.results.find((r) => r.tag === firstHit.tag) || {}).dump });
    const want = {};
    let conflict = null;
    const ovOf = (v) => activeOverride(info, v, w.key);
    for (const [v, list] of Object.entries(w.views)) {
        if (w.size) {
            // a size: the value this view reads now times the wanted ratio (fontSize whole px, scale 3 decimals)
            const rs = list.map((x) => x.ratio);
            if (Math.max(...rs) - Math.min(...rs) > 0.015) conflict = `${v}: objects want x${[...new Set(rs.map((r) => r.toFixed(3)))].join(' / x')}`;
            const now = !info ? undefined : ovOf(v) ? ovOf(v).from : valueIn(sim(info, []), v, w.key);
            if (typeof now !== 'number') continue;
            const r = median(rs);
            want[v] = rnd((w.size === 'font' ? Math.round(now * r) : Math.round(now * r * 1000) / 1000) - now);
            continue;
        }
        const ds = [...new Set(list.map((x) => x.delta))];
        if (ds.length > 1 && Math.max(...ds) - Math.min(...ds) > 1) conflict = `${v}: objects want ${ds.join(' / ')}`;
        want[v] = Math.round(median(list.map((x) => x.delta)));
    }
    if (!Object.values(want).some((d) => d !== 0)) {
        if (w.size && info && !conflict && w.hits.length) escalate.push({ dpo: w.dpo, key: w.key, because: w.hits, reason: 'the size change rounds to nothing (font sizes are whole px)' });
        continue;
    }
    const times = ledger.edits.filter((e) => e.dpo === w.dpo && e.key === w.key && e.status !== 'reverted').length;
    const base = { dpo: w.dpo, key: w.key, size: w.size, want, how: [...w.how].join(', '), because: w.hits };
    if (conflict) {
        escalate.push({ ...base, reason: `conflicting changes for one value (${conflict})` });
        continue;
    }
    if (!info) {
        escalate.push({ ...base, reason: 'the DPO is not described in the dumps' });
        continue;
    }
    if (times >= 2) {
        escalate.push({ ...base, reason: `already edited ${times} times and still off: check by eye` });
        continue;
    }
    // a view whose value comes from an active override is edited in that override: a bucket edit would change nothing
    const ovViews = Object.keys(want).filter((v) => ovOf(v));
    const ovGroups = {};
    for (const v of ovViews) {
        const o = ovOf(v);
        (ovGroups[o.idx + '|' + o.bucket] = ovGroups[o.idx + '|' + o.bucket] || { o, ds: new Set() }).ds.add(want[v]);
    }
    if (Object.values(ovGroups).some((g) => g.ds.size > 1)) {
        escalate.push({ ...base, reason: 'views that read one override value want different changes' });
        continue;
    }
    const ovOps = Object.values(ovGroups)
        .filter((g) => [...g.ds][0] !== 0)
        .map((g) => ({ bucket: g.o.bucket, key: w.key, from: g.o.from, to: rnd(g.o.from + [...g.ds][0]), override: { index: g.o.idx, priority: g.o.pr } }));
    const rest = Object.fromEntries(Object.entries(want).filter(([v]) => !ovViews.includes(v)));
    const plan = Object.values(rest).some((d) => d !== 0) ? planBuckets(info, w.key, rest) : { ops: [], moves: {} };
    if (plan) {
        plan.ops.push(...ovOps);
        for (const v of ovViews) if (want[v]) plan.moves[v] = want[v];
    }
    if (!plan) {
        escalate.push({ ...base, reason: 'no bucket edit gives every view its change' });
        continue;
    }
    const priority = info.ap !== undefined && info.priorities ? info.priorities[info.ap].feature : null;
    for (const op of plan.ops) {
        if (op.override) continue;
        // a key the active priority entry declares is written there: its value overrides the default one
        if (priority && info.apv && info.apv[op.bucket] && info.apv[op.bucket][w.key] !== undefined) op.priority = priority;
    }
    const measured = Object.keys(want);
    edits.push({
        id: `e${++n}`,
        ...base,
        chain: info.chain,
        prop: info.prop,
        ops: plan.ops,
        expect: plan.moves,
        alsoMoves: Object.keys(plan.moves).filter((v) => !measured.includes(v)),
    });
}

const out = { created: new Date().toISOString(), run: path.resolve(runDir), minScore, minPx, minSize, edits, escalate, dropped };
fs.writeFileSync(path.join(runDir, 'fixplan.json'), JSON.stringify(out, null, 1));
for (const e of edits) {
    const ops = e.ops.map((o) => `${o.priority ? '[' + o.priority + '] ' : ''}${o.override ? '[override ' + o.override.index + '] ' : ''}${o.bucket}.${o.key}: ${o.from === undefined ? '(new)' : o.from} -> ${o.to}${o.copyFrom ? ' (copy of ' + o.copyFrom + ')' : ''}${o.propFrom ? ' (' + o.key.split('.')[0] + ' copied from ' + o.propFrom + ')' : ''}`).join('; ');
    const why = [...new Set(e.because.map((b) => `${label(b.path)} ${b.axis === 'size' ? 'size x' + b.scale : b.axis + ' ' + (b.axis === 'x' ? b.dx : b.dy)} in ${b.state}/${b.view}`))].join(', ');
    console.log(`${e.id} ${e.dpo}  ${ops}`);
    console.log(`    because ${why}  (${e.how})${e.alsoMoves.length ? '  also moves ' + e.alsoMoves.join(', ') + ' (not measured)' : ''}`);
}
for (const x of escalate) console.log(`ESCALATE ${x.view || ''} ${x.path || x.dpo}: ${x.reason}${x.owner ? '  (owner view ' + x.owner + ')' : ''}`);
for (const d of dropped) console.log(`DROPPED ${d}`);
console.log(`\n${edits.length} edits, ${escalate.length} to escalate -> ${path.join(runDir, 'fixplan.json')}`);
