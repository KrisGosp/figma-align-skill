// Checks a figma-align.config.json against the running game and the source, value by value, so a wrong guess
// never reaches a real run. Loads the game once per view (headless Chrome, as a real run does) and checks:
//   dev server answers / rebuild detection works; the app is found (appExpr) and gets ready (readyExpr,
//   loadingSelector); the canvas has the view's size; freezing stops the picture; the state expression works;
//   layout holders are found on screen and linked to objects (position and size); a runtime change of a holder
//   moves something and comes back (relayoutExpr); UI roots exist; the holders map to exactly one place in the
//   source (when source.fix).
// Usage: node doctor.js <workspace dir or config path> [--game G] [--port N] [--views v1,v2]
// Prints PASS / WARN / FAIL per check with a hint, writes <ws>/doctor.json. Exit 1 when anything fails.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadConfig, readJSON } = require('./lib/config');
const { currentHash } = require('./lib/devserver');

const argv = process.argv.slice(2);
const opt = (k, d) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : d);
const target = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--'))) || process.cwd();
const cfg = loadConfig(target);
const port = Number(opt('--port', cfg.devServer.port));
const game = opt('--game', Object.keys(cfg.games || {})[0] || 'game');
const views = (opt('--views') || cfg.viewNames.join(',')).split(',');
const results = [];
const check = (name, status, detail, hint) => {
    results.push({ name, status, detail, hint });
    const tag = { PASS: 'PASS', WARN: 'WARN', FAIL: 'FAIL', INFO: 'INFO' }[status];
    console.log(`${tag}  ${name}${detail ? ': ' + detail : ''}${status !== 'PASS' && hint ? '\n      -> ' + hint : ''}`);
};
const node = (script, args) => spawnSync(process.execPath, [path.join(__dirname, script), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

(async () => {
    console.log(`config ${cfg.file}\nproject root ${cfg.root}\n`);
    // ---------- static
    check('project root', fs.existsSync(cfg.root) ? 'PASS' : 'FAIL', cfg.root, 'project.root is relative to the config file');
    if (cfg.source.fix) {
        const roots = cfg.source.roots.filter((r) => fs.existsSync(path.resolve(cfg.root, r)));
        check('source roots', roots.length === cfg.source.roots.length ? 'PASS' : 'FAIL', cfg.source.roots.join(', '), 'source.roots are folders relative to project.root');
    }
    // ---------- dev server
    let built = null;
    try {
        built = await currentHash(port, 15000, cfg.devServer.rebuild);
        check('dev server', built.status === 'errors' ? 'WARN' : 'PASS', `port ${port}, rebuild "${cfg.devServer.rebuild}", build ${built.status}`, built.status === 'errors' ? 'the build has errors: fix them first' : '');
    } catch (e) {
        check('dev server', 'FAIL', `port ${port}: ${e.message}`, cfg.devServer.rebuild === 'webpack' ? 'start the dev server (or set devServer.port); if it is not webpack-dev-server, use devServer.rebuild "delay:<ms>"' : 'start the dev server or fix devServer.port');
    }
    if (!built) return finish();

    // one doctor at a time per dev server: game loads are heavy (a dev bundle can be 50 MB), and several runs
    // loading at once make each other time out
    const lock = path.join(require('os').tmpdir(), `figma-align-doctor-${port}.lock`);
    for (let waited = 0; ; waited += 2000) {
        try {
            fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
            break;
        } catch {
            const age = Date.now() - fs.statSync(lock).mtimeMs;
            if (age > 20 * 60000) fs.rmSync(lock, { force: true });
            if (waited === 0) console.log(`another doctor is loading the game on port ${port}: waiting ...`);
            if (waited > 30 * 60000) throw new Error(`waited 30 min for ${lock}`);
            await new Promise((r) => setTimeout(r, 2000));
        }
    }
    process.on('exit', () => fs.rmSync(lock, { force: true }));

    // ---------- the game in every view
    const gameDir = path.join(cfg.dir, game);
    const runDir = path.join(gameDir, 'runs', 'doctor');
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.mkdirSync(runDir, { recursive: true });
    const planFile = path.join(runDir, 'doctor.plan.json');
    const existing = path.join(gameDir, 'plan.json');
    const base = fs.existsSync(existing) ? readJSON(existing) : {};
    fs.writeFileSync(planFile, JSON.stringify({ ...base, game, captures: [] }, null, 1));
    const ms = node('make-scenarios.js', [planFile, runDir, '--port', String(port), '--views', views.join(','), '--doctor']);
    if (ms.status) {
        check('scenarios', 'FAIL', ms.stderr.trim().split('\n')[0], 'the config could not be turned into a capture');
        return finish();
    }
    console.log(`\nloading the game in ${views.join(', ')} (one headless Chrome per view) ...\n`);
    node('run.js', [runDir, '--no-retry']);
    for (const view of views) {
        const v = cfg.views[view];
        const dir = path.join(runDir, view);
        const logF = path.join(dir, 'console_doctor.log');
        const log = fs.existsSync(logF) ? fs.readFileSync(logF, 'utf8') : '';
        const ready = /ready after (\d+) ms/.exec(log);
        check(`${view}: ready`, ready ? 'PASS' : 'FAIL', ready ? `${(ready[1] / 1000).toFixed(1)} s` : 'never ready', 'check page.appExpr (must return the PIXI Application: .stage and a canvas), page.readyExpr and page.loadingSelector; see ' + logF);
        const dF = path.join(dir, `doctor_${view}.json`);
        if (!ready || !fs.existsSync(dF)) continue;
        const d = readJSON(dF);
        const a = d.app || {};
        const sizeOk = a.canvas && Math.abs(a.canvas[0] - v.width) <= 2 && Math.abs(a.canvas[1] - v.height) <= 2;
        check(`${view}: canvas`, sizeOk ? 'PASS' : 'WARN', `${a.canvas ? a.canvas.join('x') : '?'} CSS px for a ${v.width}x${v.height} view (screen ${a.screen ? a.screen.join('x') : '?'}, PIXI ${a.pixi || '?'})`, 'the canvas should fill the view at the design size; otherwise every comparison is scaled');
        // design size: Figma frames are drawn at the size where the game draws 1:1; a view of another size makes the
        // game scale its content, and every comparison would be off by that factor
        const cs = d.content && d.content.scale;
        if (cs) {
            const ok = Math.abs(cs - 1) <= 0.02;
            const dw = Math.round(v.width / cs), dh = Math.round(v.height / cs);
            check(`${view}: design size`, ok ? 'PASS' : 'FAIL', ok ? `the game draws 1:1 at ${v.width}x${v.height}` : `the game scales its content x${cs} at ${v.width}x${v.height}: its design size is about ${dw}x${dh}`, `set views.${view} to the design size (${dw}x${dh}): Figma frames are drawn at it, and the game draws 1:1 only there`);
        }
        check(`${view}: freeze`, d.freeze && d.freeze.still ? 'PASS' : 'WARN', d.freeze ? `${d.freeze.result}, picture ${d.freeze.still ? 'still' : 'MOVES'}` : '?', 'set page.pauseExpr / page.resumeExpr to the game\'s own pause (animations keep running otherwise)');
        if (cfg.page.stateExpr || base.stateExpr) check(`${view}: state`, d.state && !/^ERROR/.test(d.state) ? 'PASS' : 'WARN', String(d.state), 'page.stateExpr should return the game state as a string');
        if (cfg.layout) {
            const c = d.census || {};
            if (c.error) check(`${view}: layout holders`, 'FAIL', c.error, 'layout.holder / layout.buckets / layout.get must be valid functions');
            else {
                check(`${view}: layout holders`, c.holders > 0 ? 'PASS' : 'FAIL', `${c.holders} holders held by objects on screen (e.g. ${(c.sampleHolders || []).slice(0, 4).join(', ')})`, 'layout.holder must recognise the layout value objects, layout.ownerPattern the classes that hold them');
                check(`${view}: position links`, c.linked > 0 ? 'PASS' : 'FAIL', `${c.linked} of ${c.objects} objects sit exactly at a holder's x / y`, 'layout.get(holder, "x") must return the value the object is placed at in this view; check layout.resolve for this view');
                check(`${view}: size links`, c.sized > 0 ? 'PASS' : 'WARN', `${c.sized} objects linked to a scale / fontSize value`, 'fine when the layout has no sizes; otherwise check that scale / textStyle keys live in the holders');
            }
            const r = d.relayout || {};
            check(`${view}: relayout`, r.moved && r.restored ? 'PASS' : r.moved ? 'WARN' : 'FAIL', r.error || (r.moved ? `changing ${r.holder}.x moved the object${r.restored ? ' and back' : ' but it did not come back'}` : 'changing a holder moved nothing'), 'page.relayoutExpr must make the views lay themselves out again synchronously (the game\'s own resize / orientation handler)');
        }
        for (const u of d.ui || []) check(`${view}: UI root ${u.selector}`, u.found ? 'PASS' : 'WARN', u.found ? (u.visible ? 'found' : 'found, hidden now') : 'not in the page', 'page.uiRoots: selectors of DOM UI that is not PIXI (missing ones are ignored)');
        // the holders in the source
        const capF = path.join(dir, 'cap_doctor.json');
        if (cfg.layout && cfg.source.fix && fs.existsSync(capF)) {
            const r = node('apply-fixes.js', ['--locate', capF, '--max', '40']);
            let list = [];
            try {
                list = JSON.parse(r.stdout);
            } catch {}
            const one = list.filter((x) => x.files.length === 1).length, none = list.filter((x) => !x.files.length), many = list.filter((x) => x.files.length > 1);
            const st = !list.length ? 'WARN' : none.length + many.length === 0 ? 'PASS' : one / list.length >= 0.8 ? 'WARN' : 'FAIL';
            check(`${view}: holders in the source`, st, list.length ? `${one} of ${list.length} found in exactly one file${none.length ? `; not found: ${none.slice(0, 3).map((x) => x.id).join(', ')}` : ''}${many.length ? `; in several: ${many.slice(0, 3).map((x) => x.id).join(', ')}` : ''}` : r.stderr.trim().split('\n')[0] || 'no holders described', 'source.roots / extensions / decorators must point at the files that declare the holders; layout.anonymousClass at factory class names');
        }
        const cap = fs.existsSync(capF) ? readJSON(capF) : null;
        // HTML over the canvas that no UI root covers would be compared as if it were PIXI
        if (cap && cap.dom && (cfg.page.uiRoots || []).length) {
            const c = cap.canvas || { x: 0, y: 0, w: v.width, h: v.height };
            const over = cap.dom.filter((e) => !e.ui && !e.dev && e.x < c.x + c.w && e.x + e.w > c.x && e.y < c.y + c.h && e.y + e.h > c.y);
            const name = (e) => (e.id ? `#${e.id}` : `${e.tag}${e.cls ? '.' + e.cls.trim().split(/\s+/)[0] : ''}`) + (e.text ? ` "${e.text.slice(0, 20)}"` : '');
            check(`${view}: HTML outside UI roots`, over.length ? 'WARN' : 'PASS', over.length ? `${over.length} painted elements over the canvas: ${over.slice(0, 6).map(name).join(', ')}` : 'every painted element over the canvas is in a UI root', 'add their mount root to page.uiRoots (or dev-only ones to page.devDomPattern / hideSelectors); they would be compared as if they were PIXI');
        }
        if (cap && cap.probe && cap.probe.drift && cap.probe.drift.length) check(`${view}: probe`, 'WARN', `did not come back: ${cap.probe.drift.slice(0, 3).join(', ')}`, 'relayoutExpr does not restore every object');
    }
    finish();
})().catch((e) => {
    check('doctor', 'FAIL', e.message);
    finish();
});

function finish() {
    const f = results.filter((r) => r.status === 'FAIL').length, w = results.filter((r) => r.status === 'WARN').length;
    console.log(`\n${results.length} checks: ${results.length - f - w} pass, ${w} warn, ${f} fail`);
    fs.writeFileSync(path.join(cfg.dir, 'doctor.json'), JSON.stringify({ at: new Date().toISOString(), config: cfg.file, results }, null, 1));
    process.exit(f ? 1 : 0);
}
