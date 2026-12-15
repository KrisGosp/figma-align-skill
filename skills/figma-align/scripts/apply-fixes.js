// Writes the edits of a fixplan.json into the layout sources, records each change in a ledger, and reverts changes
// from that ledger. Source format (config source.style "decorator"): a class property whose layout holder is
// declared by a decorator taking an object of buckets, e.g. @Layout({ base: {...}, portrait: {...} }),
// optionally overridden by a modify decorator and a priority decorator (names in source.decorators).
// The class is found by the holder's class chain and property name; files under source.readOnly are never written.
// Usage: node apply-fixes.js <fixplan.json> --ledger <ledger.json> [--ids e1,e2] [--dry] [--iteration N] [--wait-port 9600]
//        node apply-fixes.js --revert <ledger.json> [--ids L1,L2] [--wait-port 9600]
// --wait-port: read the dev server's compilation hash first, write, then wait until the rebuild has finished
// (exit 2 when it reports errors). A value that is not what the plan expected in the source is never written.
'use strict';
const fs = require('fs');
const path = require('path');
const { currentHash, waitRebuild } = require('./lib/devserver');

const { loadConfig, readJSON } = require('./lib/config');

const argv = process.argv.slice(2);
const opt = (k) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : null);
const ids = opt('--ids') ? opt('--ids').split(',') : null;
const dry = argv.includes('--dry');
const waitPort = opt('--wait-port');
const firstPath = opt('--locate') || opt('--revert') || argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--'))) || opt('--ledger');
const CFG = loadConfig(firstPath);
const REPO = CFG.root;
const SRC = CFG.source;
if (!SRC.fix && !argv.includes('--revert') && !argv.includes('--locate')) {
    console.error('source.fix is false in the config (report-only project): no edits are written');
    process.exit(0);
}
if (SRC.style !== 'decorator') throw new Error(`source.style "${SRC.style}" is not supported (supported: decorator)`);
if (!SRC.decorators || !SRC.decorators.default) throw new Error('source.decorators.default (the decorator that declares a holder) is missing in the config');
const DECO = SRC.decorators;
const DECO_NAMES = [DECO.default, DECO.modify, DECO.priority, DECO.override].filter(Boolean);
const EXCLUDE = new RegExp(`^(${SRC.exclude})$`);
const EXT = new RegExp(`(${SRC.extensions.map((e) => e.replace('.', '\\.')).join('|')})$`);
const readOnly = (f) => SRC.readOnly.some((r) => path.relative(path.resolve(REPO, r), f).split(/[\\/]/)[0] !== '..' && !path.isAbsolute(path.relative(path.resolve(REPO, r), f)));

// ---------- a small forward scanner for TypeScript source (strings, comments, brackets)
function skipNoise(t, i) {
    for (;;) {
        while (i < t.length && /\s/.test(t[i])) i++;
        if (t.startsWith('//', i)) i = t.indexOf('\n', i) < 0 ? t.length : t.indexOf('\n', i);
        else if (t.startsWith('/*', i)) i = t.indexOf('*/', i) + 2;
        else return i;
    }
}
function skipString(t, i) {
    const q = t[i];
    for (i++; i < t.length; i++) {
        if (t[i] === '\\') i++;
        else if (t[i] === q) return i + 1;
    }
    return i;
}
// index of the bracket closing the one at `open`
function matchClose(t, open) {
    const stack = [];
    const pairs = { '(': ')', '[': ']', '{': '}' };
    for (let i = open; i < t.length; i++) {
        const c = t[i];
        if (c === '"' || c === "'" || c === '`') {
            i = skipString(t, i) - 1;
        } else if (t.startsWith('//', i) || t.startsWith('/*', i)) {
            i = skipNoise(t, i) - 1;
        } else if (pairs[c]) stack.push(pairs[c]);
        else if (c === ')' || c === ']' || c === '}') {
            if (stack.pop() !== c) throw new Error(`unbalanced ${c} at ${i}`);
            if (!stack.length) return i;
        }
    }
    throw new Error('unclosed bracket');
}
// the top-level properties of the object literal opening at `open`: [{ name, keyStart, valueStart, valueEnd }]
function objectProps(t, open) {
    const close = matchClose(t, open);
    const props = [];
    let i = open + 1;
    while (i < close) {
        i = skipNoise(t, i);
        if (t[i] === ',') {
            i++;
            continue;
        }
        if (i >= close) break;
        const keyStart = i;
        let name;
        if (t[i] === '"' || t[i] === "'") {
            const e = skipString(t, i);
            name = t.slice(i + 1, e - 1);
            i = e;
        } else {
            const m = /^\[?[\w$.]+\]?/.exec(t.slice(i, i + 200));
            name = m ? m[0] : '';
            i += name.length || 1;
        }
        i = skipNoise(t, i);
        if (t[i] !== ':') {
            // spread or shorthand: skip to the next comma at this depth
            while (i < close && t[i] !== ',') i = /[({[]/.test(t[i]) ? matchClose(t, i) + 1 : /['"`]/.test(t[i]) ? skipString(t, i) : i + 1;
            continue;
        }
        const valueStart = skipNoise(t, i + 1);
        let j = valueStart;
        while (j < close && t[j] !== ',') {
            if (/[({[]/.test(t[j])) j = matchClose(t, j) + 1;
            else if (/['"`]/.test(t[j])) j = skipString(t, j);
            else if (t.startsWith('//', j) || t.startsWith('/*', j)) j = skipNoise(t, j);
            else j++;
        }
        let valueEnd = j;
        while (/\s/.test(t[valueEnd - 1])) valueEnd--;
        props.push({ name, keyStart, valueStart, valueEnd });
        i = j;
    }
    return props;
}

// decorator stacks: prop -> [{ name, start, end, arg }]  (arg = index of the first argument's '{' or '[')
function decoratorsByProp(t) {
    const out = {};
    const re = new RegExp(`@(${DECO_NAMES.join('|')})\\b`, 'g');
    let m;
    let stack = [];
    while ((m = re.exec(t))) {
        let i = m.index + m[0].length;
        i = skipNoise(t, i);
        if (t[i] === '<') {
            let depth = 0;
            for (; i < t.length; i++) {
                if (t[i] === '<') depth++;
                else if (t[i] === '>' && t[i - 1] !== '=' && --depth === 0) break;
            }
            i = skipNoise(t, i + 1);
        }
        if (t[i] !== '(') continue;
        const close = matchClose(t, i);
        const arg = skipNoise(t, i + 1);
        stack.push({ name: m[1], start: m.index, end: close + 1, arg });
        re.lastIndex = close + 1;
        const next = skipNoise(t, close + 1);
        if (t[next] === '@') continue;
        const pm = /^(?:(?:public|protected|private|readonly|declare|static|override)\s+)*([A-Za-z_$][\w$]*)\s*[!?]?\s*:/.exec(t.slice(next, next + 300));
        if (pm) (out[pm[1]] = out[pm[1]] || []).push(...stack);
        stack = [];
    }
    return out;
}

// ---------- finding the source of a configuration class
let tsFiles = null;
function allTs() {
    if (tsFiles) return tsFiles;
    tsFiles = [];
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (e.isDirectory()) {
                if (!EXCLUDE.test(e.name)) walk(path.join(d, e.name));
            } else if (EXT.test(e.name) && !/\.d\.ts$/.test(e.name)) tsFiles.push(path.join(d, e.name));
        }
    };
    for (const r of SRC.roots) if (fs.existsSync(path.resolve(REPO, r))) walk(path.resolve(REPO, r));
    return tsFiles;
}
function findSource(chain, prop) {
    // anonymous classes (a class a factory function returns) name nothing: the named classes of the chain find the file
    const anon = new RegExp((CFG.layout && CFG.layout.anonymousClass) || '^$');
    const names = chain.filter((n) => n && !anon.test(n));
    if (!names.length) return [];
    const re = new RegExp(`class\\s+(${names.map((n) => n.replace(/[$]/g, '\\$')).join('|')})\\b`);
    const hits = [];
    for (const f of allTs()) {
        const t = fs.readFileSync(f, 'utf8');
        if (!re.test(t)) continue;
        const decos = decoratorsByProp(t)[prop];
        if (decos && decos.length) hits.push({ file: f, decos });
    }
    return hits;
}

const fmtNum = (v) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 10000) / 10000));
function indentAt(t, i) {
    const ls = t.lastIndexOf('\n', i) + 1;
    return /^[ \t]*/.exec(t.slice(ls))[0];
}
// add `key: value` to the object literal opening at `open`
function insertProp(t, open, key, valueText, eol) {
    const close = matchClose(t, open);
    const props = objectProps(t, open);
    const inner = t.slice(open + 1, close);
    if (!inner.includes('\n')) {
        const body = inner.trim().replace(/,\s*$/, '');
        return t.slice(0, open) + `{ ${body ? body + ', ' : ''}${key}: ${valueText} }` + t.slice(close + 1);
    }
    const ind = props.length ? indentAt(t, props[0].keyStart) : indentAt(t, open) + '    ';
    if (!props.length) return t.slice(0, open + 1) + `${eol}${ind}${key}: ${valueText},` + t.slice(open + 1);
    const last = props[props.length - 1];
    let at = last.valueEnd;
    const after = skipNoise(t, at);
    const hasComma = t[after] === ',';
    if (hasComma) at = after + 1;
    return t.slice(0, at) + (hasComma ? '' : ',') + `${eol}${ind}${key}: ${valueText},` + t.slice(at);
}
function setKey(t, objOpen, key, value, from, eol) {
    const p = objectProps(t, objOpen).find((x) => x.name === key);
    if (!p) return insertProp(t, objOpen, key, fmtNum(value), eol);
    const old = t.slice(p.valueStart, p.valueEnd).trim();
    if (!/^-?\d+(\.\d+)?$/.test(old)) throw new Error(`${key} is "${old}" in the source, not a number`);
    if (from !== undefined && Math.abs(Number(old) - from) > 1e-6) throw new Error(`${key} is ${old} in the source, the plan expected ${from} (stale plan?)`);
    return t.slice(0, p.valueStart) + fmtNum(value) + t.slice(p.valueEnd);
}

// the '{' of an object value: an object literal, or the argument of new X({ ... }) (a TextStyle); -1 otherwise
function objStart(t, i) {
    if (t[i] === '{') return i;
    const m = /^new\s+[\w$.]+\s*\(\s*/.exec(t.slice(i, i + 200));
    return m && t[i + m[0].length] === '{' ? i + m[0].length : -1;
}
// set a dotted key (textStyle.fontSize) in the object opening at objOpen; a missing first part is added as a copy
// of `fallback` (the same property's text from another bucket) with the value set in it
function setPath(t, objOpen, keys, value, from, eol, fallback) {
    if (keys.length === 1) return setKey(t, objOpen, keys[0], value, from, eol);
    const p = objectProps(t, objOpen).find((x) => x.name === keys[0]);
    if (p) {
        const inner = objStart(t, p.valueStart);
        if (inner < 0) throw new Error(`${keys[0]} is not an object literal or new X({ ... })`);
        return setPath(t, inner, keys.slice(1), value, from, eol, null);
    }
    if (!fallback) throw new Error(`no ${keys[0]} to set ${keys.join('.')} in, and nothing to copy it from`);
    const copy = setPath(fallback, objStart(fallback, 0), keys.slice(1), value, undefined, eol, null);
    return insertProp(t, objOpen, keys[0], copy, eol);
}
// the text of property `key` in bucket `bucketName` of the object opening at objOpen
function propText(t, objOpen, bucketName, key) {
    const b = objectProps(t, objOpen).find((p) => p.name === bucketName);
    const bo = b ? objStart(t, b.valueStart) : -1;
    const p = bo >= 0 ? objectProps(t, bo).find((x) => x.name === key) : null;
    return p ? t.slice(p.valueStart, p.valueEnd) : null;
}

// apply one op to the decorator block text; returns the new block text
// the bucket object of the override decorator that holds op's old value: any top-level object literal among its
// arguments (the condition comes first, the buckets after) whose op.bucket has op.key = op.from
function overrideObject(block, decos, op) {
    const keys = op.key.split('.');
    for (const d of decos.filter((x) => x.name === DECO.override)) {
        const close = d.end - 1;
        for (let i = d.arg; i < close; ) {
            const c = block[i];
            if (c === '"' || c === "'" || c === '`') i = skipString(block, i);
            else if (c === '(' || c === '[') i = matchClose(block, i) + 1;
            else if (c === '{') {
                const text = keys.length > 1 ? (propText(block, i, op.bucket, keys[0]) !== null ? 'nested' : null) : propText(block, i, op.bucket, op.key);
                if (text !== null && (keys.length > 1 || Number(text) === op.from)) return i;
                i = matchClose(block, i) + 1;
            } else i++;
        }
    }
    throw new Error(`no @${DECO.override} holds ${op.bucket}.${op.key} = ${op.from}`);
}

function applyOp(block, decos, op, eol) {
    if (op.override) {
        if (!DECO.override) throw new Error('the plan edits an override, but source.decorators.override is not set');
        const objOpen = overrideObject(block, decos, op);
        const keys = op.key.split('.');
        const bucket = objectProps(block, objOpen).find((p) => p.name === op.bucket);
        return setPath(block, bucket.valueStart, keys, op.to, op.from, eol, null);
    }
    let target = decos.find((d) => (op.priority ? d.name === DECO.priority : d.name === DECO.modify)) || decos.find((d) => !op.priority && d.name === DECO.default);
    if (!target) throw new Error(op.priority ? `no @${DECO.priority} for ${op.priority}` : `no @${DECO_NAMES.filter((n) => n !== DECO.priority).join(' / @')}`);
    // positions are relative to the block
    let objOpen = target.arg;
    if (op.priority) {
        if (block[objOpen] !== '[') throw new Error(`@${DECO.priority} argument is not an array`);
        const close = matchClose(block, objOpen);
        let found = null;
        for (let i = skipNoise(block, objOpen + 1); i < close; ) {
            if (block[i] === '{') {
                const e = matchClose(block, i);
                if (block.slice(i, e).includes(op.priority)) {
                    const v = objectProps(block, i).find((p) => p.name === 'value');
                    if (v) found = v.valueStart;
                }
                i = skipNoise(block, e + 1);
            } else i++;
        }
        if (found === null) throw new Error(`no ${DECO.priority} entry for ${op.priority}`);
        objOpen = found;
    }
    if (block[objOpen] !== '{') throw new Error('the decorator argument is not an object literal');
    const keys = op.key.split('.');
    const fallback = keys.length > 1 && op.propFrom ? propText(block, objOpen, op.propFrom, keys[0]) : null;
    const bucket = objectProps(block, objOpen).find((p) => p.name === op.bucket);
    if (bucket) {
        if (block[bucket.valueStart] !== '{') throw new Error(`${op.bucket} is not an object literal`);
        return setPath(block, bucket.valueStart, keys, op.to, op.from, eol, fallback);
    }
    // a new bucket: { key: value }, or a copy of another bucket with the key set
    let text = `{ ${op.key}: ${fmtNum(op.to)} }`;
    if (op.copyFrom) {
        const from = objectProps(block, objOpen).find((p) => p.name === op.copyFrom);
        if (!from) throw new Error(`no ${op.copyFrom} bucket to copy`);
        const copy = block.slice(from.valueStart, from.valueEnd);
        text = setPath(copy, 0, keys, op.to, undefined, eol, fallback);
    } else if (keys.length > 1) {
        // a nested key in a new bucket: { textStyle: <copy with the value set> }, laid out like the other buckets
        if (!fallback) throw new Error(`no ${keys[0]} in ${op.propFrom || 'any bucket'} to copy into the new ${op.bucket} bucket`);
        const inner = setPath(fallback, objStart(fallback, 0), keys.slice(1), op.to, undefined, eol, null);
        const first = objectProps(block, objOpen)[0];
        const ind = first ? indentAt(block, first.keyStart) : '';
        text = `{${eol}${ind}    ${keys[0]}: ${inner},${eol}${ind}}`;
    }
    return insertProp(block, objOpen, op.bucket, text, eol);
}

// a decorator stack is replaced as one block: its text before and after is what the ledger keeps
function stackSpan(decos) {
    return { start: Math.min(...decos.map((d) => d.start)), end: Math.max(...decos.map((d) => d.end)) };
}

function showDiff(file, before, after) {
    const a = before.split(/\r?\n/), b = after.split(/\r?\n/);
    let s = 0;
    while (s < a.length && a[s] === b[s]) s++;
    let ea = a.length - 1, eb = b.length - 1;
    while (ea >= s && eb >= s && a[ea] === b[eb]) {
        ea--;
        eb--;
    }
    console.log(`  ${path.relative(REPO, file)}`);
    for (let i = s; i <= ea; i++) console.log(`    - ${a[i]}`);
    for (let i = s; i <= eb; i++) console.log(`    + ${b[i]}`);
}

async function main() {
    if (opt('--locate')) {
        // doctor: for every holder a capture's dump describes, the source files that declare it (want exactly 1)
        const dump = readJSON(opt('--locate'));
        const out = [];
        for (const [id, e] of Object.entries(dump.dpos || {}).slice(0, Number(opt('--max') || 40))) {
            const hits = findSource(e.chain || [], e.prop);
            out.push({ id, files: hits.map((h) => path.relative(REPO, h.file).replace(/\\/g, '/')), decorators: hits.length ? hits[0].decos.map((d) => d.name) : [] });
        }
        console.log(JSON.stringify(out));
        return;
    }
    const revert = opt('--revert');
    const ledgerFile = revert || opt('--ledger');
    if (!ledgerFile && !dry) throw new Error('--ledger <file> is required (or --dry)');
    const ledger = ledgerFile && fs.existsSync(ledgerFile) ? readJSON(ledgerFile) : { edits: [] };
    const since = waitPort && !dry ? (await currentHash(Number(waitPort), 15000, CFG.devServer.rebuild)).hash : null;
    let changed = 0;
    if (revert) {
        const list = ledger.edits.filter((e) => e.status === 'applied' && (!ids || ids.includes(e.id))).reverse();
        for (const e of list) {
            const t = fs.readFileSync(e.file, 'utf8');
            const at = t.indexOf(e.after);
            if (at < 0 || t.indexOf(e.after, at + 1) >= 0) {
                console.log(`${e.id}: CANNOT REVERT, the changed block is not in ${e.file} exactly once (edited since?)`);
                continue;
            }
            const nt = t.slice(0, at) + e.before + t.slice(at + e.after.length);
            fs.writeFileSync(e.file, nt);
            e.status = 'reverted';
            e.revertedAt = new Date().toISOString();
            console.log(`${e.id} reverted (${e.dpo} ${e.bucket}.${e.key} back to ${e.from === undefined ? '(none)' : e.from})`);
            showDiff(e.file, t, nt);
            changed++;
        }
    } else {
        const planFile = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--')));
        const plan = readJSON(planFile);
        for (const ed of plan.edits.filter((x) => !ids || ids.includes(x.id))) {
            const src = findSource(ed.chain, ed.prop);
            if (src.length !== 1) {
                console.log(`${ed.id} ${ed.dpo}: SKIPPED, ${src.length ? 'several sources declare it: ' + src.map((s) => path.relative(REPO, s.file)).join(', ') : 'no source declares it'}`);
                continue;
            }
            const file = src[0].file;
            if (readOnly(file)) {
                console.log(`${ed.id} ${ed.dpo}: SKIPPED, ${path.relative(REPO, file)} is read-only in the config (source.readOnly)`);
                continue;
            }
            let t = fs.readFileSync(file, 'utf8');
            const eol = t.includes('\r\n') ? '\r\n' : '\n';
            const original = t;
            const ledgerLength = ledger.edits.length;
            try {
                for (const op of ed.ops) {
                    const decos = decoratorsByProp(t)[ed.prop];
                    const span = stackSpan(decos);
                    const block = t.slice(span.start, span.end);
                    const rel = decos.map((d) => ({ ...d, start: d.start - span.start, end: d.end - span.start, arg: d.arg - span.start }));
                    const nb = applyOp(block, rel, op, eol);
                    t = t.slice(0, span.start) + nb + t.slice(span.end);
                    ledger.edits.push({ id: `L${ledger.edits.length + 1}`, editId: ed.id, iteration: Number(opt('--iteration') || 0), dpo: ed.dpo, key: op.key, bucket: op.bucket, from: op.from, to: op.to, priority: op.priority || null, override: op.override || null, file, before: block, after: nb, expect: ed.expect, run: plan.run, objects: [...new Set((ed.because || []).map((b) => `${b.view}|${b.path}`))], at: new Date().toISOString(), status: dry ? 'dry' : 'applied' });
                }
            } catch (err) {
                console.log(`${ed.id} ${ed.dpo}: SKIPPED, ${err.message}`);
                ledger.edits.length = ledgerLength;
                continue;
            }
            console.log(`${ed.id} ${ed.dpo}: ${ed.ops.map((o) => `${o.bucket}.${o.key} ${o.from === undefined ? '(new)' : o.from} -> ${o.to}`).join(', ')}${dry ? ' (dry run)' : ''}`);
            showDiff(file, original, t);
            if (!dry) {
                fs.writeFileSync(file, t);
                changed++;
            }
        }
    }
    if (ledgerFile && !dry) fs.writeFileSync(ledgerFile, JSON.stringify(ledger, null, 1));
    if (since && changed) {
        process.stdout.write(`waiting for the rebuild on port ${waitPort} ... `);
        const r = await waitRebuild(Number(waitPort), since, 300000, CFG.devServer.rebuild);
        console.log(`${r.status} (${r.hash})`);
        if (r.status === 'errors') {
            for (const e of r.errors.slice(0, 5)) console.log('  ' + e.split('\n').slice(0, 6).join('\n  '));
            process.exit(2);
        }
    }
}
main().catch((e) => {
    console.error(e.message);
    process.exit(1);
});
