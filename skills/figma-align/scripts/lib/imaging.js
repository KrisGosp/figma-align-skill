// PNG read / write with Node's own zlib, and the few raster operations the checker needs.
// No dependencies: Node is the only runtime the skill needs besides Chrome.
// An image is { w, h, d } with d = Uint8ClampedArray of w * h * 3 (RGB, no alpha).
'use strict';
const fs = require('fs');
const zlib = require('zlib');

// ---------- PNG
const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function decodePNG(buf) {
    if (!buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
    let pos = 8;
    let w = 0, h = 0, depth = 0, ctype = 0, interlace = 0, palette = null, trns = null;
    const idat = [];
    while (pos < buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.toString('ascii', pos + 4, pos + 8);
        const data = buf.subarray(pos + 8, pos + 8 + len);
        pos += 12 + len;
        if (type === 'IHDR') {
            w = data.readUInt32BE(0);
            h = data.readUInt32BE(4);
            depth = data[8];
            ctype = data[9];
            interlace = data[12];
        } else if (type === 'PLTE') palette = data;
        else if (type === 'tRNS') trns = data;
        else if (type === 'IDAT') idat.push(data);
        else if (type === 'IEND') break;
    }
    if (interlace) throw new Error('interlaced PNG is not supported: re-save it without interlacing');
    if (depth !== 8 && depth !== 16 && !(ctype === 3 && depth <= 8) && !(ctype === 0 && depth <= 8)) {
        throw new Error(`PNG bit depth ${depth} with color type ${ctype} is not supported`);
    }
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
    if (!channels) throw new Error(`PNG color type ${ctype} is not supported`);
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const bitsPP = channels * depth;
    const bpp = Math.max(1, bitsPP >> 3); // bytes per complete pixel, for the filters
    const stride = Math.ceil((w * bitsPP) / 8);
    const px = Buffer.alloc(stride * h);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < h; y++) {
        const f = raw[y * (stride + 1)];
        const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const cur = px.subarray(y * stride, (y + 1) * stride);
        for (let i = 0; i < stride; i++) {
            const a = i >= bpp ? cur[i - bpp] : 0;
            const b = prev[i];
            const c = i >= bpp ? prev[i - bpp] : 0;
            let v = src[i];
            if (f === 1) v += a;
            else if (f === 2) v += b;
            else if (f === 3) v += (a + b) >> 1;
            else if (f === 4) {
                const p = a + b - c;
                const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            }
            cur[i] = v & 255;
        }
        prev = cur;
    }
    // to RGB, alpha composited over black
    const out = new Uint8ClampedArray(w * h * 3);
    const sample = (row, idx) => {
        // idx = sample index within the row
        if (depth === 8) return row[idx];
        if (depth === 16) return row[idx * 2];
        const perByte = 8 / depth;
        const byte = row[Math.floor(idx / perByte)];
        const shift = 8 - depth * ((idx % perByte) + 1);
        return (byte >> shift) & ((1 << depth) - 1);
    };
    const scaleGray = depth < 8 && ctype === 0 ? 255 / ((1 << depth) - 1) : 1;
    for (let y = 0; y < h; y++) {
        const row = px.subarray(y * stride, (y + 1) * stride);
        for (let x = 0; x < w; x++) {
            let r, g, b, a = 255;
            if (ctype === 0) {
                r = g = b = sample(row, x) * scaleGray;
            } else if (ctype === 2) {
                r = sample(row, x * 3);
                g = sample(row, x * 3 + 1);
                b = sample(row, x * 3 + 2);
            } else if (ctype === 3) {
                const i = sample(row, x);
                r = palette[i * 3];
                g = palette[i * 3 + 1];
                b = palette[i * 3 + 2];
                if (trns && i < trns.length) a = trns[i];
            } else if (ctype === 4) {
                r = g = b = sample(row, x * 2);
                a = sample(row, x * 2 + 1);
            } else {
                r = sample(row, x * 4);
                g = sample(row, x * 4 + 1);
                b = sample(row, x * 4 + 2);
                a = sample(row, x * 4 + 3);
            }
            const o = (y * w + x) * 3;
            out[o] = (r * a) / 255;
            out[o + 1] = (g * a) / 255;
            out[o + 2] = (b * a) / 255;
        }
    }
    return { w, h, d: out };
}

function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}

function encodePNG(img) {
    const { w, h, d } = img;
    const stride = w * 3;
    const raw = Buffer.alloc((stride + 1) * h);
    for (let y = 0; y < h; y++) {
        // filter 1 (Sub): small and fast for screenshots
        const o = y * (stride + 1);
        raw[o] = 1;
        for (let i = 0; i < stride; i++) {
            const v = d[y * stride + i];
            const left = i >= 3 ? d[y * stride + i - 3] : 0;
            raw[o + 1 + i] = (v - left) & 255;
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

const readPNG = (file) => decodePNG(fs.readFileSync(file));
const writePNG = (file, img) => fs.writeFileSync(file, encodePNG(img));

// ---------- basic operations
function newImage(w, h, rgb = [0, 0, 0]) {
    const d = new Uint8ClampedArray(w * h * 3);
    if (rgb[0] || rgb[1] || rgb[2]) for (let i = 0; i < w * h; i++) d.set(rgb, i * 3);
    return { w, h, d };
}

// crop with the area outside the image filled with `fill`
function crop(img, x, y, w, h, fill = [24, 24, 28]) {
    x = Math.round(x);
    y = Math.round(y);
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    const out = newImage(w, h, fill);
    for (let yy = 0; yy < h; yy++) {
        const sy = y + yy;
        if (sy < 0 || sy >= img.h) continue;
        const sx0 = Math.max(0, x), sx1 = Math.min(img.w, x + w);
        if (sx1 <= sx0) continue;
        out.d.set(img.d.subarray((sy * img.w + sx0) * 3, (sy * img.w + sx1) * 3), (yy * w + (sx0 - x)) * 3);
    }
    return out;
}

// area average when shrinking, bilinear when growing
function resize(img, nw, nh) {
    nw = Math.max(1, Math.round(nw));
    nh = Math.max(1, Math.round(nh));
    if (nw === img.w && nh === img.h) return { w: nw, h: nh, d: new Uint8ClampedArray(img.d) };
    const out = newImage(nw, nh);
    const fx = img.w / nw, fy = img.h / nh;
    if (fx >= 1 && fy >= 1) {
        for (let y = 0; y < nh; y++) {
            const y0 = y * fy, y1 = y0 + fy;
            for (let x = 0; x < nw; x++) {
                const x0 = x * fx, x1 = x0 + fx;
                let r = 0, g = 0, b = 0, wsum = 0;
                for (let sy = Math.floor(y0); sy < Math.min(img.h, Math.ceil(y1)); sy++) {
                    const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
                    for (let sx = Math.floor(x0); sx < Math.min(img.w, Math.ceil(x1)); sx++) {
                        const wt = wy * (Math.min(sx + 1, x1) - Math.max(sx, x0));
                        const o = (sy * img.w + sx) * 3;
                        r += img.d[o] * wt;
                        g += img.d[o + 1] * wt;
                        b += img.d[o + 2] * wt;
                        wsum += wt;
                    }
                }
                const o = (y * nw + x) * 3;
                out.d[o] = r / wsum;
                out.d[o + 1] = g / wsum;
                out.d[o + 2] = b / wsum;
            }
        }
        return out;
    }
    for (let y = 0; y < nh; y++) {
        const sy = Math.min(img.h - 1, Math.max(0, (y + 0.5) * fy - 0.5));
        const y0 = Math.floor(sy), y1 = Math.min(img.h - 1, y0 + 1), ty = sy - y0;
        for (let x = 0; x < nw; x++) {
            const sx = Math.min(img.w - 1, Math.max(0, (x + 0.5) * fx - 0.5));
            const x0 = Math.floor(sx), x1 = Math.min(img.w - 1, x0 + 1), tx = sx - x0;
            for (let c = 0; c < 3; c++) {
                const a = img.d[(y0 * img.w + x0) * 3 + c], b = img.d[(y0 * img.w + x1) * 3 + c];
                const cc = img.d[(y1 * img.w + x0) * 3 + c], dd = img.d[(y1 * img.w + x1) * 3 + c];
                out.d[(y * nw + x) * 3 + c] = (a * (1 - tx) + b * tx) * (1 - ty) + (cc * (1 - tx) + dd * tx) * ty;
            }
        }
    }
    return out;
}

function paste(dst, src, x, y) {
    x = Math.round(x);
    y = Math.round(y);
    for (let yy = 0; yy < src.h; yy++) {
        const dy = y + yy;
        if (dy < 0 || dy >= dst.h) continue;
        const x0 = Math.max(0, x), x1 = Math.min(dst.w, x + src.w);
        if (x1 <= x0) continue;
        dst.d.set(src.d.subarray((yy * src.w + (x0 - x)) * 3, (yy * src.w + (x1 - x)) * 3), (dy * dst.w + x0) * 3);
    }
}

function blend(a, b, t) {
    const out = newImage(a.w, a.h);
    for (let i = 0; i < out.d.length; i++) out.d[i] = a.d[i] * (1 - t) + b.d[i] * t;
    return out;
}

// per pixel max channel difference, amplified, as grey
function diffImage(a, b, gain = 3) {
    const out = newImage(a.w, a.h);
    for (let p = 0; p < a.w * a.h; p++) {
        const o = p * 3;
        const v = Math.max(Math.abs(a.d[o] - b.d[o]), Math.abs(a.d[o + 1] - b.d[o + 1]), Math.abs(a.d[o + 2] - b.d[o + 2])) * gain;
        out.d[o] = out.d[o + 1] = out.d[o + 2] = v;
    }
    return out;
}

// ITU-R 601-2 luma, the same as PIL's convert('L')
function gray(img) {
    const g = new Float64Array(img.w * img.h);
    for (let p = 0; p < g.length; p++) g[p] = (img.d[p * 3] * 299 + img.d[p * 3 + 1] * 587 + img.d[p * 3 + 2] * 114) / 1000;
    return g;
}

// central difference gradient magnitude (zero on the border)
function gradient(g, w, h) {
    const out = new Float64Array(w * h);
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = y * w + x;
            out[i] = Math.hypot(g[i + 1] - g[i - 1], g[i + w] - g[i - w]);
        }
    }
    return out;
}

// ---------- drawing
function setPx(img, x, y, rgb) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= img.w || y >= img.h) return;
    img.d.set(rgb, (y * img.w + x) * 3);
}

function fillRect(img, x0, y0, x1, y1, rgb) {
    const xa = Math.max(0, Math.round(Math.min(x0, x1)));
    const xb = Math.min(img.w - 1, Math.round(Math.max(x0, x1)));
    const ya = Math.max(0, Math.round(Math.min(y0, y1)));
    const yb = Math.min(img.h - 1, Math.round(Math.max(y0, y1)));
    for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) img.d.set(rgb, (y * img.w + x) * 3);
}

function drawRect(img, x0, y0, x1, y1, rgb, width = 1) {
    for (let k = 0; k < width; k++) {
        const a = Math.round(x0) - k, b = Math.round(y0) - k, c = Math.round(x1) + k, d = Math.round(y1) + k;
        for (let x = a; x <= c; x++) {
            setPx(img, x, b, rgb);
            setPx(img, x, d, rgb);
        }
        for (let y = b; y <= d; y++) {
            setPx(img, a, y, rgb);
            setPx(img, c, y, rgb);
        }
    }
}

function drawLine(img, x0, y0, x1, y1, rgb, width = 1) {
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
    const r = (width - 1) / 2;
    for (let i = 0; i <= n; i++) {
        const x = x0 + ((x1 - x0) * i) / n, y = y0 + ((y1 - y0) * i) / n;
        for (let dy = -Math.floor(r); dy <= Math.ceil(r); dy++) for (let dx = -Math.floor(r); dx <= Math.ceil(r); dx++) setPx(img, x + dx, y + dy, rgb);
    }
}

// 5x7 bitmap font: rows top to bottom, '#' = ink. Lower case is drawn as upper case.
const GLYPHS = {
    ' ': '.....|.....|.....|.....|.....|.....|.....',
    A: '.###.|#...#|#...#|#####|#...#|#...#|#...#',
    B: '####.|#...#|#...#|####.|#...#|#...#|####.',
    C: '.###.|#...#|#....|#....|#....|#...#|.###.',
    D: '####.|#...#|#...#|#...#|#...#|#...#|####.',
    E: '#####|#....|#....|####.|#....|#....|#####',
    F: '#####|#....|#....|####.|#....|#....|#....',
    G: '.###.|#...#|#....|#.###|#...#|#...#|.####',
    H: '#...#|#...#|#...#|#####|#...#|#...#|#...#',
    I: '.###.|..#..|..#..|..#..|..#..|..#..|.###.',
    J: '..###|...#.|...#.|...#.|...#.|#..#.|.##..',
    K: '#...#|#..#.|#.#..|##...|#.#..|#..#.|#...#',
    L: '#....|#....|#....|#....|#....|#....|#####',
    M: '#...#|##.##|#.#.#|#.#.#|#...#|#...#|#...#',
    N: '#...#|#...#|##..#|#.#.#|#..##|#...#|#...#',
    O: '.###.|#...#|#...#|#...#|#...#|#...#|.###.',
    P: '####.|#...#|#...#|####.|#....|#....|#....',
    Q: '.###.|#...#|#...#|#...#|#.#.#|#..#.|.##.#',
    R: '####.|#...#|#...#|####.|#.#..|#..#.|#...#',
    S: '.####|#....|#....|.###.|....#|....#|####.',
    T: '#####|..#..|..#..|..#..|..#..|..#..|..#..',
    U: '#...#|#...#|#...#|#...#|#...#|#...#|.###.',
    V: '#...#|#...#|#...#|#...#|#...#|.#.#.|..#..',
    W: '#...#|#...#|#...#|#.#.#|#.#.#|#.#.#|.#.#.',
    X: '#...#|#...#|.#.#.|..#..|.#.#.|#...#|#...#',
    Y: '#...#|#...#|.#.#.|..#..|..#..|..#..|..#..',
    Z: '#####|....#|...#.|..#..|.#...|#....|#####',
    0: '.###.|#...#|#..##|#.#.#|##..#|#...#|.###.',
    1: '..#..|.##..|..#..|..#..|..#..|..#..|.###.',
    2: '.###.|#...#|....#|...#.|..#..|.#...|#####',
    3: '#####|...#.|..#..|...#.|....#|#...#|.###.',
    4: '...#.|..##.|.#.#.|#..#.|#####|...#.|...#.',
    5: '#####|#....|####.|....#|....#|#...#|.###.',
    6: '..##.|.#...|#....|####.|#...#|#...#|.###.',
    7: '#####|....#|...#.|..#..|.#...|.#...|.#...',
    8: '.###.|#...#|#...#|.###.|#...#|#...#|.###.',
    9: '.###.|#...#|#...#|.####|....#|...#.|.##..',
    '+': '.....|..#..|..#..|#####|..#..|..#..|.....',
    '-': '.....|.....|.....|#####|.....|.....|.....',
    '.': '.....|.....|.....|.....|.....|.##..|.##..',
    ',': '.....|.....|.....|.....|.##..|..#..|.#...',
    ':': '.....|.##..|.##..|.....|.##..|.##..|.....',
    '/': '.....|....#|...#.|..#..|.#...|#....|.....',
    _: '.....|.....|.....|.....|.....|.....|#####',
    '#': '.#.#.|.#.#.|#####|.#.#.|#####|.#.#.|.#.#.',
    '%': '##...|##..#|...#.|..#..|.#...|#..##|...##',
    '(': '...#.|..#..|.#...|.#...|.#...|..#..|...#.',
    ')': '.#...|..#..|...#.|...#.|...#.|..#..|.#...',
    '[': '.###.|.#...|.#...|.#...|.#...|.#...|.###.',
    ']': '.###.|...#.|...#.|...#.|...#.|...#.|.###.',
    '=': '.....|.....|#####|.....|#####|.....|.....',
    '<': '...#.|..#..|.#...|#....|.#...|..#..|...#.',
    '>': '.#...|..#..|...#.|....#|...#.|..#..|.#...',
    '*': '.....|..#..|#.#.#|.###.|#.#.#|..#..|.....',
    '?': '.###.|#...#|....#|...#.|..#..|.....|..#..',
    '!': '..#..|..#..|..#..|..#..|..#..|.....|..#..',
    "'": '..#..|..#..|.#...|.....|.....|.....|.....',
    '"': '.#.#.|.#.#.|.#.#.|.....|.....|.....|.....',
    '|': '..#..|..#..|..#..|..#..|..#..|..#..|..#..',
    '@': '.###.|#...#|#.###|#.#.#|#.###|#....|.###.',
    '&': '.##..|#..#.|#.#..|.#...|#.#.#|#..#.|.##.#',
};
const GLYPH_ROWS = Object.fromEntries(Object.entries(GLYPHS).map(([k, v]) => [k, v.split('|')]));

function textWidth(text, scale = 1) {
    return String(text).length * 6 * scale;
}

// draws text with a 1 px dark outline so it reads on any background
function drawText(img, x, y, text, rgb = [255, 255, 255], scale = 1) {
    const s = String(text);
    const ink = (ox, oy, color) => {
        for (let i = 0; i < s.length; i++) {
            let ch = s[i].toUpperCase();
            if (!GLYPH_ROWS[ch]) ch = '?';
            const rows = GLYPH_ROWS[ch];
            for (let r = 0; r < 7; r++) {
                for (let c = 0; c < 5; c++) {
                    if (rows[r][c] !== '#') continue;
                    fillRect(img, ox + (i * 6 + c) * scale, oy + r * scale, ox + (i * 6 + c) * scale + scale - 1, oy + r * scale + scale - 1, color);
                }
            }
        }
    };
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) ink(x + dx, y + dy, [0, 0, 0]);
    ink(x, y, rgb);
}

// rows of tiles side by side with a label above each row
function sheetRows(rows, opts = {}) {
    // rows: [{ label, color, tiles: [img] }]
    const gap = opts.gap || 16;
    const labelH = opts.labelH || 18;
    const rendered = rows.map((r) => {
        const w = Math.max(opts.minWidth || 0, r.tiles.reduce((s, t) => s + t.w + gap, 0), textWidth(r.label || '', 1) + 8);
        const h = Math.max(1, ...r.tiles.map((t) => t.h)) + labelH;
        const im = newImage(w, h, [30, 30, 34]);
        let x = 0;
        for (const t of r.tiles) {
            paste(im, t, x, labelH);
            x += t.w + gap;
        }
        drawText(im, 4, 5, r.label || '', r.color || [255, 255, 255], 1);
        return im;
    });
    const W = Math.max(1, ...rendered.map((r) => r.w));
    const H = rendered.reduce((s, r) => s + r.h + 6, 0) || 1;
    const out = newImage(W, H, [14, 14, 16]);
    let y = 0;
    for (const r of rendered) {
        paste(out, r, 0, y);
        y += r.h + 6;
    }
    return out;
}

module.exports = {
    readPNG,
    writePNG,
    decodePNG,
    encodePNG,
    newImage,
    crop,
    resize,
    paste,
    blend,
    diffImage,
    gray,
    gradient,
    fillRect,
    drawRect,
    drawLine,
    drawText,
    textWidth,
    sheetRows,
};
