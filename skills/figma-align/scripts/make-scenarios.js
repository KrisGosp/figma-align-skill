// Turns a plan (<ws>/<Game>/plan.json) into drive.js scenarios: one per view and per chain of states.
// A chain starts at the first capture and at every capture with "fresh": true. Chains are independent games
// (a new session each when the config has session.urlParams).
// Usage: node make-scenarios.js <plan.json> <run dir> [--views v1,v2] [--only s1,s2] [--port N]
//                               [--no-probe] [--set-dpo <edits.json>] [--split views|chains] [--doctor]
// Writes <run dir>/scenario_<view>_<chain>.json; captures land in <run dir>/<view>/cap_<state>.png|json.
// The views, the URL and everything page-specific come from figma-align.config.json (found above the plan).
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadConfig, fill, readJSON } = require('./lib/config');

const [, , planFile, runDir, ...rest] = process.argv;
if (!planFile || !runDir) {
    console.error('usage: node make-scenarios.js <plan.json> <run dir> [--views v1,v2] [--only s1,s2] [--port N] [--no-probe] [--set-dpo edits.json] [--doctor]');
    process.exit(1);
}
const opt = (k) => (rest.indexOf(k) >= 0 ? rest[rest.indexOf(k) + 1] : null);
const cfg = loadConfig(planFile);
const plan = readJSON(planFile);
const views = (opt('--views') || (plan.views || cfg.viewNames).join(',')).split(',');
const only = opt('--only') ? opt('--only').split(',') : null;
const devPort = opt('--port') || String(cfg.devServer.port);
// runtime layout edits applied after every load (self-test / preview): [{ dpo, key, value | add | mul, views? }]
const setDpo = opt('--set-dpo') ? readJSON(opt('--set-dpo')) : null;
const doctor = rest.includes('--doctor');

// the sound log (for untilSound): the object page.soundExpr returns gets its play(id) wrapped once per document
const HOOK = cfg.page.soundExpr
    ? { type: 'eval', expression: `(() => { const S = (${cfg.page.soundExpr}); if (!S || S.__faHooked) return 'sound hook ' + (S ? 'on' : 'missing'); S.__faHooked = true; window.__snd = []; const f = S.play.bind(S); S.play = function (id, ...a) { window.__snd.push(String(id)); return f(id, ...a); }; return 'sound hook'; })()` }
    : null;
const stateExpr = plan.stateExpr || cfg.page.stateExpr;
const readyExpr = plan.readyExpr || cfg.page.readyExpr;
const idleExpr = plan.idleExpr || readyExpr;
const STATE = stateExpr ? `(() => { try { return String(${stateExpr}); } catch (e) { return 'n/a'; } })()` : `'n/a'`;
let macroId = 0;
// "$name" anywhere in a step = plan.values.name
const subst = (v) =>
    typeof v === 'string' && v[0] === '$' && plan.values && v.slice(1) in plan.values
        ? plan.values[v.slice(1)]
        : Array.isArray(v)
          ? v.map(subst)
          : v && typeof v === 'object'
            ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]))
            : v;

function expand(step0, view) {
    const step = subst(step0);
    const mobile = !!cfg.views[view].mobile;
    const t = step.type;
    if (step.at && !Array.isArray(step.at)) step.at = step.at[view] || Object.values(step.at)[0];
    if (t === 'waitIdle') {
        return [
            { type: 'loopUntil', max: Math.ceil((step.max || 60000) / 500), expression: `(() => { try { return !!(${idleExpr}); } catch (e) { return false; } })()`, steps: [{ type: 'wait', ms: 500 }] },
            { type: 'eval', expression: `'state ' + ${STATE}` },
        ];
    }
    if (t === 'untilState') {
        return [
            { type: 'loopUntil', max: Math.ceil((step.max || 60000) / 200), expression: `/${step.state}/.test(${STATE})`, steps: [{ type: 'wait', ms: 200 }] },
            { type: 'eval', expression: `'state ' + ${STATE}` },
        ];
    }
    // plan-level game macros: an expression with {n}, a click target, a store value
    if (t === 'force') return [{ type: 'eval', expression: plan.forceExpr.replace(/\{n\}/g, String(Number(step.n))) }];
    if (t === 'unforce') return [{ type: 'eval', expression: plan.unforceExpr }];
    if (t === 'spin') return [{ type: 'clickObj', match: plan.spinMatch, after: step.after || 300 }];
    if (t === 'subject') return [{ type: 'eval', expression: `(() => { const s = (${plan.storeExpr}).subjects[${JSON.stringify(step.name)}]; s.next(${JSON.stringify(step.value)}); return ${JSON.stringify(step.name)} + ' <- ' + JSON.stringify(${JSON.stringify(step.value)}); })()`, after: step.after }];
    // any other plan macro: "<type>Expr" with {field} filled from the step (objects as JSON), e.g. a "lucky" step
    // { "type": "lucky", "numbers": { "6": 250 } } runs the plan's luckyExpr with {numbers} = {"6":250}
    if (typeof plan[t + 'Expr'] === 'string' && !['ready', 'state', 'idle', 'store'].includes(t)) {
        const fill = (m, k) => (step[k] === undefined ? m : typeof step[k] === 'object' ? JSON.stringify(step[k]) : String(step[k]));
        return [{ type: 'eval', expression: plan[t + 'Expr'].replace(/\{(\w+)\}/g, fill), after: step.after }];
    }
    if (t === 'clickCenter') return [{ type: 'clickEval', expression: `({ x: innerWidth / 2, y: innerHeight / 2 })`, after: step.after }];
    if (t === 'untilSound') {
        if (!HOOK) throw new Error('untilSound needs page.soundExpr in the config');
        const m = `__mark${++macroId}`;
        // click: true taps the middle every 1.5 s until any sound plays (a screen that wants a tap to continue)
        const tap = `(() => { if ((window.__snd || []).length > window.${m}) return null; const t = Date.now(); if (t - (window.__lastTap || 0) < 1500) return null; window.__lastTap = t; return { x: innerWidth / 2, y: innerHeight / 2 }; })()`;
        const loop = step.click ? [{ type: 'clickEval', tap: mobile, expression: tap }, { type: 'wait', ms: 200 }] : [{ type: 'wait', ms: 200 }];
        return [
            { type: 'eval', expression: `window.${m} = (window.__snd || []).length; 'mark'` },
            { type: 'loopUntil', max: Math.ceil((step.max || 60000) / 200), expression: `(window.__snd || []).slice(window.${m}).some((s) => /${step.sound}/.test(s))`, steps: loop },
            { type: 'eval', expression: `'sound ${String(step.sound).replace(/'/g, '')} after ' + (window.__snd || []).slice(window.${m}).join(',')` },
        ];
    }
    if (t === 'reload') return [step, ...(HOOK ? [HOOK] : []), ...runtimeEdits(view)];
    return [step];
}

function runtimeEdits(view) {
    if (!setDpo) return [];
    const edits = setDpo.filter((e) => !e.views || e.views.includes(view));
    return edits.length ? [{ type: 'setDpo', edits }] : [];
}

// chains: split at "fresh"
const chains = [];
for (const c of plan.captures || []) {
    if (!chains.length || c.fresh) chains.push([]);
    chains[chains.length - 1].push(c);
}

// --split views (default): one Chrome per view runs its chains one after the other, each in a new session; the
// profile's cache makes every load after the first cheap. --split chains: one Chrome per chain.
const split = opt('--split') || 'views';
fs.mkdirSync(runDir, { recursive: true });
for (const f of fs.readdirSync(runDir)) if (/^scenario_.*\.json$/.test(f)) fs.rmSync(path.join(runDir, f));
// Chrome profiles (a warm cache, reused by every run of the game) live in the system temp folder, not the workspace:
// Chrome locks down their permissions, so they cannot always be deleted from a project folder
const profiles = path.join(require('os').tmpdir(), 'figma-align-profiles', require('crypto').createHash('sha1').update(path.resolve(runDir, '..')).digest('hex').slice(0, 10));
const gameUrl = (view) => {
    const id = crypto.randomUUID();
    const vars = { port: devPort, game: plan.game, uuid: id, uuid8: id.slice(0, 8) };
    let url = fill(cfg, plan.url || (cfg.games && cfg.games[plan.game] && cfg.games[plan.game].url) || cfg.devServer.url, vars);
    const add = (p) => {
        if (p) url += (url.includes('?') ? '&' : '?') + fill(cfg, p, vars);
    };
    add(cfg.views[view].urlParams);
    if (plan.session !== 'fixed') add(cfg.session.urlParams);
    add(plan.urlParams);
    return url;
};
// the page part of the config, as drive.js needs it
let inject = null;
if (cfg.page.injectScript) inject = fs.readFileSync(path.resolve(cfg.dir, cfg.page.injectScript), 'utf8');
const pageOf = () => ({ ...cfg.page, inject, injectScript: undefined });
// a capture runs in the views it names, else in the views its frames are mapped for, else in all
const viewsOf = (c) => c.views || (c.frames && Object.keys(c.frames).length ? Object.keys(c.frames) : views);

function chainSteps(chain, view) {
    const wanted = chain.filter((c) => viewsOf(c).includes(view) && (!only || only.includes(c.state)));
    if (!wanted.length) return null;
    const last = chain.indexOf(wanted[wanted.length - 1]);
    // the baseline: the game set up like the design (forced features, multipliers, settings) before the first capture
    const steps = [];
    if (plan.baseline && plan.baseline.length) {
        steps.push({ type: 'eval', expression: `'--- baseline'` });
        for (const st of JSON.parse(JSON.stringify(plan.baseline))) steps.push(...expand(st, view));
    }
    for (const c of chain.slice(0, last + 1)) {
        steps.push({ type: 'eval', expression: `'--- ${c.state}'` });
        const s = (c.stepsByView && c.stepsByView[view]) || c.steps || [];
        for (const st of JSON.parse(JSON.stringify(s))) steps.push(...expand(st, view));
        if (wanted.includes(c)) {
            const texts = [...((plan.texts && plan.texts[view]) || []), ...((c.texts && c.texts[view]) || [])];
            if (texts.length) steps.push({ type: 'setTexts', texts });
            steps.push({ type: 'capture', name: c.state, settle: c.settle || 0, probe: c.probe !== false });
        }
        const after = (c.afterByView && c.afterByView[view]) || c.after;
        if (after && c !== chain[last]) for (const st of JSON.parse(JSON.stringify(after))) steps.push(...expand(st, view));
    }
    return { steps, states: wanted.map((c) => c.state) };
}

let portNo = 9611 + Math.floor(Math.random() * 300);
let written = 0;
const write = (view, name, url, steps, states) => {
    const v = cfg.views[view];
    const sc = {
        url,
        view,
        width: v.width,
        height: v.height,
        mobile: !!v.mobile,
        gpu: cfg.page.gpu !== false,
        port: portNo++,
        out: path.resolve(runDir, view),
        logName: `console_${name}.log`,
        profile: path.join(profiles, split === 'views' ? view : `${view}_${name}`),
        readyExpr,
        stateExpr,
        afterReadyMs: cfg.page.afterReadyMs,
        page: pageOf(),
        layout: cfg.layout,
        probe: !rest.includes('--no-probe'),
        keepOut: true, // a re-run with --only keeps the other captures of the run
        steps,
    };
    fs.writeFileSync(path.join(runDir, `scenario_${view}_${name}.json`), JSON.stringify(sc, null, 1));
    console.log(`${view} ${name}: ${states.join(', ')}`);
    written++;
};
for (const view of views) {
    if (!cfg.views[view]) throw new Error(`unknown view ${view} (config views: ${cfg.viewNames.join(', ')})`);
    const start = () => [...(HOOK ? [HOOK] : []), ...runtimeEdits(view), ...expand({ type: 'waitIdle', max: 90000 }, view)];
    if (doctor) {
        write(view, 'doctor', gameUrl(view), [...start(), { type: 'doctor' }, { type: 'capture', name: 'doctor', probe: true }], ['doctor']);
        continue;
    }
    if (split === 'chains') {
        chains.forEach((chain, ci) => {
            const c = chainSteps(chain, view);
            if (c) write(view, `c${ci + 1}-${chain[0].state}`, gameUrl(view), [...start(), ...c.steps], c.states);
        });
        continue;
    }
    const steps = [];
    const states = [];
    for (const chain of chains) {
        const c = chainSteps(chain, view);
        if (!c) continue;
        if (states.length) steps.push({ type: 'navigate', url: gameUrl(view) });
        steps.push(...start(), ...c.steps);
        states.push(...c.states);
    }
    if (states.length) write(view, 'all', gameUrl(view), steps, states);
}
console.log(`${written} scenarios in ${path.resolve(runDir)} - run them with: node run.js ${path.resolve(runDir)}`);
