// The game's dev server for the loop. Everything project-specific comes from devServer in the config.
// Usage: node server.js status [--port N] [--config <path>]   which process listens there, does it serve this checkout?
//        node server.js start  [--port N] [--game G]          an own dev server (devServer.start), waits until built
//        node server.js stop   [--port N]                     stops the server that `start` started (never another)
//        node server.js hash   [--port N]                     the build the server serves now
//        node server.js wait   [--port N] [--since <hash>] [--timeout 300]   until a rebuild has finished
// --config: a path at or under the workspace (default: the current folder); the config is found above it.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { currentHash, waitRebuild } = require('./lib/devserver');
const { loadConfig, fill } = require('./lib/config');

const [cmd, ...rest] = process.argv.slice(2);
const opt = (k, d) => (rest.indexOf(k) >= 0 ? rest[rest.indexOf(k) + 1] : d);
const CFG = loadConfig(opt('--config', process.cwd()));
const REPO = CFG.root;
const DS = CFG.devServer;
const port = Number(opt('--port', cmd === 'start' || cmd === 'stop' ? DS.ownPort : DS.port));
const pidFile = path.join(CFG.dir, `server-${port}.pid`);
const logFile = path.join(CFG.dir, `server-${port}.log`);

// the process listening on the port and its command line (Windows: PowerShell; elsewhere: lsof + ps)
function listener(p) {
    try {
        let pid, cmdline;
        if (process.platform === 'win32') {
            const ps = `$c = Get-NetTCPConnection -LocalPort ${p} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $q = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"; "$($c.OwningProcess)|$($q.CommandLine)" }`;
            const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
            if (!out) return null;
            [pid, ...cmdline] = out.split('|');
            cmdline = cmdline.join('|');
        } else {
            pid = execFileSync('lsof', ['-t', `-iTCP:${p}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split('\n')[0];
            if (!pid) return null;
            cmdline = execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).trim();
        }
        const m = /([A-Za-z]:[\\/][^"]*?|\/[^"\s]*?)[\\/]node_modules[\\/]/.exec(cmdline);
        let checkout = m ? m[1] : null;
        if (!checkout && process.platform !== 'win32') {
            try {
                checkout = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find((l) => l.startsWith('n')).slice(1);
            } catch {}
        }
        return { pid: Number(pid), cmdline, checkout };
    } catch {
        return null;
    }
}
const same = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const responds = (p) =>
    new Promise((res) => {
        const req = http.get({ host: 'localhost', port: p, path: '/', timeout: 4000 }, (r) => {
            r.resume();
            res(r.statusCode < 500);
        });
        req.on('error', () => res(false));
        req.on('timeout', () => {
            req.destroy();
            res(false);
        });
    });

async function main() {
    if (cmd === 'status') {
        const up = await responds(port);
        const l = listener(port);
        if (!up && !l) return console.log(JSON.stringify({ port, listening: false }));
        let hash = null;
        try {
            hash = await currentHash(port, 8000, DS.rebuild);
        } catch {}
        console.log(JSON.stringify({ port, listening: true, responds: up, pid: l && l.pid, checkout: l && l.checkout, thisCheckout: l ? same(l.checkout, REPO) : null, hash: hash && hash.hash, status: hash && hash.status }, null, 1));
    } else if (cmd === 'start') {
        if (!DS.start) throw new Error('devServer.start is not set in the config: start the dev server yourself and pass its port');
        const l = listener(port);
        if (l) {
            if (same(l.checkout, REPO)) return console.log(`port ${port} already serves this checkout (pid ${l.pid})`);
            throw new Error(`port ${port} is taken by another process (pid ${l.pid}): pick another --port`);
        }
        const game = opt('--game', DS.game || '');
        const vars = { port: String(port), game };
        if (DS.precheck) {
            const f = path.resolve(REPO, fill(CFG, DS.precheck.file, vars));
            const want = fill(CFG, DS.precheck.contains, vars);
            if (!fs.existsSync(f) || !fs.readFileSync(f, 'utf8').includes(want)) throw new Error(`${path.relative(REPO, f)} does not contain ${want}: ${fill(CFG, DS.precheck.hint || 'see the config', vars)}`);
        }
        const command = fill(CFG, DS.start.command, vars);
        const args = (DS.start.args || []).map((a) => fill(CFG, a, vars));
        fs.mkdirSync(CFG.dir, { recursive: true });
        const out = fs.openSync(logFile, 'w');
        const child = spawn(command === 'node' ? process.execPath : command, args, {
            cwd: path.resolve(REPO, DS.start.cwd || '.'),
            env: { ...process.env, ...(DS.start.env || {}) },
            detached: true,
            stdio: ['ignore', out, out],
            windowsHide: true,
            shell: !!DS.start.shell,
        });
        child.unref();
        fs.writeFileSync(pidFile, String(child.pid));
        process.stdout.write(`started pid ${child.pid} on port ${port} (log ${logFile}); building `);
        const t0 = Date.now();
        for (;;) {
            if (Date.now() - t0 > 600000) throw new Error('not built after 10 minutes: see the log');
            try {
                if (!(await responds(port))) throw new Error('not yet');
                const h = await currentHash(port, 5000, DS.rebuild);
                console.log(`- ${h.status} in ${Math.round((Date.now() - t0) / 1000)} s (build ${h.hash})`);
                if (h.status === 'errors') for (const e of h.errors.slice(0, 5)) console.log('  ' + e.split('\n').slice(0, 4).join('\n  '));
                break;
            } catch {
                process.stdout.write('.');
                await new Promise((r) => setTimeout(r, 5000));
            }
        }
    } else if (cmd === 'stop') {
        if (!fs.existsSync(pidFile)) return console.log(`no server started by this tool on port ${port}`);
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        try {
            if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
            else process.kill(-pid, 'SIGTERM');
        } catch {}
        fs.rmSync(pidFile, { force: true });
        console.log(`stopped pid ${pid} (port ${port})`);
    } else if (cmd === 'hash') {
        console.log(JSON.stringify(await currentHash(port, 15000, DS.rebuild)));
    } else if (cmd === 'wait') {
        const r = await waitRebuild(port, opt('--since', null), Number(opt('--timeout', 300)) * 1000, DS.rebuild);
        console.log(JSON.stringify({ hash: r.hash, status: r.status }));
        for (const e of r.errors.slice(0, 5)) console.log(e);
        if (r.status === 'errors') process.exit(2);
    } else {
        console.error('usage: node server.js status|start|stop|hash|wait [--port N] [--game G] [--since hash] [--timeout s] [--config path]');
        process.exit(1);
    }
}
main().catch((e) => {
    console.error(e.message);
    process.exit(1);
});
