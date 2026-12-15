// The project adapter: figma-align.config.json at the root of the workspace. Everything project-specific lives
// there (how to reach the PIXI app, freeze it, which DOM is not PIXI, the views, the layout model, the source
// format, the dev server); the scripts read it through this module. Written by the figma-align-setup skill and
// checked by doctor.js. See references/config.md for every field.
//
// Workspace layout:
//   <ws>/figma-align.config.json
//   <ws>/<Game>/plan.json            which game state is which Figma frame
//   <ws>/<Game>/figma/               frames.json, frames/*.png, meta/*.xml
//   <ws>/<Game>/runs/<run>/          captures, comparisons, reports
//   <ws>/<Game>/ledger.json, accepted.json
'use strict';
const fs = require('fs');
const path = require('path');

const FILE = 'figma-align.config.json';
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));

const DEFAULTS = {
    page: {
        appExpr: null,
        readyExpr: 'true',
        loadingSelector: '',
        pauseExpr: null,
        resumeExpr: null,
        stateExpr: null,
        relayoutExpr: "window.dispatchEvent(new Event('resize'))",
        hideSelectors: '',
        uiRoots: [],
        devDomPattern: '',
        soundExpr: null,
        injectScript: null,
        afterReadyMs: 3000,
        readyMaxMs: 180000,
        mobileUserAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    },
    session: { urlParams: '' },
    devServer: { port: 9000, ownPort: 9600, rebuild: 'webpack', start: null, precheck: null },
    layout: null,
    source: { fix: false, roots: ['src'], exclude: 'node_modules|dist|build|\\.git', extensions: ['.ts', '.tsx', '.js'], style: 'decorator', decorators: null, readOnly: [], lint: null },
    figma: { fileKey: null },
};

function merge(a, b) {
    if (b === undefined) return a;
    if (a && typeof a === 'object' && !Array.isArray(a) && b && typeof b === 'object' && !Array.isArray(b)) {
        const o = { ...a };
        for (const k of Object.keys(b)) o[k] = merge(a[k], b[k]);
        return o;
    }
    return b;
}

// the config file for a path: walk up from it (a file or a folder), or FIGMA_ALIGN_CONFIG
function findConfig(from) {
    if (process.env.FIGMA_ALIGN_CONFIG) return path.resolve(process.env.FIGMA_ALIGN_CONFIG);
    let d = path.resolve(from || process.cwd());
    if (fs.existsSync(d) && fs.statSync(d).isFile()) d = path.dirname(d);
    for (;;) {
        const f = path.join(d, FILE);
        if (fs.existsSync(f)) return f;
        const up = path.dirname(d);
        if (up === d) return null;
        d = up;
    }
}

function loadConfig(from, { required = true } = {}) {
    const file = findConfig(from);
    if (!file) {
        if (required) throw new Error(`no ${FILE} above ${path.resolve(from || '.')}: run the figma-align-setup skill first`);
        return null;
    }
    const raw = readJSON(file);
    const cfg = merge(DEFAULTS, raw);
    cfg.file = file;
    cfg.dir = path.dirname(file);
    cfg.root = path.resolve(cfg.dir, raw.project && raw.project.root ? raw.project.root : '.');
    // Windows: an upper-case drive letter (with "c:" some bundlers load modules twice)
    cfg.root = cfg.root.replace(/^([a-z]):/, (m, d) => d.toUpperCase() + ':');
    if (!cfg.views || !Object.keys(cfg.views).length) throw new Error(`${file}: "views" is missing`);
    if (!cfg.page.appExpr) throw new Error(`${file}: "page.appExpr" is missing`);
    // URL parameters: a query string ("mode=desktop&x=1") or an object ({ "mode": "desktop" }); kept as a string
    const query = (v, where) => {
        if (v == null || v === '') return '';
        if (typeof v === 'string') return v.replace(/^[?&]/, '');
        if (typeof v === 'object' && !Array.isArray(v)) return Object.entries(v).map(([k, x]) => `${k}=${x}`).join('&');
        throw new Error(`${file}: ${where} must be a query string or an object, not ${JSON.stringify(v)}`);
    };
    for (const [n, v] of Object.entries(cfg.views)) {
        for (const k of ['width', 'height']) if (!(typeof v[k] === 'number' && v[k] > 0)) throw new Error(`${file}: views.${n}.${k} must be a positive number`);
        v.urlParams = query(v.urlParams, `views.${n}.urlParams`);
    }
    cfg.session.urlParams = query(cfg.session.urlParams, 'session.urlParams');
    if (typeof cfg.page.uiRoots === 'string') cfg.page.uiRoots = cfg.page.uiRoots.split(',').map((s) => s.trim()).filter(Boolean);
    if (Array.isArray(cfg.page.hideSelectors)) cfg.page.hideSelectors = cfg.page.hideSelectors.join(', ');
    cfg.viewNames = Object.keys(cfg.views);
    if (cfg.layout) {
        cfg.layout.fallback = cfg.layout.fallback || 'defaults';
        const b = new Set([cfg.layout.fallback]);
        for (const rules of Object.values(cfg.layout.resolve || {})) for (const r of rules) [r.if, ...(r.read || [])].forEach((x) => x && b.add(x));
        cfg.layout.bucketNames = [...b];
    }
    return cfg;
}

// the game a workspace path belongs to: <ws>/<Game>/...
function gameOf(cfg, p) {
    const rel = path.relative(cfg.dir, path.resolve(p));
    const g = rel.split(/[\\/]/)[0];
    return g && !g.startsWith('..') ? g : null;
}

// {port} {game} {uuid} {uuid8} {root} {json:<file>:<dotted key>} in a string
function fill(cfg, s, vars = {}) {
    return String(s).replace(/\{(json:[^}]+|\w+)\}/g, (m, k) => {
        if (k.startsWith('json:')) {
            const [, f, key] = k.split(':');
            const j = readJSON(path.resolve(cfg.root, f));
            return key.split('.').reduce((o, x) => (o == null ? o : o[x]), j);
        }
        if (k === 'root') return cfg.root;
        return vars[k] !== undefined ? vars[k] : m;
    });
}

// the bucket a view reads `key` from (DynamicPositionObject-like resolution, from layout.resolve):
// the first rule whose `if` bucket exists decides the chain; the first bucket of the chain that has the key wins,
// the fallback bucket always does
function resolveBucket(layout, view, has, hasKey) {
    for (const r of (layout.resolve && layout.resolve[view]) || []) {
        if (!has(r.if)) continue;
        for (const b of r.read || [r.if, layout.fallback]) if (b === layout.fallback || hasKey(b)) return b;
        return layout.fallback;
    }
    return layout.fallback;
}
// a view's own bucket (the first rule's `if`), and the bucket it reads keys from before that bucket exists
function ownBucket(layout, view) {
    const r = (layout.resolve && layout.resolve[view]) || [];
    return r.length ? r[0].if : null;
}
function readsBefore(layout, view, has) {
    for (const r of (layout.resolve && layout.resolve[view]) || []) if (has(r.if)) return (r.read || [r.if])[0];
    return layout.fallback;
}

module.exports = { FILE, loadConfig, findConfig, gameOf, fill, resolveBucket, ownBucket, readsBefore, readJSON };
