// Contact sheet: many PNGs scaled into one labelled grid, quick to look at.
// Usage: node sheet.js <out.png> <columns> <tile width px> <a.png> <b.png> ...   (or a folder: all its .png)
'use strict';
const fs = require('fs');
const path = require('path');
const im = require('./lib/imaging');

const [, , out, colsArg, widthArg, ...inputs] = process.argv;
if (!out || !inputs.length) {
    console.error('usage: node sheet.js <out.png> <columns> <tile width> <files or folder ...>');
    process.exit(1);
}
const files = [];
for (const p of inputs) {
    if (fs.statSync(p).isDirectory()) {
        for (const f of fs.readdirSync(p).sort()) if (/\.png$/i.test(f)) files.push(path.join(p, f));
    } else if (path.resolve(p).toLowerCase() !== path.resolve(out).toLowerCase()) {
        files.push(p);
    }
}
if (!files.length) {
    console.error('no PNG files');
    process.exit(1);
}
const cols = Number(colsArg) || 4;
const tw = Number(widthArg) || 320;
const tiles = files.map((f) => {
    const img = im.readPNG(f);
    const t = im.resize(img, tw, Math.round((img.h * tw) / img.w));
    return { t, label: path.basename(f, '.png') };
});
const th = Math.max(...tiles.map((x) => x.t.h)) + 14;
const rows = Math.ceil(tiles.length / cols);
const sheet = im.newImage(cols * (tw + 4), rows * th, [255, 255, 255]);
tiles.forEach((x, i) => {
    const X = (i % cols) * (tw + 4), Y = Math.floor(i / cols) * th;
    im.paste(sheet, x.t, X, Y + 14);
    im.drawText(sheet, X + 2, Y + 3, x.label, [20, 20, 20], 1);
});
im.writePNG(out, sheet);
console.log(out, `${sheet.w}x${sheet.h}`, `${tiles.length} images`);
