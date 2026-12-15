// Knowing when the dev server has rebuilt after an edit. devServer.rebuild in the config:
//   "webpack"      webpack-dev-server's websocket (/ws): on connect it sends { type: 'hash' } then ok / warnings /
//                  errors; a file change sends 'invalid', a new 'hash', then one of those again. It refuses a socket
//                  without an Origin header.
//   "delay:<ms>"   no protocol: wait a fixed time after the edit (any bundler; slower and blind to build errors)
'use strict';
const { connect } = require('./ws');

function listen(port, onMessage, timeoutMs) {
    return new Promise((resolve, reject) => {
        const ws = connect(`ws://localhost:${port}/ws`, { origin: `http://localhost:${port}` });
        const timer = setTimeout(() => {
            ws.terminate();
            reject(new Error(`no answer from the dev server on port ${port} within ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        ws.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
        });
        ws.on('message', (raw) => {
            let m;
            try {
                m = JSON.parse(String(raw));
            } catch {
                return;
            }
            const done = onMessage(m);
            if (done) {
                clearTimeout(timer);
                ws.close();
                resolve(done);
            }
        });
    });
}

const errorsOf = (m) => (m.data || []).map((e) => (typeof e === 'string' ? e : e.message || JSON.stringify(e))).map((s) => s.replace(/\u001b\[[0-9;]*m/g, ''));
const delayOf = (strategy) => (/^delay:(\d+)$/.exec(strategy || '') || [])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the compilation the server serves now: { hash, status, errors }
async function currentHash(port, timeoutMs = 15000, strategy = 'webpack') {
    if (delayOf(strategy) || strategy === 'none') return { hash: String(Date.now()), status: 'ok', errors: [] };
    let hash = null;
    return listen(port, (m) => {
        if (m.type === 'hash') hash = m.data;
        if (hash && /^(ok|still-ok|warnings|errors)$/.test(m.type)) return { hash, status: m.type, errors: m.type === 'errors' ? errorsOf(m) : [] };
        return null;
    }, timeoutMs);
}

// resolves when a compilation other than `since` has finished: { hash, status, errors }
async function waitRebuild(port, since, timeoutMs = 300000, strategy = 'webpack') {
    const d = delayOf(strategy);
    if (d || strategy === 'none') {
        await sleep(Number(d || 0));
        return { hash: String(Date.now()), status: 'ok', errors: [] };
    }
    let hash = null;
    return listen(port, (m) => {
        if (m.type === 'hash') hash = m.data;
        if (hash && hash !== since && /^(ok|still-ok|warnings|errors)$/.test(m.type)) return { hash, status: m.type, errors: m.type === 'errors' ? errorsOf(m) : [] };
        return null;
    }, timeoutMs);
}

module.exports = { currentHash, waitRebuild };
