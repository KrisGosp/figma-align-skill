// Normalized cross-correlation by FFT, sub-pixel peaks, and the box search used by align.js.
// Grey and gradient are correlated in one complex FFT pass (two real signals packed as re + i*im).
'use strict';

const tw = new Map();
const rv = new Map();
function tables(n) {
    if (!tw.has(n)) {
        const c = new Float64Array(n / 2), s = new Float64Array(n / 2);
        for (let k = 0; k < n / 2; k++) {
            c[k] = Math.cos((2 * Math.PI * k) / n);
            s[k] = Math.sin((2 * Math.PI * k) / n);
        }
        tw.set(n, [c, s]);
        const r = new Uint32Array(n);
        const bits = Math.log2(n);
        for (let i = 0; i < n; i++) {
            let x = i, y = 0;
            for (let b = 0; b < bits; b++) {
                y = (y << 1) | (x & 1);
                x >>= 1;
            }
            r[i] = y;
        }
        rv.set(n, r);
    }
    return [tw.get(n), rv.get(n)];
}

function fft(re, im, n, inverse) {
    const [[cos, sin], rev] = tables(n);
    for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (i < j) {
            let t = re[i];
            re[i] = re[j];
            re[j] = t;
            t = im[i];
            im[i] = im[j];
            im[j] = t;
        }
    }
    for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
            for (let j = 0, k = 0; j < half; j++, k += step) {
                const wr = cos[k], wi = inverse ? sin[k] : -sin[k];
                const a = i + j, b = a + half;
                const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
            }
        }
    }
    if (inverse) {
        for (let i = 0; i < n; i++) {
            re[i] /= n;
            im[i] /= n;
        }
    }
}

// in place 2D FFT of a P x Q (rows x cols) row-major array
function fft2(re, im, P, Q, inverse) {
    const rr = new Float64Array(Q), ri = new Float64Array(Q);
    for (let y = 0; y < P; y++) {
        const o = y * Q;
        rr.set(re.subarray(o, o + Q));
        ri.set(im.subarray(o, o + Q));
        fft(rr, ri, Q, inverse);
        re.set(rr, o);
        im.set(ri, o);
    }
    const cr = new Float64Array(P), ci = new Float64Array(P);
    for (let x = 0; x < Q; x++) {
        for (let y = 0; y < P; y++) {
            cr[y] = re[y * Q + x];
            ci[y] = im[y * Q + x];
        }
        fft(cr, ci, P, inverse);
        for (let y = 0; y < P; y++) {
            re[y * Q + x] = cr[y];
            im[y * Q + x] = ci[y];
        }
    }
}

const pow2 = (n) => {
    let p = 1;
    while (p < n) p <<= 1;
    return p;
};

// cut a w x h window at (x, y) out of a W-wide array
function sub(a, W, x, y, w, h) {
    const out = new Float64Array(w * h);
    for (let yy = 0; yy < h; yy++) out.set(a.subarray((y + yy) * W + x, (y + yy) * W + x + w), yy * w);
    return out;
}

function integral(a, w, h) {
    const s = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
        let row = 0;
        for (let x = 0; x < w; x++) {
            row += a[y * w + x];
            s[(y + 1) * (w + 1) + x + 1] = s[y * (w + 1) + x + 1] + row;
        }
    }
    return s;
}

// Valid-mode NCC maps of two (search, template) pairs at once, values -1..1.
// s1/s2: search arrays sw x sh; t1/t2: templates tw x th. Returns [m1, m2] of size (sw - tw + 1) x (sh - th + 1), or null.
function ncc2(s1, s2, sw, sh, t1, t2, tW, tH) {
    if (tW > sw || tH > sh || tW < 2 || tH < 2) return null;
    const n = tW * tH;
    const zt = [t1, t2].map((t) => {
        let mean = 0;
        for (let i = 0; i < n; i++) mean += t[i];
        mean /= n;
        const z = new Float64Array(n);
        let norm = 0;
        for (let i = 0; i < n; i++) {
            z[i] = t[i] - mean;
            norm += z[i] * z[i];
        }
        return { z, norm: Math.sqrt(norm) };
    });
    if (zt[0].norm < 1e-6 && zt[1].norm < 1e-6) return null;
    const P = pow2(sh), Q = pow2(sw);
    const zr = new Float64Array(P * Q), zi = new Float64Array(P * Q);
    for (let y = 0; y < sh; y++) {
        zr.set(s1.subarray(y * sw, (y + 1) * sw), y * Q);
        zi.set(s2.subarray(y * sw, (y + 1) * sw), y * Q);
    }
    const yr = new Float64Array(P * Q), yi = new Float64Array(P * Q);
    for (let y = 0; y < tH; y++) {
        yr.set(zt[0].z.subarray(y * tW, (y + 1) * tW), y * Q);
        yi.set(zt[1].z.subarray(y * tW, (y + 1) * tW), y * Q);
    }
    fft2(zr, zi, P, Q, false);
    fft2(yr, yi, P, Q, false);
    // unpack the two real spectra of each and build W = S1 conj(T1) + i S2 conj(T2)
    const wr = new Float64Array(P * Q), wi = new Float64Array(P * Q);
    for (let u = 0; u < P; u++) {
        const nu = (P - u) % P;
        for (let v = 0; v < Q; v++) {
            const k = u * Q + v, nk = nu * Q + ((Q - v) % Q);
            // S1 = (Z[k] + conj Z[-k]) / 2 ; S2 = (Z[k] - conj Z[-k]) / 2i
            const s1r = (zr[k] + zr[nk]) / 2, s1i = (zi[k] - zi[nk]) / 2;
            const s2r = (zi[k] + zi[nk]) / 2, s2i = -(zr[k] - zr[nk]) / 2;
            const t1r = (yr[k] + yr[nk]) / 2, t1i = (yi[k] - yi[nk]) / 2;
            const t2r = (yi[k] + yi[nk]) / 2, t2i = -(yr[k] - yr[nk]) / 2;
            // A = S1 conj(T1), B = S2 conj(T2)
            const ar = s1r * t1r + s1i * t1i, ai = s1i * t1r - s1r * t1i;
            const br = s2r * t2r + s2i * t2i, bi = s2i * t2r - s2r * t2i;
            // W = A + iB
            wr[k] = ar - bi;
            wi[k] = ai + br;
        }
    }
    fft2(wr, wi, P, Q, true);
    const mw = sw - tW + 1, mh = sh - tH + 1;
    const maps = [new Float64Array(mw * mh), new Float64Array(mw * mh)];
    [s1, s2].forEach((s, idx) => {
        const S = integral(s, sw, sh);
        const sq = new Float64Array(sw * sh);
        for (let i = 0; i < sq.length; i++) sq[i] = s[i] * s[i];
        const S2 = integral(sq, sw, sh);
        const W1 = sw + 1;
        const tn = zt[idx].norm;
        const corr = idx === 0 ? wr : wi;
        const m = maps[idx];
        for (let y = 0; y < mh; y++) {
            for (let x = 0; x < mw; x++) {
                const sum = S[(y + tH) * W1 + x + tW] - S[y * W1 + x + tW] - S[(y + tH) * W1 + x] + S[y * W1 + x];
                const sum2 = S2[(y + tH) * W1 + x + tW] - S2[y * W1 + x + tW] - S2[(y + tH) * W1 + x] + S2[y * W1 + x];
                const den = Math.sqrt(Math.max(sum2 - (sum * sum) / n, 0)) * tn;
                const v = den > 1e-6 * n ? corr[y * Q + x] / den : 0;
                m[y * mw + x] = v > 1 ? 1 : v < -1 ? -1 : v;
            }
        }
    });
    return { maps, mw, mh };
}

function combine(r) {
    const m = new Float64Array(r.mw * r.mh);
    for (let i = 0; i < m.length; i++) m[i] = 0.4 * r.maps[0][i] + 0.6 * r.maps[1][i];
    return m;
}

function argmax(m) {
    let best = -Infinity, bi = 0;
    for (let i = 0; i < m.length; i++) {
        if (m[i] > best) {
            best = m[i];
            bi = i;
        }
    }
    return bi;
}

function subpix(m, mw, mh, y, x) {
    const p = (a, b, c) => {
        const d = a - 2 * b + c;
        return Math.abs(d) < 1e-9 ? 0 : (0.5 * (a - c)) / d;
    };
    const at = (yy, xx) => m[yy * mw + xx];
    const dy = y > 0 && y < mh - 1 ? p(at(y - 1, x), at(y, x), at(y + 1, x)) : 0;
    const dx = x > 0 && x < mw - 1 ? p(at(y, x - 1), at(y, x), at(y, x + 1)) : 0;
    return [Math.max(-0.5, Math.min(0.5, dx)), Math.max(-0.5, Math.min(0.5, dy))];
}

function half(a, w, h) {
    const w2 = w >> 1, h2 = h >> 1;
    const o = new Float64Array(w2 * h2);
    for (let y = 0; y < h2; y++) {
        for (let x = 0; x < w2; x++) {
            const i = 2 * y * w + 2 * x;
            o[y * w2 + x] = (a[i] + a[i + 1] + a[i + w] + a[i + w + 1]) / 4;
        }
    }
    return { a: o, w: w2, h: h2 };
}

function resizeGray(g, w, h, nw, nh) {
    const o = new Float64Array(nw * nh);
    const fx = w / nw, fy = h / nh;
    for (let y = 0; y < nh; y++) {
        const sy = Math.min(h - 1, Math.max(0, (y + 0.5) * fy - 0.5));
        const y0 = Math.floor(sy), y1 = Math.min(h - 1, y0 + 1), ty = sy - y0;
        for (let x = 0; x < nw; x++) {
            const sx = Math.min(w - 1, Math.max(0, (x + 0.5) * fx - 0.5));
            const x0 = Math.floor(sx), x1 = Math.min(w - 1, x0 + 1), tx = sx - x0;
            o[y * nw + x] = (g[y0 * w + x0] * (1 - tx) + g[y0 * w + x1] * tx) * (1 - ty) + (g[y1 * w + x0] * (1 - tx) + g[y1 * w + x1] * tx) * ty;
        }
    }
    return o;
}

function gradientOf(g, w, h) {
    const out = new Float64Array(w * h);
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = y * w + x;
            out[i] = Math.hypot(g[i + 1] - g[i - 1], g[i + w] - g[i - w]);
        }
    }
    return out;
}

function stats(a) {
    let s = 0, s2 = 0;
    for (let i = 0; i < a.length; i++) {
        s += a[i];
        s2 += a[i] * a[i];
    }
    const mean = s / a.length;
    return { mean, std: Math.sqrt(Math.max(0, s2 / a.length - mean * mean)) };
}

// Find the box (x, y, w, h) of the source image in the destination image near the same place.
// src/dst = { g: grey, d: gradient } of images W x H. Returns { dx, dy, score, second, scale } or { skip }.
function locate(src, dst, W, H, x, y, w, h, radius, opts) {
    const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(W, Math.round(x + w)), y1 = Math.min(H, Math.round(y + h));
    if (x1 - x0 < 8 || y1 - y0 < 8) return { skip: 'too small on screen' };
    const tW = x1 - x0, tH = y1 - y0;
    const tg = sub(src.g, W, x0, y0, tW, tH), td = sub(src.d, W, x0, y0, tW, tH);
    if (stats(tg).std < 3 && stats(td).mean < 2) return { skip: 'flat (no detail to match)' };
    let sx0 = Math.max(0, x0 - radius), sy0 = Math.max(0, y0 - radius);
    let sx1 = Math.min(W, x1 + radius), sy1 = Math.min(H, y1 + radius);
    if (tW * tH > 90000) {
        // big template: find the place at half resolution, then match at full resolution in a small window
        const hs1 = half(sub(dst.g, W, sx0, sy0, sx1 - sx0, sy1 - sy0), sx1 - sx0, sy1 - sy0);
        const hs2 = half(sub(dst.d, W, sx0, sy0, sx1 - sx0, sy1 - sy0), sx1 - sx0, sy1 - sy0);
        const ht1 = half(tg, tW, tH), ht2 = half(td, tW, tH);
        const r = ncc2(hs1.a, hs2.a, hs1.w, hs1.h, ht1.a, ht2.a, ht1.w, ht1.h);
        if (!r) return { skip: 'no search room' };
        const i = argmax(combine(r));
        const nx = sx0 + 2 * (i % r.mw), ny = sy0 + 2 * Math.floor(i / r.mw);
        sx0 = Math.max(0, nx - 4);
        sy0 = Math.max(0, ny - 4);
        sx1 = Math.min(W, nx + tW + 4);
        sy1 = Math.min(H, ny + tH + 4);
    }
    const sw = sx1 - sx0, sh = sy1 - sy0;
    const r = ncc2(sub(dst.g, W, sx0, sy0, sw, sh), sub(dst.d, W, sx0, sy0, sw, sh), sw, sh, tg, td, tW, tH);
    if (!r) return { skip: 'no search room' };
    const m = combine(r);
    const i = argmax(m);
    const yy = Math.floor(i / r.mw), xx = i % r.mw;
    const score = m[i];
    const [fx, fy] = subpix(m, r.mw, r.mh, yy, xx);
    // second best peak farther than 6 px: repeated patterns make the match ambiguous
    let second = -1;
    for (let py = 0; py < r.mh; py++) {
        if (Math.abs(py - yy) <= 6) {
            for (let px = 0; px < r.mw; px++) if (Math.abs(px - xx) > 6 && m[py * r.mw + px] > second) second = m[py * r.mw + px];
        } else {
            for (let px = 0; px < r.mw; px++) if (m[py * r.mw + px] > second) second = m[py * r.mw + px];
        }
    }
    let dx = sx0 + xx + fx - x0, dy = sy0 + yy + fy - y0;
    const res = { dx: round1(dx), dy: round1(dy), score: round3(score), second: round3(second), scale: 1 };
    // a weaker match may be a size difference: try scaled templates around the found place
    if (!(opts && opts.noScale) && score >= 0.55 && score < 0.9 && tW >= 24 && tH >= 24 && tW * tH <= 120000) {
        const cx = x0 + dx + tW / 2, cy = y0 + dy + tH / 2;
        let top = { score, s: 1, dx, dy };
        for (const s of [0.85, 0.9, 0.93, 0.96, 0.98, 1.02, 1.04, 1.07, 1.1, 1.15]) {
            const tw2 = Math.max(8, Math.round(tW * s)), th2 = Math.max(8, Math.round(tH * s));
            const tg2 = resizeGray(tg, tW, tH, tw2, th2);
            const td2 = gradientOf(tg2, tw2, th2);
            const ax0 = Math.floor(Math.max(0, cx - tw2 / 2 - 12)), ay0 = Math.floor(Math.max(0, cy - th2 / 2 - 12));
            const ax1 = Math.floor(Math.min(W, cx + tw2 / 2 + 12)), ay1 = Math.floor(Math.min(H, cy + th2 / 2 + 12));
            const aw = ax1 - ax0, ah = ay1 - ay0;
            if (aw < tw2 || ah < th2) continue;
            const a = ncc2(sub(dst.g, W, ax0, ay0, aw, ah), sub(dst.d, W, ax0, ay0, aw, ah), aw, ah, tg2, td2, tw2, th2);
            if (!a) continue;
            const am = combine(a);
            const j = argmax(am);
            // a size difference must clearly beat the 1:1 match: anti-aliasing alone moves the score by a few hundredths
            if (am[j] > top.score + 0.06 && am[j] >= 0.8) {
                const py = Math.floor(j / a.mw), px = j % a.mw;
                const [sfx, sfy] = subpix(am, a.mw, a.mh, py, px);
                const ncx = ax0 + px + sfx + tw2 / 2, ncy = ay0 + py + sfy + th2 / 2;
                top = { score: am[j], s, dx: ncx - tW / 2 - x0, dy: ncy - tH / 2 - y0 };
            }
        }
        if (top.s !== 1) Object.assign(res, { score: round3(top.score), scale: top.s, dx: round1(top.dx), dy: round1(top.dy) });
    }
    return res;
}

// bilinear resampling of grey g (W x H) into a ww x wh grid centred on (cx, cy) with step s (s > 1 = zoom out)
function sampleWindow(g, W, H, cx, cy, s, ww, wh) {
    const o = new Float64Array(ww * wh);
    for (let v = 0; v < wh; v++) {
        const sy = Math.min(H - 1, Math.max(0, cy + (v + 0.5 - wh / 2) * s - 0.5));
        const y0 = Math.floor(sy), y1 = Math.min(H - 1, y0 + 1), ty = sy - y0;
        for (let u = 0; u < ww; u++) {
            const sx = Math.min(W - 1, Math.max(0, cx + (u + 0.5 - ww / 2) * s - 0.5));
            const x0 = Math.floor(sx), x1 = Math.min(W - 1, x0 + 1), tx = sx - x0;
            o[v * ww + u] = (g[y0 * W + x0] * (1 - tx) + g[y0 * W + x1] * tx) * (1 - ty) + (g[y1 * W + x0] * (1 - tx) + g[y1 * W + x1] * tx) * ty;
        }
    }
    return o;
}

// area-average downsampling of grey g (w x h) by an integer factor k
function shrink(g, w, h, k) {
    const nw = Math.floor(w / k), nh = Math.floor(h / k);
    const o = new Float64Array(nw * nh);
    for (let y = 0; y < nh; y++) {
        for (let x = 0; x < nw; x++) {
            let s = 0;
            for (let yy = 0; yy < k; yy++) for (let xx = 0; xx < k; xx++) s += g[(y * k + yy) * w + x * k + xx];
            o[y * nw + x] = s / (k * k);
        }
    }
    return { g: o, w: nw, h: nh };
}

// The size of the box (x, y, w, h) of src in dst, around the place locate() found (r): dst is resampled at exact
// scales around the found centre and matched with the unscaled template; coarse steps, then 1% steps, then a
// parabola through the best three. When the 1:1 match is weak (a size difference breaks it), the search starts at
// the box's own place with a wider window. Big boxes are measured at 1/k resolution (k = 2, 3, ...).
// Returns { s, peak, gain, dx, dy } (s = size in dst / size in src, gain = the score at s minus the score at 1,
// dx / dy = centre offset as in locate) or null when the box is too small.
function measureScale(src, dst, W, H, x, y, w, h, r) {
    const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
    const tW0 = Math.min(W, Math.round(x + w)) - x0, tH0 = Math.min(H, Math.round(y + h)) - y0;
    if (tW0 < 16 || tH0 < 16) return null;
    const k = Math.max(1, Math.ceil(Math.sqrt((tW0 * tH0) / 120000)));
    const t = shrink(sub(src.g, W, x0, y0, tW0, tH0), tW0, tH0, k);
    const tg = t.g, tW = t.w, tH = t.h, td = gradientOf(tg, tW, tH);
    const weak = r.dx === undefined || r.score < 0.6;
    const cx = x0 + (weak ? 0 : r.dx) + (tW * k) / 2, cy = y0 + (weak ? 0 : r.dy) + (tH * k) / 2;
    const m = Math.ceil((weak ? 6 + 0.06 * Math.max(tW0, tH0) : 6) / k), ww = tW + 2 * m, wh = tH + 2 * m;
    const cache = new Map();
    const at = (s) => {
        s = Math.round(s * 10000) / 10000;
        if (cache.has(s)) return cache.get(s);
        const wg = sampleWindow(dst.g, W, H, cx, cy, s * k, ww, wh);
        const a = ncc2(wg, gradientOf(wg, ww, wh), ww, wh, tg, td, tW, tH);
        let res = null;
        if (a) {
            const am = combine(a);
            const j = argmax(am);
            const py = Math.floor(j / a.mw), px = j % a.mw;
            const [fx, fy] = subpix(am, a.mw, a.mh, py, px);
            res = { s, score: am[j], dx: cx + (px + fx - m) * s * k - (tW * k) / 2 - x0, dy: cy + (py + fy - m) * s * k - (tH * k) / 2 - y0 };
        }
        cache.set(s, res);
        return res;
    };
    const best = (list) => list.map(at).filter(Boolean).sort((p, q) => q.score - p.score)[0];
    const one = at(1);
    if (!one) return null;
    let b = best([0.85, 0.9, 0.94, 0.97, 1, 1.03, 1.06, 1.1, 1.15]);
    b = best([-0.02, -0.01, 0, 0.01, 0.02].map((d) => b.s + d));
    const lo = at(b.s - 0.005), hi = at(b.s + 0.005);
    let s = b.s;
    if (lo && hi) {
        const d = lo.score - 2 * b.score + hi.score;
        if (d < -1e-9) s = b.s + Math.max(-0.005, Math.min(0.005, (0.005 * (lo.score - hi.score)) / (2 * d)));
    }
    return { s: round3(s), peak: round3(b.score), gain: round3(b.score - one.score), dx: round1(b.dx), dy: round1(b.dy) };
}

// Phase correlation of two equally sized arrays (at half resolution): the shift of b relative to a.
function phaseShift(a, b, w, h) {
    const ha = half(a, w, h), hb = half(b, w, h);
    const P = pow2(ha.h), Q = pow2(ha.w);
    const ar = new Float64Array(P * Q), ai = new Float64Array(P * Q);
    for (let y = 0; y < ha.h; y++) {
        ar.set(ha.a.subarray(y * ha.w, (y + 1) * ha.w), y * Q);
        ai.set(hb.a.subarray(y * hb.w, (y + 1) * hb.w), y * Q);
    }
    fft2(ar, ai, P, Q, false);
    const rr = new Float64Array(P * Q), ri = new Float64Array(P * Q);
    for (let u = 0; u < P; u++) {
        const nu = (P - u) % P;
        for (let v = 0; v < Q; v++) {
            const k = u * Q + v, nk = nu * Q + ((Q - v) % Q);
            const Ar = (ar[k] + ar[nk]) / 2, Ai = (ai[k] - ai[nk]) / 2;
            const Br = (ai[k] + ai[nk]) / 2, Bi = -(ar[k] - ar[nk]) / 2;
            // R = A conj(B) / |A conj(B)|
            const re = Ar * Br + Ai * Bi, im = Ai * Br - Ar * Bi;
            const mag = Math.hypot(re, im) + 1e-9;
            rr[k] = re / mag;
            ri[k] = im / mag;
        }
    }
    fft2(rr, ri, P, Q, true);
    const i = argmax(rr);
    let y = Math.floor(i / Q), x = i % Q;
    if (y > P / 2) y -= P;
    if (x > Q / 2) x -= Q;
    return { dx: -2 * x, dy: -2 * y, peak: rr[i] };
}

function verdict(r) {
    if (r.skip) return 'skip';
    if (r.score < 0.6) return 'not found';
    if (r.second > r.score - 0.015 && r.score < 0.97) return 'ambiguous';
    const d = Math.hypot(r.dx, r.dy);
    const size = Math.abs(r.scale - 1) >= 0.02;
    // layout values are whole px: from 0.5 px a 1 px edit brings the object closer, so it counts as a difference
    if (d <= 0.5 && !size) return r.score >= 0.75 ? 'ok' : 'ok (weak)';
    if (d <= 5 && !size) return 'minor';
    return 'off';
}

function iou(a, b) {
    const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
    const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
    const i = ix * iy;
    const u = a[2] * a[3] + b[2] * b[3] - i;
    return u > 0 ? i / u : 0;
}

const round1 = (v) => Math.round(v * 10) / 10;
const round3 = (v) => Math.round(v * 1000) / 1000;

module.exports = { fft, fft2, ncc2, locate, measureScale, phaseShift, verdict, iou, round1, round3 };
