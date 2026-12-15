// Runs drive.js scenarios in parallel (each in its own headless Chrome) and summarizes their logs.
// Usage: node run.js <scenario.json | run dir> [...] [--jobs 3] [--no-retry]
//   A run dir means every scenario_*.json in it (written by make-scenarios.js).
//   Default 3 at a time: one Chrome per view. Every load pulls ~50 MB of unminified JS from the dev server, and
//   8 cold loads at once made it time out. A run that crashed or never got the game ready is retried once.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');

const args = process.argv.slice(2);
const opt = (k, d) => (args.indexOf(k) >= 0 ? args[args.indexOf(k) + 1] : d);
const jobs = Number(opt('--jobs', Math.max(1, Math.min(3, os.cpus().length - 1))));
const files = [];
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--jobs') {
        i++;
        continue;
    }
    if (args[i].startsWith('--')) continue;
    const p = path.resolve(args[i]);
    if (fs.statSync(p).isDirectory()) {
        for (const f of fs.readdirSync(p).sort()) if (/^scenario_.*\.json$/.test(f)) files.push(path.join(p, f));
    } else files.push(p);
}
if (!files.length) {
    console.error('usage: node run.js <scenario.json | run dir> [...] [--jobs N]');
    process.exit(1);
}
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
const DRIVE = path.join(__dirname, 'drive.js');

function summarize(file, code, secs) {
    const sc = readJSON(file);
    const out = path.resolve(path.dirname(file), sc.out || 'out');
    const logPath = path.join(out, sc.logName || 'console.log');
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    const lines = log.split('\n');
    const caps = lines.filter((l) => / capture \S+$/.test(l)).map((l) => l.split(' capture ')[1]);
    const problems = lines.filter((l) => /NOT READY|TIMEOUT|gave up|NOT FOUND|EXCEPTION|FATAL|DUMP ERROR|HELPERS ERROR|DRIFT|\[unhandled\]|UNKNOWN STEP/.test(l));
    const ready = [...log.matchAll(/ready after (\d+) ms/g)].map((m) => Math.round(m[1] / 100) / 10 + 's');
    console.log(`${path.basename(file)}: exit ${code}, ${secs}s, loads [${ready.join(' ')}], captures [${caps.join(', ')}]`);
    for (const p of problems.slice(0, 12)) console.log('   ! ' + p.slice(0, 300));
    return { file, code, caps, problems: problems.length, broken: !!code || /NOT READY|FATAL/.test(log) };
}

const runOne = (f) =>
    new Promise((res) => {
        const s0 = Date.now();
        const p = spawn(process.execPath, [DRIVE, f], { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        p.stderr.on('data', (d) => (err += d));
        p.on('close', (c) => {
            if (c && err) console.log(`${path.basename(f)} stderr: ${err.trim().split('\n').slice(0, 3).join(' | ')}`);
            res(summarize(f, c, Math.round((Date.now() - s0) / 1000)));
        });
    });

(async () => {
    const queue = [...files];
    const results = [];
    const t0 = Date.now();
    await Promise.all(
        Array.from({ length: Math.min(jobs, queue.length) }, async () => {
            while (queue.length) results.push(await runOne(queue.shift()));
        }),
    );
    if (!args.includes('--no-retry')) {
        for (const r of results.filter((x) => x.broken)) {
            console.log(`retrying ${path.basename(r.file)} alone`);
            Object.assign(r, await runOne(r.file));
        }
    }
    const bad = results.filter((r) => r.code || r.problems);
    console.log(`\n${results.length} scenarios in ${Math.round((Date.now() - t0) / 1000)}s (${jobs} at a time); ${bad.length} with problems`);
    process.exit(results.some((r) => r.code) ? 1 : 0);
})();
