// Compares one game capture with one reference image (a Figma frame, or another capture for the self-test) and
// measures every offset by normalized cross-correlation (grey + gradient, sub-pixel).
//   A. reference layers -> game: every visible Figma layer of the frame (frames.json) is searched in the game.
//   B. game objects -> reference: every visible PIXI object of the dump is searched in the reference; this names
//      the object to fix and carries its configuration links (cfg) and probe effects (pr) from the dump.
// Usage: node align.js --figma <ref.png> --game <cap.png> --dump <cap.json> --out <dir> --tag <name>
//                      [--frame-json <frames.json> --frame-id <id>] [--radius 90] [--ignore <regex>] [--values <regex>]
//                      [--accepted <accepted.json> --view <view> --state <state>]
// All offsets are game minus reference: dx > 0 = the game is to the right, dy > 0 = lower.
'use strict';
const fs = require('fs');
const path = require('path');
const im = require('./lib/imaging');
const { locate, measureScale, phaseShift, verdict, iou } = require('./lib/ncc');
const SIZE_SIDE = 30;
const SIZE_GAIN = 0.05;

const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));

function align(o) {
    fs.mkdirSync(o.out, { recursive: true });
    const ref = im.readPNG(o.figma);
    let game = im.readPNG(o.game);
    const warnings = [];
    if (game.w !== ref.w || game.h !== ref.h) {
        warnings.push(`game ${game.w}x${game.h} != reference ${ref.w}x${ref.h}: the game is resized (the capture is not at the stage size)`);
        game = im.resize(game, ref.w, ref.h);
    }
    const W = ref.w, H = ref.h;
    const frame = o.frameJson ? readJSON(o.frameJson).frames.find((f) => f.id === o.frameId) : null;
    if (o.frameJson && !frame) throw new Error(`frame ${o.frameId} is not in ${o.frameJson}`);
    const dump = o.dump && fs.existsSync(o.dump) ? readJSON(o.dump) : null;
    const radius = o.radius || 90;
    const F = { g: im.gray(ref) }, G = { g: im.gray(game) };
    F.d = im.gradient(F.g, W, H);
    G.d = im.gradient(G.g, W, H);

    const glob = phaseShift(F.d, G.d, W, H);
    let mad = 0;
    for (let i = 0; i < F.g.length; i++) mad += Math.abs(F.g[i] - G.g[i]);
    mad /= F.g.length;

    const pixi = dump && dump.pixi ? dump.pixi : [];
    const dom = dump && dump.dom ? dump.dom : [];
    const reactBoxes = dom.filter((d) => (d.ui !== undefined ? d.ui : d.react) && !d.dev).map((d) => [d.x, d.y, d.w, d.h]);
    const covered = (b) => {
        // share of box b under DOM UI boxes (UI that is not PIXI is out of scope)
        const a = b[2] * b[3];
        if (!a) return 0;
        let c = 0;
        for (const r of reactBoxes) c += Math.max(0, Math.min(b[0] + b[2], r[0] + r[2]) - Math.max(b[0], r[0])) * Math.max(0, Math.min(b[1] + b[3], r[1] + r[3]) - Math.max(b[1], r[1]));
        return Math.min(1, c / a);
    };
    // the plan's ignore: elements that can never match the design (live values, random art), decided up front. Tested
    // on game paths (+ texture) and Figma layer paths, case-insensitive; an ignored element is never measured or cropped
    const ignoreRe = o.ignore ? new RegExp(o.ignore, 'i') : null;
    const ignored = { figma: [], game: [] };
    // reviewed false positives (accepted.json) of this screen and view: still measured, but kept out of the images
    const acceptedRules = (o.accepted && fs.existsSync(o.accepted) ? readJSON(o.accepted) : []).filter((a) => (!a.views || !o.view || a.views.includes(o.view)) && (!a.states || !o.state || a.states.includes(o.state)));
    const acceptedFor = (p) => acceptedRules.find((a) => new RegExp(a.match).test(p || ''));
    // a spine covering the whole screen (a splash) hides everything drawn before it: those are not compared
    const coversScreen = (p) => Math.max(0, Math.min(p.x + p.w, W) - Math.max(p.x, 0)) * Math.max(0, Math.min(p.y + p.h, H) - Math.max(p.y, 0)) >= 0.9 * W * H;
    const occluder = Math.max(-1, ...pixi.filter((p) => p.spine && p.d > 0 && coversScreen(p) && !/background/i.test((p.path || '') + (p.spine || ''))).map((p) => p.i));
    // values that come from the server or the session (amounts, counters, clocks, currency codes) differ from the
    // design unless the plan sets the design's sample values (texts), so they are not matched as images
    const VALUE_RE = new RegExp(o.values || '^[\\s\\d.,:%x×+\\-–/]*\\d[\\s\\d.,:%x×+\\-–/]*$|^[A-Z](\\n?[A-Z]){2}$|^[\\s.,:]*$');
    // an empty text draws nothing: it is not a value (an empty button label made its button look like a value holder)
    const isValue = (p) => typeof p.text === 'string' && p.text.trim() !== '' && VALUE_RE.test(p.text.trim()) && !p.fixed;
    const FIGMA_VALUE = /number|amount|counter|value|balance|^\s*[\d_.,x×+]+\s*$/i;
    const leafOf = (p) => p.kids === 0 || typeof p.text === 'string' || !!p.spine;
    const isNamed = (p) => {
        const last = (p.path || '').split('/').pop();
        return !!last && last !== p.cls;
    };

    // ---------- A: reference layers -> game
    const resA = [];
    const pixiLeaves = pixi.filter((p) => p.i >= occluder && leafOf(p));
    if (frame) {
        for (const e of frame.elements) {
            if (ignoreRe && ignoreRe.test(e.path || e.name)) {
                ignored.figma.push(e.path || e.name);
                continue;
            }
            if ([e.name].concat((e.path || '').split(' / ').slice(-2)).some((s) => FIGMA_VALUE.test(s))) continue;
            if (covered([e.x, e.y, e.w, e.h]) > 0.5) continue;
            const r = locate(F, G, W, H, e.x, e.y, e.w, e.h, radius);
            const item = { name: e.name, path: e.path, type: e.type, x: e.x, y: e.y, w: e.w, h: e.h, ...r };
            item.verdict = verdict(r);
            if (r.dx !== undefined && pixiLeaves.length) {
                const fb = [e.x + r.dx, e.y + r.dy, e.w * r.scale, e.h * r.scale];
                let best = 0, bp = null;
                for (const p of pixiLeaves) {
                    const v = iou(fb, [p.x, p.y, p.w, p.h]);
                    if (v > best) [best, bp] = [v, p];
                }
                if (bp) Object.assign(item, { gameObj: bp.path, gameI: bp.i, gameIoU: Math.round(best * 100) / 100 });
            }
            resA.push(item);
        }
    }

    // ---------- B: game objects -> reference
    const resB = [];
    const values = [];
    if (dump) {
        const valueBoxes = pixi.filter(isValue).map((p) => [p.x, p.y, p.w, p.h]);
        const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1.5);
        const cand = [];
        for (const p of pixi) {
            if (p.a < 0.3 || p.w < 14 || p.h < 14 || p.w * p.h > 0.45 * W * H || p.i < occluder) continue;
            const box = [p.x, p.y, p.w, p.h];
            if (covered(box) > 0.5) continue;
            if (ignoreRe && (ignoreRe.test(p.path || '') || (p.tex && ignoreRe.test(p.tex)))) {
                ignored.game.push(p.path);
                continue;
            }
            if (isValue(p)) {
                values.push(p);
                continue;
            }
            if (valueBoxes.some((vb) => same(vb, box))) continue;
            // a container around a value changes with the value
            if (valueBoxes.some((vb) => box[0] <= vb[0] + vb[2] / 2 && vb[0] + vb[2] / 2 <= box[0] + box[2] && box[1] <= vb[1] + vb[3] / 2 && vb[1] + vb[3] / 2 <= box[1] + box[3])) continue;
            // containers only when named and button-sized: big groups mix too many things to give one offset
            if (!leafOf(p) && (!isNamed(p) || box[2] * box[3] > 0.04 * W * H)) continue;
            cand.push(p);
        }
        // the same box twice (a container and its only child): keep the outer one
        const uniq = [];
        for (const c of cand.sort((a, b) => b.w * b.h - a.w * a.h)) {
            if (!uniq.some((u) => Math.abs(u.x - c.x) < 1.5 && Math.abs(u.y - c.y) < 1.5 && Math.abs(u.w - c.w) < 1.5 && Math.abs(u.h - c.h) < 1.5)) uniq.push(c);
        }
        for (const c of uniq.slice(0, o.maxObjects || 250)) {
            let r = locate(G, F, W, H, c.x, c.y, c.w, c.h, radius, { noScale: true });
            // the size, measured precisely (exact resampling, 0.5% steps), also when the 1:1 match failed (a
            // size difference is what breaks it); trusted only on objects at least
            // SIZE_SIDE px on their short side whose match clearly improves at that size: on smaller art and
            // weaker gains the measurement is noise (calibrated: noise gain <= 0.035, a real 2% change ~0.12)
            if (!r.skip && Math.min(c.w, c.h) >= SIZE_SIDE) {
                const m = measureScale(G, F, W, H, c.x, c.y, c.w, c.h, r);
                if (m && m.gain >= SIZE_GAIN && m.peak >= 0.8 && Math.abs(1 / m.s - 1) >= 0.015) r = { ...r, dx: m.dx, dy: m.dy, score: m.peak, scale: m.s, sizeGain: m.gain };
            }
            // game -> reference: the object at (x, y) is found at (x + dx, y + dy) in the reference, so the game is
            // off by (-dx, -dy) and its size by 1 / scale
            if (r.dx !== undefined) r = { ...r, dx: Math.round(-r.dx * 10) / 10, dy: Math.round(-r.dy * 10) / 10, scale: Math.round((1 / r.scale) * 1000) / 1000 };
            const item = { i: c.i, p: c.p, path: c.path, cls: c.cls, tex: c.tex, text: c.text, spine: c.spine, x: c.x, y: c.y, w: c.w, h: c.h, lx: c.lx, ly: c.ly, ps: c.ps, anc: c.anc, rot: c.rot, owner: c.owner, cfg: c.cfg, pr: c.pr, sz: c.sz, sc: c.sc, fs: c.fs, ...r };
            item.verdict = verdict(r);
            if (r.dx !== undefined && frame) {
                const fb = [c.x - r.dx, c.y - r.dy, c.w / r.scale, c.h / r.scale];
                let best = 0, be = null;
                for (const e of frame.elements) {
                    const v = iou(fb, [e.x, e.y, e.w, e.h]);
                    if (v > best) [best, be] = [v, e];
                }
                if (be) Object.assign(item, { figmaEl: be.path, figmaIoU: Math.round(best * 100) / 100 });
            }
            resB.push(item);
        }
    }

    // ---------- flagged items, most severe first; an A item is dropped when its game object is already flagged by B
    const COL = { off: [255, 40, 40], minor: [255, 200, 0], 'not found': [200, 0, 255] };
    const flagged = [];
    for (const [src, items] of [['B', resB], ['A', resA]]) {
        for (const it of items) {
            if (!COL[it.verdict]) continue;
            if (src === 'A' && it.verdict !== 'not found' && resB.some((b) => (b.verdict === 'off' || b.verdict === 'minor') && b.i === it.gameI)) continue;
            const acc = acceptedFor(it.path || it.name);
            if (acc) Object.assign(it, { accepted: acc.reason || acc.note || 'accepted' }, acc.kind ? { kind: acc.kind } : {});
            flagged.push([src, it]);
        }
    }
    const rank = (v) => (v === 'off' ? 0 : v === 'minor' ? 1 : 2);
    // accepted items last: they keep their place in the results (fixplan / before-after list them apart) but get no
    // mark and no crop
    flagged.sort((a, b) => !!a[1].accepted - !!b[1].accepted || rank(a[1].verdict) - rank(b[1].verdict) || b[1].w * b[1].h - a[1].w * a[1].h);
    const review = flagged.filter(([, it]) => !it.accepted);

    // ---------- images
    const base = path.join(o.out, o.tag);
    const marks = im.blend(ref, game, 0.65);
    review.slice(0, 60).forEach(([src, it], n) => {
        it.mark = n + 1;
        const c = COL[it.verdict];
        if (src === 'B' && it.dx !== undefined) {
            const fx = it.x - it.dx, fy = it.y - it.dy;
            im.drawRect(marks, fx, fy, fx + it.w / it.scale, fy + it.h / it.scale, [0, 255, 255], 1);
            im.drawRect(marks, it.x, it.y, it.x + it.w, it.y + it.h, c, 2);
            im.drawLine(marks, fx + it.w / 2, fy + it.h / 2, it.x + it.w / 2, it.y + it.h / 2, c, 2);
        } else if (src === 'A' && it.dx !== undefined && it.verdict !== 'not found') {
            im.drawRect(marks, it.x, it.y, it.x + it.w, it.y + it.h, [0, 255, 255], 1);
            const gx = it.x + it.dx, gy = it.y + it.dy;
            im.drawRect(marks, gx, gy, gx + it.w * it.scale, gy + it.h * it.scale, c, 2);
        } else {
            im.drawRect(marks, it.x, it.y, it.x + it.w, it.y + it.h, c, 2);
        }
        im.drawText(marks, it.x + 3, it.y + 3, String(it.mark), c, 2);
    });
    im.writePNG(base + '_marks.png', marks);
    // the clean proof image: the reference at 100% with the game at 50% on top, nothing drawn
    im.writePNG(base + '_overlay.png', im.blend(ref, game, 0.5));
    im.writePNG(base + '_diff.png', im.diffImage(ref, game));
    const side = im.newImage(Math.round(W / 2) * 2 + 10, Math.round(H / 2), [40, 40, 40]);
    im.paste(side, im.resize(ref, Math.round(W / 2), Math.round(H / 2)), 0, 0);
    im.paste(side, im.resize(game, Math.round(W / 2), Math.round(H / 2)), Math.round(W / 2) + 10, 0);
    im.drawText(side, 6, 6, o.frameJson ? 'FIGMA' : 'REFERENCE', [255, 255, 0], 2);
    im.drawText(side, Math.round(W / 2) + 16, 6, 'GAME', [255, 255, 0], 2);
    im.writePNG(base + '_side.png', side);

    // crops of the flagged items: reference | game at the reference place | game where it is
    const rows = [];
    for (const [src, it] of review.slice(0, 24)) {
        const pad = 12;
        let fb, gb;
        if (src === 'B' && it.dx !== undefined) {
            fb = [it.x - it.dx, it.y - it.dy, it.w / it.scale, it.h / it.scale];
            gb = [it.x, it.y, it.w, it.h];
        } else if (it.dx !== undefined && it.verdict !== 'not found') {
            fb = [it.x, it.y, it.w, it.h];
            gb = [it.x + it.dx, it.y + it.dy, it.w * it.scale, it.h * it.scale];
        } else fb = gb = [it.x, it.y, it.w, it.h];
        const bw = Math.max(fb[2], gb[2]) + 2 * pad, bh = Math.max(fb[3], gb[3]) + 2 * pad;
        const k = Math.min(1.5, 300 / Math.max(bw, bh));
        const tiles = [[ref, fb], [game, fb], [game, gb]].map(([img, b]) => {
            const t = im.crop(img, b[0] + b[2] / 2 - bw / 2, b[1] + b[3] / 2 - bh / 2, bw, bh);
            return im.resize(t, t.w * k, t.h * k);
        });
        const where = it.dx !== undefined ? `dx ${fmt(it.dx)} dy ${fmt(it.dy)}${it.scale !== 1 ? ' s ' + it.scale : ''} ` : '';
        rows.push({ label: `#${it.mark} ${it.verdict} ${where}${String(it.path || it.name).slice(-64)}`, color: COL[it.verdict], tiles });
    }
    if (rows.length) im.writePNG(base + '_sheet.png', im.sheetRows(rows, { minWidth: 640 }));

    // the value texts (not matched): reference | game at the same place, to check by eye
    const vrows = [];
    const seen = new Set();
    for (const p of [...values].sort((a, b) => a.y - b.y || a.x - b.x)) {
        const key = [p.x, p.y, p.w, p.h].map(Math.round).join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        const pad = 14;
        const b = [p.x - pad, p.y - pad, p.w + 2 * pad, p.h + 2 * pad];
        const k = Math.min(2, 280 / Math.max(b[2], b[3]));
        const tiles = [ref, game].map((img) => {
            const t = im.crop(img, b[0], b[1], b[2], b[3]);
            return im.resize(t, t.w * k, t.h * k);
        });
        vrows.push({ label: `${String(p.path).slice(-50)} "${p.text}"`, color: [200, 200, 255], tiles });
    }
    if (vrows.length) im.writePNG(base + '_values.png', im.sheetRows(vrows, { minWidth: 560 }));

    const count = (items) => Object.fromEntries(['ok', 'ok (weak)', 'minor', 'off', 'not found', 'ambiguous', 'skip'].map((v) => [v, items.filter((i) => i.verdict === v).length]));
    const pick = (it, keys) => Object.fromEntries(keys.filter((k) => it[k] !== undefined).map((k) => [k, it[k]]));
    // the ignored elements, children folded into their ignored parent
    const fold = (list, sep) => [...new Set(list)].sort((a, b) => a.length - b.length).reduce((out, p) => (out.some((q) => p.startsWith(q + sep)) ? out : out.concat(p)), []);
    const result = {
        tag: o.tag,
        frame: frame ? pick(frame, ['id', 'name', 'section', 'view', 'row']) : { id: 'reference', name: path.basename(o.figma) },
        figma: path.resolve(o.figma),
        game: path.resolve(o.game),
        dump: o.dump ? path.resolve(o.dump) : null,
        warnings,
        global: { dx: glob.dx, dy: glob.dy, peak: Math.round(glob.peak * 1e4) / 1e4, meanAbsDiff: Math.round(mad * 10) / 10 },
        state: dump ? dump.state : null,
        figmaElements: count(resA),
        gameObjects: count(resB),
        ignored: { figma: ignored.figma.length, game: ignored.game.length, figmaLayers: fold(ignored.figma, ' / '), gameObjects: fold(ignored.game, '/') },
        flagged: flagged.map(([src, it]) => ({ mark: it.mark, src: src === 'A' ? 'figma' : 'game', ...pick(it, ['accepted', 'kind', 'verdict', 'dx', 'dy', 'scale', 'score', 'second', 'path', 'name', 'cls', 'tex', 'text', 'gameObj', 'gameI', 'figmaEl', 'x', 'y', 'w', 'h', 'i', 'p', 'lx', 'ly', 'ps', 'anc', 'rot', 'owner', 'cfg', 'pr', 'sz', 'sc', 'fs', 'sizeGain']) })),
        values: values.map((p) => pick(p, ['path', 'text', 'x', 'y', 'w', 'h'])),
        A: resA,
        B: resB,
    };
    fs.writeFileSync(base + '.json', JSON.stringify(result, null, 1));
    return result;
}

const fmt = (v) => (v >= 0 ? '+' : '') + v.toFixed(1);

function printSummary(r) {
    console.log(`${r.tag}: global shift ${r.global.dx},${r.global.dy} (peak ${r.global.peak}), mean diff ${r.global.meanAbsDiff}`);
    for (const w of r.warnings) console.log('  WARN ' + w);
    console.log('  figma elements:', JSON.stringify(r.figmaElements));
    console.log('  game objects:  ', JSON.stringify(r.gameObjects));
    if (r.ignored.figma || r.ignored.game) console.log(`  ignored by the plan: ${r.ignored.figma} figma layers (${r.ignored.figmaLayers.join(', ')}), ${r.ignored.game} game objects (${r.ignored.gameObjects.join(', ')})`);
    const acc = r.flagged.filter((f) => f.accepted).length;
    if (acc) console.log(`  accepted (not in the images): ${acc}`);
    for (const f of r.flagged.filter((f) => !f.accepted).slice(0, 30)) {
        const where = f.dx !== undefined ? `dx ${fmt(f.dx)} dy ${fmt(f.dy)} s ${f.scale}` : '';
        console.log(`  #${String(f.mark || '').padEnd(2)} ${f.verdict.padEnd(9)} ${f.src === 'game' ? 'B' : 'A'} ${where.padEnd(28)} score ${f.score ?? '-'}  ${String(f.path || '').slice(-80)}`);
    }
}

module.exports = { align, printSummary };

if (require.main === module) {
    const a = process.argv.slice(2);
    const get = (k) => (a.indexOf(k) >= 0 ? a[a.indexOf(k) + 1] : undefined);
    const o = {
        figma: get('--figma'),
        game: get('--game'),
        dump: get('--dump'),
        out: get('--out'),
        tag: get('--tag'),
        frameJson: get('--frame-json'),
        frameId: get('--frame-id'),
        radius: get('--radius') ? Number(get('--radius')) : undefined,
        ignore: get('--ignore'),
        values: get('--values'),
        accepted: get('--accepted'),
        view: get('--view'),
        state: get('--state'),
    };
    if (!o.figma || !o.game || !o.out || !o.tag) {
        console.error('usage: node align.js --figma <ref.png> --game <cap.png> [--dump <cap.json>] --out <dir> --tag <name> [--frame-json f --frame-id id] [--radius 90] [--ignore re] [--values re] [--accepted <accepted.json> --view v --state s]');
        process.exit(1);
    }
    const t0 = Date.now();
    const r = align(o);
    printSummary(r);
    console.log(`  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}
