// Headless Chrome driver over the DevTools protocol. Opens the game, runs a list of steps, takes captures.
// Usage: node drive.js <scenario.json>
//   scenario (written by make-scenarios.js from the plan and the config):
//     { url, view, width, height, mobile, gpu, port, out, profile, readyExpr, stateExpr, afterReadyMs, keepOut,
//       page: { appExpr, loadingSelector, pauseExpr, resumeExpr, relayoutExpr, hideSelectors, uiRoots, devDomPattern,
//               inject, mobileUserAgent, readyMaxMs },
//       layout: { holder, buckets, get, priorities, ownerPattern, chainStop, anonymousClass, fallback, resolve } | null,
//       steps: [...] }
//   `out` / `profile` may be absolute or relative to the scenario file. `out` is emptied first unless keepOut.
// Steps: see SKILL.md ("Step types"). Results: <out>/console.log, NNN_<name>.png shots, cap_<name>.png + .json.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { connect } = require('./lib/ws');

const scenarioFile = process.argv[2];
if (!scenarioFile) {
    console.error('usage: node drive.js <scenario.json>');
    process.exit(1);
}
const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8').replace(/^\uFEFF/, ''));
const PAGE = scenario.page || {};
const LAYOUT = scenario.layout || null;
const baseDir = path.dirname(path.resolve(scenarioFile));
const PORT = scenario.port || 9333;
const OUT = path.resolve(baseDir, scenario.out || 'out');
const CHROME =
    process.env.CHROME_PATH ||
    [
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
    ].find((p) => fs.existsSync(p));
if (!CHROME) {
    console.error('Chrome not found: set CHROME_PATH');
    process.exit(1);
}
if (!scenario.keepOut) fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const logFile = fs.createWriteStream(path.join(OUT, scenario.logName || 'console.log'), { flags: scenario.keepOut ? 'a' : 'w' });
const stamp = () => `[${(Date.now() / 1000).toFixed(2)}]`;
const log = (...a) => logFile.write(a.join(' ') + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (url) =>
    new Promise((res, rej) =>
        http
            .get(url, (r) => {
                let d = '';
                r.on('data', (c) => (d += c));
                r.on('end', () => {
                    try {
                        res(JSON.parse(d));
                    } catch (e) {
                        rej(e);
                    }
                });
            })
            .on('error', rej),
    );

// injected before any page script: error logging, then the project's own script (page.injectScript), if any
const INJECT = `
(() => {
  try { performance.setResourceTimingBufferSize(20000); } catch (e) {}
  window.addEventListener('unhandledrejection', (e) => { const r = e.reason; console.log('[unhandled] ' + (r && (r.stack || r.message) ? (r.stack || r.message) : JSON.stringify(r))); });
  window.addEventListener('error', (e) => { console.log('[onerror] ' + (e.error && e.error.stack ? e.error.stack : e.message)); });
})();
${PAGE.inject || ''}`;

// the PIXI application (PIXI 7 or 8): its stage, canvas and logical screen
const APP_FNS = `
  const APP = () => (${PAGE.appExpr});
  const canvasOf = (app) => app.view || app.canvas || (app.renderer && ((app.renderer.view && app.renderer.view.canvas) || app.renderer.view || app.renderer.canvas));
  const screenOf = (app) => app.screen || (app.renderer && app.renderer.screen);`;

// ---------- page-side helpers (window.__fa), installed after every load
function helpers() {
    const L = LAYOUT;
    const layoutFns = L
        ? `
  const isHolder = (${L.holder});
  const bucketsOf = (${L.buckets || '(v) => v'});
  const getVal = (${L.get || '(v, k) => v[k]'});
  const prioritiesOf = ${L.priorities || 'null'};
  const overridesOf = ${L.overrides || 'null'};
  const OWNER_RE = ${L.ownerPattern ? `new RegExp(${JSON.stringify(L.ownerPattern)})` : 'null'};
  const CHAIN_STOP = new RegExp(${JSON.stringify(L.chainStop || '^Object$')});
  const ANON = new RegExp(${JSON.stringify(L.anonymousClass || '^$')});
  const BUCKETS = ${JSON.stringify(L.bucketNames || [L.fallback || 'defaults'])};
  const FALLBACK = ${JSON.stringify(L.fallback || 'defaults')};
  const RESOLVE = ${JSON.stringify((L.resolve && L.resolve[scenario.view]) || [])};`
        : `
  const isHolder = () => false; const bucketsOf = () => ({}); const getVal = () => undefined; const prioritiesOf = null; const overridesOf = null;
  const OWNER_RE = null; const CHAIN_STOP = /^Object$/; const ANON = /^$/; const BUCKETS = []; const FALLBACK = 'defaults'; const RESOLVE = [];`;
    return `
(() => {
  if (window.__fa) return 'ok';
  ${APP_FNS}
  ${layoutFns}
  const VIEW = ${JSON.stringify(scenario.view || null)};
  const SKIP_KEYS = /^(_|children$|parent$|transform$|scope$|mask$|filters$|hitArea$|cursor$|pluginName$|position$|scale$|pivot$|skew$|anchor$|texture$|style$|canvas$|context$)/;
  const clsName = (o) => String((o && o.constructor && o.constructor.name) || '').replace(/^_+/, '').replace(/\\d+$/, '') || 'Object';
  const isDisplay = (v) => !!v && typeof v === 'object' && (!!v.transform || !!v.children) && typeof v.getBounds === 'function';
  const chainOf = (cfg) => { const c = []; let p = Object.getPrototypeOf(cfg); while (p && p !== Object.prototype) { const n = p.constructor && p.constructor.name; if (!n || CHAIN_STOP.test(n)) break; c.push(n); p = Object.getPrototypeOf(p); } return c; };
  // a configuration's holders (layout values): [{ id: 'Owner.prop', prop, dpo, chain }], Owner = the most derived class
  // that is not anonymous (a class a factory function returns)
  const cfgList = new Map();
  const dposOf = (cfg) => {
    if (cfgList.has(cfg)) return cfgList.get(cfg);
    const chain = chainOf(cfg);
    const owner = chain.find((n) => !ANON.test(n)) || chain[0] || clsName(cfg);
    const list = []; const seen = new Set(); let t = cfg; let depth = 0;
    while (t && t !== Object.prototype && depth++ < 8) {
      let names = []; try { names = Object.getOwnPropertyNames(t); } catch (e) {}
      if (names.length > 400) break;
      for (const k of names) {
        if (seen.has(k) || k === 'constructor') continue; seen.add(k);
        const desc = Object.getOwnPropertyDescriptor(t, k);
        let ok = false; try { ok = !!desc && 'value' in desc && isHolder(desc.value); } catch (e) {}
        if (!ok) continue;
        list.push({ id: owner + '.' + k, prop: k, dpo: desc.value, chain });
      }
      t = Object.getPrototypeOf(t);
    }
    cfgList.set(cfg, list);
    return list;
  };
  // objects that hold layout values: by class name (ownerPattern), else any plain object that holds at least one
  const isCfg = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v) || isDisplay(v)) return false;
    if (OWNER_RE) { let p = Object.getPrototypeOf(v); for (let i = 0; p && i < 8; i++) { const n = p.constructor && p.constructor.name; if (n && OWNER_RE.test(n)) return true; p = Object.getPrototypeOf(p); } return false; }
    return dposOf(v).length > 0;
  };
  // the configuration objects an object holds (constructor-injected fields included)
  const configsOf = (obj) => {
    const out = [];
    let keys = []; try { keys = Object.keys(obj); } catch (e) {}
    for (const k of keys) {
      if (SKIP_KEYS.test(k)) continue;
      let v; try { v = obj[k]; } catch (e) { continue; }
      if (isCfg(v)) out.push(v);
    }
    return out;
  };
  // a bucket's numbers; a text style's font size as 'key.fontSize'
  const numeric = (b) => { if (!b || typeof b !== 'object') return undefined; const o = {}; let n = 0; for (const k of Object.keys(b)) { const v = b[k]; if (typeof v === 'number' && isFinite(v)) { o[k] = v; n++; } else if (v && typeof v === 'object' && typeof v.fontSize === 'number') { o[k + '.fontSize'] = v.fontSize; n++; } } return n ? o : undefined; };
  // the size keys a holder resolves now: scale / scaleX / scaleY / fontSize numbers, and objects with a fontSize (text styles)
  const sizeKeyCache = new Map();
  const sizeValuesOf = (d) => {
    if (sizeKeyCache.has(d)) return sizeKeyCache.get(d);
    const keys = new Set(); const bk = bucketsOf(d) || {}; for (const b of BUCKETS) if (bk[b]) Object.keys(bk[b]).forEach((k) => keys.add(k));
    const out = [];
    for (const k of keys) {
      let v; try { v = getVal(d, k); } catch (e) { continue; }
      if (/^(scale|scaleX|scaleY|fontSize)$/.test(k) && typeof v === 'number') out.push({ k, v });
      else if (v && typeof v === 'object' && typeof v.fontSize === 'number') out.push({ k: k + '.fontSize', v: v.fontSize, obj: v });
    }
    sizeKeyCache.set(d, out);
    return out;
  };
  const describe = (table, link) => {
    if (table[link.id]) return;
    const d = link.dpo; const bk = bucketsOf(d) || {}; const pd = {};
    for (const b of BUCKETS) { const v = numeric(bk[b]); if (v) pd[b] = v; }
    const e = { chain: link.chain, prop: link.prop, pd, has: BUCKETS.filter((b) => !!bk[b]) };
    const pr = prioritiesOf ? prioritiesOf(d) : null;
    if (pr && pr.list && pr.list.length) {
      e.priorities = pr.list.map((c) => ({ feature: c.feature == null ? null : String(c.feature), priority: c.priority }));
      if (pr.active >= 0 && pr.list[pr.active]) {
        e.ap = pr.active;
        const v = pr.list[pr.active].value || {}; const apv = {};
        for (const b of BUCKETS) { const x = numeric(v[b]); if (x) apv[b] = x; }
        e.apv = apv;
      }
    }
    // conditional overrides (a value that replaces the buckets while a condition holds): per entry active or not,
    // its priority and its numbers per bucket
    let ov = null; try { ov = overridesOf ? overridesOf(d) : null; } catch (err) {}
    if (ov && ov.length) e.ov = ov.map((o) => { const v = {}; for (const b of BUCKETS) { const x = numeric(o.value && o.value[b]); if (x) v[b] = x; } return { on: !!o.active, pr: o.priority || 0, v }; });
    table[link.id] = e;
  };
  // the property name under which an ancestor holds this object
  const keyIn = (holder, o) => {
    let keys = []; try { keys = Object.keys(holder); } catch (e) { return null; }
    for (const k of keys) {
      if (SKIP_KEYS.test(k)) continue;
      let v; try { v = holder[k]; } catch (e) { continue; }
      if (v === o) return k;
      if (Array.isArray(v) && v.length < 200) { const i = v.indexOf(o); if (i >= 0) return k + '[' + i + ']'; }
    }
    return null;
  };
  let baseCache = new WeakMap(); // per walk: labels can change between captures
  const baseLabel = (o) => {
    if (baseCache.has(o)) return baseCache.get(o);
    let l = null;
    if (o.label && typeof o.label === 'string') l = o.label;
    else if (o.name) l = o.name;
    else { let a = o.parent; for (let i = 0; a && i < 4 && !l; i++, a = a.parent) l = keyIn(a, o); }
    l = l || clsName(o);
    baseCache.set(o, l);
    return l;
  };
  // siblings sharing a label get their index among them (Sprite#3): one path per object, so the planner never groups
  // different objects under one path
  const labelOf = (o) => {
    const l = baseLabel(o);
    const sib = o.parent && o.parent.children ? o.parent.children.filter((s) => baseLabel(s) === l) : [];
    return sib.length > 1 ? l + '#' + sib.indexOf(o) : l;
  };
  const canvasRect = () => { const app = APP(); const r = canvasOf(app).getBoundingClientRect(); const s = screenOf(app); return { r, sx: r.width / s.width, sy: r.height / s.height }; };
  // every visible display object in render order: cb(o, labels, depth, parentIndex) returns the index for its children
  const walk = (cb) => {
    baseCache = new WeakMap();
    const app = APP();
    let n = 0;
    const rec = (o, labels, depth, pi) => {
      if (!o || !o.visible || o.worldAlpha <= 0.01 || o.isMask || o.renderable === false || n > 6000) return;
      const ls = labels.concat(labelOf(o));
      const me = cb(o, ls, depth, pi);
      n++;
      if (o.children && !(o.spineData || o.skeleton)) for (const c of o.children) rec(c, ls, depth + 1, me);
    };
    rec(app.stage, [], 0, -1);
  };
  const pathOf = (ls) => ls.slice(-8).join('/');
  // the point at fractions 'at' ([fx, fy], default the centre) of the nth visible object whose label path matches
  const find = (re, nth, at) => {
    const { r, sx, sy } = canvasRect(); const hits = [];
    const fx = at ? at[0] : 0.5, fy = at ? at[1] : 0.5;
    walk((o, ls) => { const p = ls.join('/'); if (re.test(p)) { let b = null; try { b = o.getBounds(); } catch (e) {} if (b && b.width > 0 && b.height > 0) hits.push({ x: r.left + (b.x + b.width * fx) * sx, y: r.top + (b.y + b.height * fy) * sy, path: p }); } return -1; });
    return hits[nth || 0] || null;
  };
  // the bucket the current view reads a key from (layout.resolve)
  const bucketOf = (d, key) => {
    const pd = bucketsOf(d) || {};
    for (const r of RESOLVE) {
      if (!pd[r.if]) continue;
      for (const b of (r.read || [r.if, FALLBACK])) if (b === FALLBACK || (pd[b] && pd[b][key] !== undefined)) return b;
      return FALLBACK;
    }
    return FALLBACK;
  };
  // every holder the views hold, by id
  const allDpos = () => { const m = new Map(); walk((o) => { for (const cfg of configsOf(o)) for (const l of dposOf(cfg)) if (!m.has(l.id)) m.set(l.id, l); return -1; }); return m; };
  const relayout = () => { ${PAGE.relayoutExpr || "window.dispatchEvent(new Event('resize'))"}; };

  // Which holder really positions an object: each candidate is nudged by +step on x and on y, the views lay
  // themselves out again (relayoutExpr), the targets are measured, and the value is restored.
  // Effect per unit: [local x, local y, screen x, screen y].
  const probe = (targets, step, table) => {
    step = step || 8;
    const t0 = performance.now();
    const want = new Set(targets.map((t) => t.path));
    const objs = new Map();
    walk((o, ls) => { const p = pathOf(ls); if (want.has(p) && !objs.has(p)) objs.set(p, o); return -1; });
    const links = allDpos();
    const ids = new Set(); targets.forEach((t) => t.cands.forEach((c) => { if (links.has(c)) ids.add(c); }));
    const { sx, sy } = canvasRect();
    const read = () => { const m = new Map(); for (const [p, o] of objs) { let b = null; try { b = o.getBounds(); } catch (e) {} m.set(p, [o.x, o.y, b ? b.x * sx : NaN, b ? b.y * sy : NaN]); } return m; };
    const base = read();
    const effects = {};
    for (const id of ids) {
      const l = links.get(id); const d = l.dpo;
      for (const key of ['x', 'y']) {
        let old; try { old = getVal(d, key); } catch (e) { continue; }
        if (typeof old !== 'number') continue;
        const bucket = (bucketsOf(d) || {})[bucketOf(d, key)];
        if (!bucket) continue;
        const had = Object.prototype.hasOwnProperty.call(bucket, key);
        const prev = bucket[key];
        bucket[key] = old + step;
        relayout();
        const after = read();
        if (had) bucket[key] = prev; else delete bucket[key];
        relayout();
        for (const [p, z] of base) {
          const eff = after.get(p).map((v, i) => Math.round(((v - z[i]) / step) * 100) / 100);
          if (eff.some((v) => Math.abs(v) >= 0.05)) { ((effects[p] = effects[p] || {})[id] = effects[p][id] || {})[key] = eff; if (table) describe(table, l); }
        }
      }
    }
    const back = read();
    const drift = [...base.keys()].filter((p) => base.get(p).some((v, i) => Math.abs(v - back.get(p)[i]) > 0.05));
    return { effects, drift, ms: Math.round(performance.now() - t0), probed: ids.size };
  };

  const UI_ROOTS = ${JSON.stringify(PAGE.uiRoots || [])};
  const DEV_RE = ${PAGE.devDomPattern ? `new RegExp(${JSON.stringify(PAGE.devDomPattern)}, 'i')` : 'null'};
  // what is on screen: every visible PIXI object with its label path, box (CSS px), local position, parent scale,
  // and the layout values it is positioned / sized from; the visible DOM boxes (UI that is not PIXI)
  const dump = (opts) => {
    opts = opts || {};
    const { r: rect, sx, sy } = canvasRect();
    const W = window.innerWidth, H = window.innerHeight;
    const out = []; const table = {};
    const cfgCache = new Map(); const valCache = new Map();
    const configsOfCached = (a) => { if (!cfgCache.has(a)) cfgCache.set(a, configsOf(a)); return cfgCache.get(a); };
    const valuesOf = (d) => { if (!valCache.has(d)) { let v = [undefined, undefined]; try { v = [getVal(d, 'x'), getVal(d, 'y')]; } catch (err) {} valCache.set(d, v); } return valCache.get(d); };
    walk((o, ls, depth, pi) => {
      let b = null; try { b = o.getBounds(); } catch (e) {}
      if (!b || !(b.width > 0) || !(b.height > 0)) return pi;
      const r = { x: rect.left + b.x * sx, y: rect.top + b.y * sy, w: b.width * sx, h: b.height * sy };
      if (r.w < 4 || r.h < 4 || r.x >= W || r.y >= H || r.x + r.w <= 0 || r.y + r.h <= 0) return pi;
      const wt = o.parent ? o.parent.worldTransform : null;
      const e = { i: out.length, p: pi, d: depth, cls: clsName(o), name: o.name || o.label || '', path: pathOf(ls),
        x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.w.toFixed(1), h: +r.h.toFixed(1), a: +o.worldAlpha.toFixed(2),
        kids: o.children ? o.children.length : 0, lx: +(+o.x).toFixed(2), ly: +(+o.y).toFixed(2) };
      if (wt) { e.ps = [+(Math.hypot(wt.a, wt.b) * sx).toFixed(4), +(Math.hypot(wt.c, wt.d) * sy).toFixed(4)]; if (Math.abs(wt.b) > 1e-6 || Math.abs(wt.c) > 1e-6) e.rot = true; }
      if (o.anchor && typeof o.anchor.x === 'number') e.anc = [o.anchor.x, o.anchor.y];
      const tex = o.texture && ((o.texture.textureCacheIds && o.texture.textureCacheIds[0]) || o.texture.label);
      if (tex) e.tex = String(tex).slice(-80);
      if (typeof o.text === 'string') e.text = o.text.slice(0, 60);
      if (o.__faFixed) e.fixed = true;
      if (o.spineData || o.skeleton) e.spine = (o.state && o.state.tracks && o.state.tracks[0] && o.state.tracks[0].animation && o.state.tracks[0].animation.name) || 'spine';
      if (o.scale && (Math.abs(o.scale.x - 1) > 1e-4 || Math.abs(o.scale.y - 1) > 1e-4)) e.sc = [+o.scale.x.toFixed(4), +o.scale.y.toFixed(4)];
      // the world origin (CSS px): the point a scale of this object grows from
      if (o.worldTransform) e.wo = [+(rect.left + o.worldTransform.tx * sx).toFixed(1), +(rect.top + o.worldTransform.ty * sy).toFixed(1)];
      const fsz = o.style && typeof o.style.fontSize === 'number' ? o.style.fontSize : undefined;
      if (fsz !== undefined && typeof o.text === 'string') e.fs = fsz;
      // static links (cfg): a configuration held by this object or an ancestor has a holder resolving to exactly
      // o.x / o.y; size links (sz): a holder resolving to exactly o.scale (scale / scaleX / scaleY), or to o's text
      // style (the same object, else an equal fontSize and fontFamily: same = false)
      const links = []; const sizes = []; const seenCfg = new Set(); let a = o;
      for (let lvl = 0; a && lvl < 7 && links.length < 8; a = a.parent, lvl++) {
        for (const cfg of configsOfCached(a)) {
          if (seenCfg.has(cfg)) continue; seenCfg.add(cfg);
          if (!e.owner) e.owner = clsName(a);
          for (const l of dposOf(cfg)) {
            if (sizes.length < 8) {
              // pos: the same holder also positions o (x and y), which ties a scale of 1 to this object
              const [px, py] = valuesOf(l.dpo);
              const pos = typeof px === 'number' && typeof py === 'number' && Math.abs(o.x - px) < 0.01 && Math.abs(o.y - py) < 0.01;
              for (const sv of sizeValuesOf(l.dpo)) {
                let ok = null;
                if (sv.k === 'scale' || sv.k === 'scaleX') ok = o.scale && Math.abs(o.scale.x - sv.v) < 1e-4 && (sv.v !== 1 || pos) ? 'scale' : null;
                else if (sv.k === 'scaleY') ok = o.scale && Math.abs(o.scale.y - sv.v) < 1e-4 && (sv.v !== 1 || pos) ? 'scale' : null;
                else if (fsz !== undefined && sv.v === fsz && (sv.obj === o.style || (sv.k === 'fontSize' && pos) || (sv.obj && sv.obj.fontFamily === o.style.fontFamily))) ok = 'font';
                if (!ok) continue;
                sizes.push({ dpo: l.id, key: sv.k, kind: ok, lvl, pos, same: sv.obj === o.style || (ok === 'scale' && pos) });
                describe(table, l);
              }
            }
            const [vx, vy] = valuesOf(l.dpo);
            const mx = typeof vx === 'number' && Math.abs(o.x - vx) < 0.01;
            const my = typeof vy === 'number' && Math.abs(o.y - vy) < 0.01;
            let ax = null;
            if (mx && my && !(vx === 0 && vy === 0)) ax = 'xy';
            else if (mx && vx !== 0 && !my) ax = 'x';
            else if (my && vy !== 0 && !mx) ax = 'y';
            if (!ax) continue;
            links.push({ dpo: l.id, ax, lvl });
            describe(table, l);
            if (links.length >= 8) break;
          }
        }
      }
      if (links.length) e.cfg = links.sort((p, q) => q.ax.length - p.ax.length || p.lvl - q.lvl);
      if (sizes.length) e.sz = sizes.sort((p, q) => q.same - p.same || q.pos - p.pos || p.lvl - q.lvl);
      out.push(e);
      return e.i;
    });
    // probe the objects whose link is not a single xy match (several equal candidates, or one axis only)
    let probeInfo = null;
    if (opts.probe !== false) {
      const count = new Map(); out.forEach((e) => count.set(e.path, (count.get(e.path) || 0) + 1));
      // siblings' links too: a computed layout (value.x = label.x + label.width + gap) is driven by a sibling's holder
      const byParent = new Map();
      for (const e of out) if (e.cfg) byParent.set(e.p, (byParent.get(e.p) || []).concat(e.cfg.map((c) => c.dpo)));
      const targets = [];
      for (const e of out) {
        if (count.get(e.path) > 1 || e.a < 0.3 || e.w < 12 || e.h < 12 || e.w * e.h > 0.45 * W * H || !e.cfg) continue;
        const xy = e.cfg.filter((c) => c.ax === 'xy');
        if (xy.length === 1) continue;
        targets.push({ path: e.path, cands: [...new Set(e.cfg.map((c) => c.dpo).concat(byParent.get(e.p) || []))].slice(0, 12) });
      }
      if (targets.length) {
        probeInfo = probe(targets.slice(0, opts.maxTargets || 60), opts.step || 8, table);
        for (const e of out) if (probeInfo.effects[e.path]) e.pr = probeInfo.effects[e.path];
        probeInfo = { targets: targets.length, probed: probeInfo.probed, ms: probeInfo.ms, drift: probeInfo.drift };
      }
    }
    // DOM: UI that is not PIXI (inside uiRoots, or any painted element when no roots are given) is not compared
    const dom = [];
    const roots = UI_ROOTS.map((s) => { try { return document.querySelector(s); } catch (e) { return null; } }).filter(Boolean);
    const canvas = canvasOf(APP());
    const isDev = (el) => { if (!DEV_RE) return false; for (let x = el; x && x !== document.body; x = x.parentElement) if (DEV_RE.test((x.id || '') + ' ' + (typeof x.className === 'string' ? x.className : ''))) return true; return false; };
    for (const el of document.querySelectorAll('body *')) {
      if (el === canvas || el.tagName === 'CANVAS' || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
      const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
      const r = el.getBoundingClientRect(); if (r.width < 6 || r.height < 6 || r.right <= 0 || r.bottom <= 0 || r.left >= W || r.top >= H) continue;
      // only boxes that paint something can hide the canvas
      const paints = (cs.backgroundColor && !/rgba\\(0, 0, 0, 0\\)|transparent/.test(cs.backgroundColor)) || cs.backgroundImage !== 'none' || el.tagName === 'IMG' || el.tagName.toLowerCase() === 'svg' || (el.childElementCount === 0 && (el.textContent || '').trim());
      if (!paints) continue;
      dom.push({ tag: el.tagName.toLowerCase(), id: el.id || '', cls: (typeof el.className === 'string' ? el.className : '').slice(0, 80),
        x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1),
        text: el.childElementCount === 0 ? (el.textContent || '').trim().slice(0, 60) : '', ui: roots.length ? roots.some((root) => root.contains(el)) : true, dev: isDev(el) });
      if (dom.length > 1500) break;
    }
    let state = null; try { state = window.__faState ? window.__faState() : null; } catch (e) {}
    return { viewport: { w: W, h: H }, canvas: { x: rect.left, y: rect.top, w: rect.width, h: rect.height }, view: VIEW,
      state, probe: probeInfo, pixi: out, dpos: table, dom };
  };

  // runtime layout change (self-test, live preview): [{ dpo: id, key, value | add | mul, bucket? }]
  const setDpo = (edits) => {
    const links = allDpos(); const res = [];
    for (const e of edits) {
      const l = links.get(e.dpo);
      if (!l) { res.push(e.dpo + ': not found'); continue; }
      const d = l.dpo;
      const dot = e.key.indexOf('.');
      if (dot > 0) {
        // a nested value (textStyle.fontSize): changed on the object the holder resolves now
        const obj = getVal(d, e.key.slice(0, dot)); const k = e.key.slice(dot + 1);
        if (!obj || typeof obj !== 'object') { res.push(e.dpo + ': no ' + e.key.slice(0, dot)); continue; }
        const old = obj[k];
        obj[k] = e.value !== undefined ? e.value : e.mul !== undefined ? old * e.mul : old + (e.add || 0);
        res.push(e.dpo + ' ' + e.key + ': ' + old + ' -> ' + obj[k]);
        continue;
      }
      const bk = bucketsOf(d); const b = e.bucket || bucketOf(d, e.key);
      if (!bk[b]) bk[b] = {};
      const old = getVal(d, e.key);
      bk[b][e.key] = e.value !== undefined ? e.value : e.mul !== undefined ? old * e.mul : old + (e.add || 0);
      res.push(e.dpo + ' ' + b + '.' + e.key + ': ' + old + ' -> ' + getVal(d, e.key));
    }
    relayout();
    return res;
  };
  // for doctor.js: what the layout model finds on screen
  const census = () => {
    const holders = allDpos(); let linked = 0, sized = 0, objects = 0;
    const d = dump({ probe: false });
    for (const e of d.pixi) { objects++; if (e.cfg) linked++; if (e.sz) sized++; }
    return { objects, holders: holders.size, linked, sized, sampleHolders: [...holders.keys()].slice(0, 12), table: Object.keys(d.dpos).length };
  };
  window.__fa = { walk, find, dump, probe, setDpo, labelOf, census, allDpos, bucketOf };
  return 'installed';
})()`;
}
const HELPERS = helpers();

// freezing for a capture: the project's own pause (page.pauseExpr), else stop the app's tickers and gsap
const FREEZE =
    PAGE.pauseExpr ||
    `(() => { const app = (${PAGE.appExpr}); const P = window.PIXI; window.__faTickers = [];
      for (const t of [app && app.ticker, P && P.Ticker && P.Ticker.shared, P && P.Ticker && P.Ticker.system]) if (t && t.started) { t.stop(); window.__faTickers.push(t); }
      if (window.gsap && window.gsap.globalTimeline) { window.gsap.globalTimeline.pause(); window.__faGsap = true; }
      return 'frozen ' + window.__faTickers.length; })()`;
const UNFREEZE =
    PAGE.resumeExpr ||
    `(() => { (window.__faTickers || []).forEach((t) => t.start()); window.__faTickers = [];
      if (window.__faGsap) { window.gsap.globalTimeline.resume(); window.__faGsap = false; } return 'resumed'; })()`;

(async () => {
    const userDir = path.resolve(baseDir, scenario.profile || 'profile');
    const gpuFlags =
        scenario.gpu !== false
            ? [...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []), '--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--disable-frame-rate-limit']
            : ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'];
    const chrome = spawn(
        CHROME,
        [
            '--headless=new',
            `--remote-debugging-port=${PORT}`,
            `--user-data-dir=${userDir}`,
            `--window-size=${scenario.width},${scenario.height}`,
            '--mute-audio',
            '--autoplay-policy=no-user-gesture-required',
            '--hide-scrollbars',
            ...gpuFlags,
            '--no-first-run',
            '--no-default-browser-check',
            'about:blank',
        ],
        { stdio: 'ignore' },
    );
    let targets;
    for (let i = 0; i < 300 && !targets; i++) {
        try {
            targets = await getJson(`http://127.0.0.1:${PORT}/json`);
        } catch {
            await sleep(200);
        }
    }
    if (!targets) throw new Error(`Chrome did not open its DevTools port ${PORT} (is another run using it?)`);
    const page = targets.find((t) => t.type === 'page');
    const ws = connect(page.webSocketDebuggerUrl, { maxPayload: 512 * 1024 * 1024 });
    await new Promise((r) => ws.on('open', r));
    let id = 0;
    const pending = new Map();
    const send = (method, params = {}) =>
        new Promise((res, rej) => {
            const i = ++id;
            pending.set(i, { res, rej });
            ws.send(JSON.stringify({ id: i, method, params }));
        });
    let cast = null;
    ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        if (m.id && pending.has(m.id)) {
            const p = pending.get(m.id);
            pending.delete(m.id);
            m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
            return;
        }
        if (m.method === 'Page.screencastFrame') {
            if (cast) fs.writeFileSync(path.join(OUT, `${cast.prefix}_${String(++cast.n).padStart(4, '0')}.jpg`), Buffer.from(m.params.data, 'base64'));
            ws.send(JSON.stringify({ id: ++id, method: 'Page.screencastFrameAck', params: { sessionId: m.params.sessionId } }));
        } else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
            log(stamp(), 'HTTP', m.params.response.status, m.params.response.url);
        } else if (m.method === 'Runtime.consoleAPICalled') {
            const args = m.params.args.map((a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description || a.type)).join(' ');
            log(stamp(), `console.${m.params.type}:`, args.slice(0, 4000));
        } else if (m.method === 'Runtime.exceptionThrown') {
            const d = m.params.exceptionDetails;
            log(stamp(), 'EXCEPTION:', d.exception?.description || d.text);
        }
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    const mobile = !!scenario.mobile;
    const portrait = scenario.height > scenario.width;
    await send('Emulation.setDeviceMetricsOverride', {
        width: scenario.width,
        height: scenario.height,
        deviceScaleFactor: 1,
        mobile,
        screenWidth: scenario.width,
        screenHeight: scenario.height,
        screenOrientation: mobile ? { type: portrait ? 'portraitPrimary' : 'landscapePrimary', angle: portrait ? 0 : 90 } : undefined,
    });
    if (mobile) {
        await send('Emulation.setUserAgentOverride', { userAgent: PAGE.mobileUserAgent });
        await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    }
    await send('Page.addScriptToEvaluateOnNewDocument', { source: INJECT });
    const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }).catch((e) => ({ error: e.message }));
        if (r.error) return { error: r.error };
        if (r.exceptionDetails) return { error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
        return { value: r.result?.value };
    };
    const install = async () => {
        const r = await evaluate(HELPERS);
        if (r.error) log(stamp(), 'HELPERS ERROR', r.error);
        if (scenario.stateExpr) await evaluate(`window.__faState = () => (${scenario.stateExpr}); 'ok'`);
        // dev-only DOM (dev menus, overlays) is not in the design: hidden for the captures
        const hide = PAGE.hideSelectors;
        if (hide) await evaluate(`(() => { const s = document.getElementById('__fa_hide') || document.head.appendChild(Object.assign(document.createElement('style'), { id: '__fa_hide' })); s.textContent = ${JSON.stringify(hide)} + ' { visibility: hidden !important; }'; return 'ok'; })()`);
    };
    const READY = `(() => { try { ${APP_FNS} const app = APP(); if (!app || !app.stage || !canvasOf(app)) return false;
        const sel = ${JSON.stringify(PAGE.loadingSelector || '')};
        if (sel && Array.from(document.querySelectorAll(sel)).some((e) => e.offsetParent !== null && getComputedStyle(e).visibility !== 'hidden' && +getComputedStyle(e).opacity > 0)) return false;
        return !!(${scenario.readyExpr || 'true'}); } catch (e) { return false; } })()`;
    const readyMax = PAGE.readyMaxMs || 180000;
    const waitReady = async (maxMs) => {
        const t0 = Date.now();
        while (Date.now() - t0 < maxMs) {
            const r = await evaluate(READY);
            if (r.value === true) {
                await install();
                return Date.now() - t0;
            }
            await sleep(500);
        }
        return -1;
    };

    await send('Page.navigate', { url: scenario.url });
    log(stamp(), 'navigated', scenario.url);
    const readyIn = await waitReady(readyMax);
    log(stamp(), readyIn < 0 ? `NOT READY after ${Math.round(readyMax / 1000)} s` : `ready after ${readyIn} ms`);
    await sleep(scenario.afterReadyMs || 3000);

    let shot = 0;
    const screenshot = async (name) => {
        const r = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(OUT, `${String(++shot).padStart(3, '0')}_${name}.png`), Buffer.from(r.data, 'base64'));
    };
    await screenshot('loaded');

    const point = async (pt, step) => {
        if (step.tap || (scenario.mobile && step.tap !== false)) {
            await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y }] });
            await sleep(step.hold || 80);
            await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        } else {
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
            await sleep(step.hold || 80);
            await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        }
    };

    const runStep = async (step) => {
        log(stamp(), 'step', JSON.stringify(step).slice(0, 300));
        const t = step.type;
        if (t === 'loopUntil') {
            for (let i = 0; i < (step.max || 10); i++) {
                const r = await evaluate(step.expression);
                if (r.value === true) {
                    log(stamp(), 'loopUntil ok after', i);
                    return;
                }
                for (const s of step.steps || []) await runStep(s);
            }
            log(stamp(), 'loopUntil gave up:', step.expression.slice(0, 160));
        } else if (t === 'wait') await sleep(step.ms);
        else if (t === 'shot') await screenshot(step.name || 'shot');
        else if (t === 'clickObj' || t === 'waitObj') {
            // clickObj: click / tap the centre of the first visible display object whose label path matches `match`
            // waitObj: wait (up to `max` ms, default 20000) until such an object is visible (or gone with `gone`)
            const finder = `window.__fa.find(new RegExp(${JSON.stringify(step.match)}), ${step.nth || 0}, ${JSON.stringify(step.at || null)})`;
            if (t === 'waitObj') {
                const t0 = Date.now();
                let ok = false;
                while (Date.now() - t0 < (step.max || 20000)) {
                    const hit = (await evaluate(finder)).value;
                    if (step.gone ? !hit : !!hit) {
                        ok = true;
                        break;
                    }
                    await sleep(150);
                }
                log(stamp(), 'waitObj', step.match, step.gone ? 'gone' : 'visible', ok ? 'ok' : 'TIMEOUT', Date.now() - t0, 'ms');
            } else {
                const pt = (await evaluate(finder)).value;
                log(stamp(), 'clickObj', step.match, '->', JSON.stringify(pt));
                if (pt) await point(pt, step);
                else log(stamp(), 'clickObj NOT FOUND', step.match);
            }
            if (step.after) await sleep(step.after);
        } else if (t === 'clickEval') {
            const pt = (await evaluate(step.expression)).value;
            if (pt && typeof pt.x === 'number') {
                log(stamp(), 'clickEval ->', JSON.stringify(pt));
                await point(pt, step);
                if (step.after) await sleep(step.after);
            }
        } else if (t === 'click' || t === 'tap') {
            await point({ x: step.x, y: step.y }, { ...step, tap: t === 'tap' || step.tap });
        } else if (t === 'key') {
            const code = step.code || 'Space', key = step.key || ' ';
            await send('Input.dispatchKeyEvent', { type: 'keyDown', code, key, windowsVirtualKeyCode: step.vk || 32 });
            if (step.hold) await sleep(step.hold);
            await send('Input.dispatchKeyEvent', { type: 'keyUp', code, key, windowsVirtualKeyCode: step.vk || 32 });
        } else if (t === 'eval') {
            const r = await evaluate(step.expression);
            log(stamp(), 'eval ->', JSON.stringify(r.error ? { error: r.error } : r.value).slice(0, 2000));
            if (step.after) await sleep(step.after);
        } else if (t === 'setTexts') {
            // the design's sample values: [{ match: '<regex on the label path>', text }]
            const expr = `(() => { const rules = ${JSON.stringify(step.texts || [])}.map((r) => ({ re: new RegExp(r.match), text: r.text, n: 0 }));
              window.__fa.walk((o, ls) => { if (typeof o.text !== 'string') return -1; const p = ls.join('/');
                for (const r of rules) if (r.re.test(p)) { o.text = r.text; o.__faFixed = true; r.n++; if (o.updateText) try { o.updateText(true); } catch (e) {} }
                return -1; });
              return JSON.stringify(rules.map((r) => r.re.source + ' x' + r.n)); })()`;
            log(stamp(), 'setTexts ->', JSON.stringify((await evaluate(expr)).value));
            await sleep(step.ms || 300);
        } else if (t === 'setDpo') {
            // runtime layout change (self-test, live preview): [{ dpo: 'Owner.prop', key: 'y', value | add | mul }]
            const r = await evaluate(`JSON.stringify(window.__fa.setDpo(${JSON.stringify(step.edits || [])}))`);
            log(stamp(), 'setDpo ->', r.error || r.value);
            await sleep(step.ms || 300);
        } else if (t === 'capture') {
            // freeze the game, lossless png, dump (+ probe), resume
            const name = step.name || 'capture';
            if (step.settle) await sleep(step.settle);
            const freeze = step.freeze !== false;
            await install();
            if (freeze) {
                const f = await evaluate(FREEZE);
                if (f.error) log(stamp(), 'FREEZE ERROR', f.error);
                await sleep(250);
            }
            const r = await send('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(path.join(OUT, `cap_${name}.png`), Buffer.from(r.data, 'base64'));
            if (step.dump !== false) {
                const opts = { probe: step.probe !== false && scenario.probe !== false, maxTargets: step.maxProbe || 60 };
                const d = await evaluate(`JSON.stringify(window.__fa.dump(${JSON.stringify(opts)}))`);
                fs.writeFileSync(path.join(OUT, `cap_${name}.json`), d.value || JSON.stringify({ error: d.error || 'no dump' }));
                if (d.error) log(stamp(), 'DUMP ERROR', d.error);
                else {
                    const p = JSON.parse(d.value).probe;
                    if (p) log(stamp(), `probe: ${p.targets} objects, ${p.probed} holders, ${p.ms} ms` + (p.drift.length ? `, DRIFT (did not come back): ${p.drift.join(', ')}` : ''));
                }
            }
            if (freeze) await evaluate(UNFREEZE);
            log(stamp(), 'capture', name);
        } else if (t === 'reload' || t === 'navigate') {
            // navigate: a new game at step.url (a new session); reload: the same page again
            if (t === 'navigate') await send('Page.navigate', { url: step.url });
            else await send('Page.reload', {});
            await sleep(1500);
            const readyAfter = await waitReady(Math.min(readyMax, 120000));
            log(stamp(), readyAfter < 0 ? `${t}: NOT READY after ${Math.round(Math.min(readyMax, 120000) / 1000)} s` : `${t}: ready after ${readyAfter} ms`);
            await sleep(step.ms || scenario.afterReadyMs || 3000);
        } else if (t === 'rotate') {
            const p = step.height > step.width;
            await send('Emulation.setDeviceMetricsOverride', {
                width: step.width,
                height: step.height,
                deviceScaleFactor: 1,
                mobile: true,
                screenWidth: step.width,
                screenHeight: step.height,
                screenOrientation: { type: p ? 'portraitPrimary' : 'landscapePrimary', angle: p ? 0 : 90 },
            });
        } else if (t === 'wheel') {
            await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: step.x, y: step.y, deltaX: 0, deltaY: step.deltaY || 400 });
        } else if (t === 'cast') {
            cast = { prefix: step.name || 'cast', n: 0 };
            await send('Page.startScreencast', { format: 'jpeg', quality: step.quality || 60, everyNthFrame: step.nth || 1 });
            await sleep(step.ms);
            await send('Page.stopScreencast');
            log(stamp(), 'cast frames', cast.n);
            cast = null;
        } else if (t === 'doctor') {
            // doctor.js: write what the page shows of the config's assumptions to <out>/doctor_<view>.json
            const res = {};
            res.app = (await evaluate(`(() => { ${APP_FNS} const app = APP(); const c = canvasOf(app); const s = screenOf(app); const r = c.getBoundingClientRect(); return { stage: !!app.stage, canvas: [Math.round(r.width), Math.round(r.height)], screen: [s.width, s.height], pixi: (window.PIXI && window.PIXI.VERSION) || null }; })()`)).value || null;
            res.state = scenario.stateExpr ? (await evaluate(`(() => { try { return String(${scenario.stateExpr}); } catch (e) { return 'ERROR ' + e.message; } })()`)).value : null;
            // the content scale: how much the game scales its root content in this view (CSS px per design px). A
            // game that fits its stage to the window draws 1:1 only at its design size, and Figma frames are drawn there
            res.content = (await evaluate(`(() => { ${APP_FNS} const app = APP(); const s = screenOf(app); const r = canvasOf(app).getBoundingClientRect(); const css = r.width / s.width; const area = s.width * s.height; const found = [];
              const visit = (o, d) => { for (const c of o.children || []) { if (!c.visible || !c.children || !c.children.length) continue; let b; try { b = c.getBounds(); } catch (e) { continue; }
                if (b.width * b.height >= 0.3 * area) found.push({ d, area: b.width * b.height, scale: Math.hypot(c.worldTransform.a, c.worldTransform.b) * css }); if (d < 3) visit(c, d + 1); } };
              visit(app.stage, 0); found.sort((a, b) => a.d - b.d || b.area - a.area); const deep = found.filter((f) => Math.abs(f.scale - found[0].scale) > 1e-3);
              return { scale: found.length ? +found[0].scale.toFixed(4) : 1, roots: found.slice(0, 6).map((f) => ({ depth: f.d, scale: +f.scale.toFixed(4) })), inner: deep.length ? +deep[0].scale.toFixed(4) : null }; })()`)).value || null;
            const c = await evaluate('JSON.stringify(window.__fa.census())');
            res.census = c.error ? { error: c.error } : JSON.parse(c.value);
            // freeze: two screenshots 600 ms apart must be identical
            const f = await evaluate(FREEZE);
            await sleep(300);
            const a = (await send('Page.captureScreenshot', { format: 'png' })).data;
            await sleep(600);
            const b = (await send('Page.captureScreenshot', { format: 'png' })).data;
            res.freeze = { result: f.error ? 'ERROR ' + f.error : f.value, still: a === b };
            await evaluate(UNFREEZE);
            // relayout: nudge the first holder with a numeric x and see whether anything on screen moves
            const pr = await evaluate(`(() => { const L = window.__fa.allDpos(); for (const [id, l] of L) { let x; try { x = (${(LAYOUT && LAYOUT.get) || '(v, k) => v[k]'})(l.dpo, 'x'); } catch (e) { continue; } if (typeof x !== 'number') continue;
              const before = JSON.stringify(window.__fa.dump({ probe: false }).pixi.map((e) => [e.path, e.lx, e.ly]));
              window.__fa.setDpo([{ dpo: id, key: 'x', add: 7 }]);
              const after = JSON.stringify(window.__fa.dump({ probe: false }).pixi.map((e) => [e.path, e.lx, e.ly]));
              window.__fa.setDpo([{ dpo: id, key: 'x', add: -7 }]);
              const back = JSON.stringify(window.__fa.dump({ probe: false }).pixi.map((e) => [e.path, e.lx, e.ly]));
              if (before !== after) return { holder: id, moved: true, restored: before === back }; }
              return { moved: false }; })()`);
            res.relayout = pr.error ? { error: pr.error } : pr.value;
            res.ui = (await evaluate(`(() => { const roots = ${JSON.stringify(PAGE.uiRoots || [])}; return roots.map((s) => { const el = document.querySelector(s); return { selector: s, found: !!el, visible: !!el && el.getBoundingClientRect().width > 0 }; }); })()`)).value;
            fs.writeFileSync(path.join(OUT, `doctor_${scenario.view || 'view'}.json`), JSON.stringify(res, null, 1));
            log(stamp(), 'doctor', JSON.stringify(res).slice(0, 600));
        } else {
            log(stamp(), 'UNKNOWN STEP', t);
        }
    };
    for (const step of scenario.steps || []) await runStep(step);
    await screenshot('end');
    log(stamp(), 'done');
    ws.close();
    chrome.kill();
    setTimeout(() => process.exit(0), 500);
})().catch((e) => {
    log(stamp(), 'FATAL', e.stack || e);
    console.error(e);
    process.exit(1);
});
