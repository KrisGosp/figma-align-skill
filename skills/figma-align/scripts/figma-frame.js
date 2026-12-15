// Adds Figma frames to frames.json from the get_metadata output of each frame (one frame per file).
// Usage: node figma-frame.js <frames.json> <metadata.txt|xml> [...]   (views and their sizes from the config)
//   The metadata file is the text get_metadata returned for one frame node (XML, or the MCP tool-result JSON).
//   The frame PNG must be saved as <frames.json dir>/frames/<frame id with ':' -> '-'>.png at scale 1.
// Each frame gets its view (the config's views, from its size and name) and its visible layers (boxes inside the frame).
'use strict';
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (k) => (args.indexOf(k) >= 0 ? args[args.indexOf(k) + 1] : null);
const files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const [outFile, ...inputs] = files;
if (!outFile || !inputs.length) {
    console.error('usage: node figma-frame.js <frames.json> <metadata file> [...] [--stage 1366x768,768x1366]');
    process.exit(1);
}
const { loadConfig } = require('./lib/config');
const CFG = loadConfig(outFile);
const VIEWS = Object.entries(CFG.views);
const isStage = (w, h) => VIEWS.some(([, v]) => Math.abs(w - v.width) < 1 && Math.abs(h - v.height) < 1);
const unescape = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');

function parse(raw) {
    if (raw.trim().startsWith('[')) raw = JSON.parse(raw).map((x) => x.text || '').join('\n');
    raw = raw.slice(raw.indexOf('<'));
    const root = { tag: 'root', children: [], attrs: {} };
    const stack = [root];
    const re = /<(\/?)([a-z-]+)((?:\s+[\w-]+="[^"]*")*)\s*(\/?)>/g;
    let m;
    while ((m = re.exec(raw))) {
        const [, close, tag, attrStr, self] = m;
        if (close) {
            stack.pop();
            continue;
        }
        const attrs = {};
        attrStr.replace(/([\w-]+)="([^"]*)"/g, (_, k, v) => (attrs[k] = unescape(v)));
        const node = { tag, attrs, children: [] };
        stack[stack.length - 1].children.push(node);
        if (!self) stack.push(node);
    }
    return root;
}
const num = (n, k) => +n.attrs[k] || 0;
const box = (n) => ({ x: num(n, 'x'), y: num(n, 'y'), w: num(n, 'width'), h: num(n, 'height') });
// the view of a frame: the views of its size (else of its orientation); among several, the one whose frameName
// pattern matches the frame's name, else the one marked default, else the first
function viewOf(name, w, h) {
    let c = VIEWS.filter(([, v]) => Math.abs(w - v.width) < 1 && Math.abs(h - v.height) < 1);
    if (!c.length) c = VIEWS.filter(([, v]) => v.height > v.width === h > w);
    if (!c.length) c = VIEWS;
    const named = c.filter(([, v]) => v.frameName && new RegExp(v.frameName, 'i').test(name));
    if (named.length) return named[0][0];
    const plain = c.filter(([, v]) => !v.frameName);
    return ((plain.find(([, v]) => v.default) || plain[0] || c.find(([, v]) => v.default) || c[0]) || [])[0];
}

// Children of a frame are usually relative to it, but children of groups (and of some frames) are in their
// parent's space: the children must fit inside the node in one of the two readings.
function childrenRelative(node) {
    const b = box(node);
    const kids = node.children.filter((c) => c.attrs.hidden !== 'true').map(box);
    if (!kids.length || (Math.abs(b.x) < 1 && Math.abs(b.y) < 1)) return true;
    const fits = (dx, dy) => kids.every((k) => k.x - dx >= -2 && k.y - dy >= -2 && k.x - dx + k.w <= b.w + 2 && k.y - dy + k.h <= b.h + 2);
    const rel = fits(0, 0);
    const par = fits(b.x, b.y);
    if (rel !== par) return rel;
    return node.tag !== 'group';
}

function elementsOf(frame) {
    const out = [];
    const fw = num(frame, 'width'), fh = num(frame, 'height');
    const walk = (node, ox, oy, depth, trail) => {
        for (const c of node.children) {
            if (c.attrs.hidden === 'true') continue;
            const b = box(c);
            const ax = ox + b.x, ay = oy + b.y;
            const name = c.attrs.name || c.tag;
            const p = trail.concat(name);
            const tooSmall = b.w < 12 || b.h < 12;
            const tooBig = b.w * b.h > 0.6 * fw * fh;
            const outside = ax + b.w <= 0 || ay + b.h <= 0 || ax >= fw || ay >= fh;
            if (!tooSmall && !tooBig && !outside) out.push({ id: c.attrs.id, name, type: c.tag, path: p.join(' / '), depth, x: ax, y: ay, w: b.w, h: b.h });
            if (depth < 5 && c.children.length) {
                const rel = childrenRelative(c);
                walk(c, rel ? ax : ox, rel ? ay : oy, depth + 1, p);
            }
        }
    };
    walk(frame, 0, 0, 1, []);
    // an element covering the same box as an earlier, shallower one adds nothing: keep the outer one
    const kept = [];
    for (const e of out) if (!kept.some((k) => Math.abs(k.x - e.x) < 2 && Math.abs(k.y - e.y) < 2 && Math.abs(k.w - e.w) < 2 && Math.abs(k.h - e.h) < 2)) kept.push(e);
    return kept;
}

const data = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^﻿/, '')) : { frames: [] };
for (const file of inputs) {
    const root = parse(fs.readFileSync(file, 'utf8'));
    const frame = root.children.find((n) => n.tag === 'frame' || n.tag === 'instance' || n.tag === 'section');
    if (!frame) {
        console.error(`${file}: no frame in the metadata`);
        continue;
    }
    const b = box(frame);
    const name = (frame.attrs.name || '').trim();
    const entry = { id: frame.attrs.id, name, x: 0, y: 0, w: b.w, h: b.h, view: viewOf(name, b.w, b.h), elements: elementsOf(frame), added: new Date().toISOString() };
    const png = path.join(path.dirname(outFile), 'frames', entry.id.replace(':', '-') + '.png');
    data.frames = data.frames.filter((f) => f.id !== entry.id).concat(entry);
    console.log(`${entry.id} "${name}" ${b.w}x${b.h} view ${entry.view}, ${entry.elements.length} layers${isStage(b.w, b.h) ? '' : '  WARN: not stage-sized'}${fs.existsSync(png) ? '' : `  WARN: no ${png}`}`);
}
fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(data, null, 1));
