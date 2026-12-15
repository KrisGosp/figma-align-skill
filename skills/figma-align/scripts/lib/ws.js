// A WebSocket client with the API of the `ws` package (on / send / close / terminate), on Node's built-in
// WebSocket (Node 22+), so the skill needs no packages. Falls back to `ws` when the built-in one is missing.
'use strict';

function connect(url, { origin, maxPayload } = {}) {
    if (typeof globalThis.WebSocket !== 'function') {
        const WS = require('ws');
        return new WS(url, { origin, perMessageDeflate: false, maxPayload: maxPayload || 512 * 1024 * 1024 });
    }
    // undici's WebSocket takes extra headers in its init dictionary (webpack-dev-server wants an Origin)
    const ws = new globalThis.WebSocket(url, origin ? { headers: { origin } } : undefined);
    ws.binaryType = 'arraybuffer';
    const handlers = { open: [], message: [], error: [], close: [] };
    ws.addEventListener('open', () => handlers.open.forEach((f) => f()));
    ws.addEventListener('message', (e) => handlers.message.forEach((f) => f(typeof e.data === 'string' ? e.data : Buffer.from(e.data))));
    ws.addEventListener('error', (e) => handlers.error.forEach((f) => f(e.error || new Error(e.message || 'websocket error'))));
    ws.addEventListener('close', () => handlers.close.forEach((f) => f()));
    return {
        on(ev, f) {
            (handlers[ev] = handlers[ev] || []).push(f);
            return this;
        },
        send: (d) => ws.send(d),
        close: () => ws.close(),
        terminate: () => ws.close(),
    };
}

module.exports = { connect };
