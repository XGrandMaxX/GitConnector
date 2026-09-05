'use strict';

/**
 * Generates the app icons (a git-commit-graph motif on a blue tile).
 * No image libraries: renders a supersampled master, box-downscales to icon sizes,
 * and writes multi-size .ico files with 32-bit BMP entries. Run: node build/make-icon.js
 *
 * Two outputs, both into assets/ - which, unlike build/, is INCLUDED in the packaged
 * app (electron-builder only copies staged sources from /build, so an icon left elsewhere
 * in /build would be absent at runtime and the tray would fall back to a blank stub):
 *   assets/icon.ico - the app/window/taskbar icon, full detail, 16..256
 *   assets/tray.ico - the system tray icon, 16 and 32 only, drawn SIMPLER because the
 *                     four-node graph turns to mush at 16 px on a taskbar.
 */

const fs = require('fs');
const path = require('path');

const S = 1024; // master (supersampled) size
const SIZES = [256, 128, 64, 48, 32, 16];
const TRAY_SIZES = [32, 16];

// ---- master render -------------------------------------------------------
const master = new Uint8ClampedArray(S * S * 4); // straight RGBA

function idx(x, y) {
  return (y * S + x) * 4;
}
function blend(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= S || y >= S || a <= 0) return;
  const i = idx(x, y);
  const dr = master[i], dg = master[i + 1], db = master[i + 2], da = master[i + 3] / 255;
  const sa = a;
  const oa = sa + da * (1 - sa);
  if (oa <= 0) return;
  master[i] = (r * sa + dr * da * (1 - sa)) / oa;
  master[i + 1] = (g * sa + dg * da * (1 - sa)) / oa;
  master[i + 2] = (b * sa + db * da * (1 - sa)) / oa;
  master[i + 3] = oa * 255;
}

// Rounded-square tile with a vertical blue gradient.
function drawTile() {
  const m = 0.045 * S; // margin
  const rad = 0.2 * S; // corner radius
  const x0 = m, y0 = m, x1 = S - m, y1 = S - m;
  for (let y = 0; y < S; y++) {
    const t = (y - y0) / (y1 - y0);
    // gradient: top #4C8BF5 -> bottom #1E52C8
    const r = 76 + (30 - 76) * t;
    const g = 139 + (82 - 139) * t;
    const b = 245 + (200 - 245) * t;
    for (let x = 0; x < S; x++) {
      // rounded-rect coverage
      let inside = x >= x0 && x <= x1 && y >= y0 && y <= y1;
      // corner rounding
      const cx = x < x0 + rad ? x0 + rad : x > x1 - rad ? x1 - rad : x;
      const cy = y < y0 + rad ? y0 + rad : y > y1 - rad ? y1 - rad : y;
      if (inside && (x < x0 + rad || x > x1 - rad) && (y < y0 + rad || y > y1 - rad)) {
        inside = Math.hypot(x - cx, y - cy) <= rad;
      }
      if (inside) {
        const i = idx(x, y);
        master[i] = r; master[i + 1] = g; master[i + 2] = b; master[i + 3] = 255;
      }
    }
  }
}

function disc(cx, cy, radius, r, g, b, a) {
  const x0 = Math.max(0, Math.floor(cx - radius - 1));
  const x1 = Math.min(S - 1, Math.ceil(cx + radius + 1));
  const y0 = Math.max(0, Math.floor(cy - radius - 1));
  const y1 = Math.min(S - 1, Math.ceil(cy + radius + 1));
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) if (Math.hypot(x - cx, y - cy) <= radius) blend(x, y, r, g, b, a);
}

function stampLine(x0, y0, x1, y1, radius, r, g, b, a) {
  const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    disc(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, r, g, b, a);
  }
}

function stampBezier(p0, p1, p2, radius, r, g, b, a) {
  const n = 240;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    const x = u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0];
    const y = u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1];
    disc(x, y, radius, r, g, b, a);
  }
}

function drawGraph({ simple = false } = {}) {
  if (simple) {
    // Tray glyph: two commits and one branch, fat enough to survive 16 px. Solid white
    // nodes - a ring with a blue centre disappears entirely at this size.
    const x1 = 0.38 * S;
    const x2 = 0.68 * S;
    const yTop = 0.26 * S, yBot = 0.74 * S, yBr = 0.40 * S;
    const lw = 0.062 * S;
    const nr = 0.145 * S;
    stampLine(x1, yTop, x1, yBot, lw, 255, 255, 255, 1);
    stampBezier([x1, 0.56 * S], [x2, 0.56 * S], [x2, yBr], lw, 255, 255, 255, 1);
    for (const [cx, cy] of [[x1, yTop], [x1, yBot], [x2, yBr]]) disc(cx, cy, nr, 255, 255, 255, 1);
    return;
  }
  const x1 = 0.40 * S;
  const x2 = 0.64 * S;
  const yTop = 0.28 * S, yMid = 0.52 * S, yBot = 0.76 * S, yBr = 0.36 * S;
  const lw = 0.03 * S; // line radius
  const nr = 0.078 * S; // node radius
  const W = [255, 255, 255];
  // main line
  stampLine(x1, yTop, x1, yBot, lw, W[0], W[1], W[2], 0.92);
  // branch curve from mid node up-right to branch node
  stampBezier([x1, yMid], [x2, yMid], [x2, yBr], lw, W[0], W[1], W[2], 0.92);
  // nodes (drawn on top). white ring with blue center so they read as commits.
  const centerBlue = [43, 105, 230];
  for (const [cx, cy] of [[x1, yTop], [x1, yMid], [x1, yBot], [x2, yBr]]) {
    disc(cx, cy, nr, 255, 255, 255, 1);
    disc(cx, cy, nr * 0.42, centerBlue[0], centerBlue[1], centerBlue[2], 1);
  }
}

// ---- downscale (premultiplied box filter) --------------------------------
function downscale(size) {
  const out = Buffer.alloc(size * size * 4); // RGBA straight
  const block = S / size;
  for (let oy = 0; oy < size; oy++) {
    for (let ox = 0; ox < size; ox++) {
      let ar = 0, ag = 0, ab = 0, aa = 0, count = 0;
      const sx0 = Math.floor(ox * block), sx1 = Math.floor((ox + 1) * block);
      const sy0 = Math.floor(oy * block), sy1 = Math.floor((oy + 1) * block);
      for (let sy = sy0; sy < sy1; sy++)
        for (let sx = sx0; sx < sx1; sx++) {
          const i = idx(sx, sy);
          const a = master[i + 3] / 255;
          ar += master[i] * a; ag += master[i + 1] * a; ab += master[i + 2] * a; aa += a; count++;
        }
      const o = (oy * size + ox) * 4;
      const alpha = aa / count;
      if (alpha > 0.0001) {
        out[o] = Math.round(ar / aa);
        out[o + 1] = Math.round(ag / aa);
        out[o + 2] = Math.round(ab / aa);
      }
      out[o + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

// ---- ICO writer (32-bit BMP entries) -------------------------------------
function bmpEntry(rgba, size) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(size, 4); // biWidth
  header.writeInt32LE(size * 2, 8); // biHeight (image + AND mask)
  header.writeUInt16LE(1, 12); // planes
  header.writeUInt16LE(32, 14); // bitCount
  // rest zero (BI_RGB)
  const xor = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y; // bottom-up
    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4;
      const d = (y * size + x) * 4;
      xor[d] = rgba[s + 2]; // B
      xor[d + 1] = rgba[s + 1]; // G
      xor[d + 2] = rgba[s]; // R
      xor[d + 3] = rgba[s + 3]; // A
    }
  }
  const maskRow = Math.ceil(size / 32) * 4; // 1bpp padded to 4 bytes
  const andMask = Buffer.alloc(maskRow * size); // all zero = use alpha
  return Buffer.concat([header, xor, andMask]);
}

function writeIco(file, sizes) {
  const images = sizes.map((sz) => ({ sz, data: bmpEntry(downscale(sz), sz) }));
  const count = images.length;
  const dir = Buffer.alloc(6 + 16 * count);
  dir.writeUInt16LE(0, 0); // reserved
  dir.writeUInt16LE(1, 2); // type = icon
  dir.writeUInt16LE(count, 4);
  let offset = 6 + 16 * count;
  images.forEach((img, i) => {
    const e = 6 + i * 16;
    dir.writeUInt8(img.sz >= 256 ? 0 : img.sz, e); // width (0 = 256)
    dir.writeUInt8(img.sz >= 256 ? 0 : img.sz, e + 1); // height
    dir.writeUInt8(0, e + 2); // color count
    dir.writeUInt8(0, e + 3); // reserved
    dir.writeUInt16LE(1, e + 4); // planes
    dir.writeUInt16LE(32, e + 6); // bitCount
    dir.writeUInt32LE(img.data.length, e + 8); // bytes in res
    dir.writeUInt32LE(offset, e + 12); // image offset
    offset += img.data.length;
  });
  fs.writeFileSync(file, Buffer.concat([dir, ...images.map((i) => i.data)]));
}

const assets = path.join(__dirname, '..', 'assets');
fs.mkdirSync(assets, { recursive: true });

function emit(name, sizes, opts) {
  master.fill(0);
  drawTile();
  drawGraph(opts);
  const file = path.join(assets, name);
  writeIco(file, sizes);
  console.log(`wrote ${file} (${(fs.statSync(file).size / 1024).toFixed(1)} KB, sizes ${sizes.join(',')})`);
}

emit('icon.ico', SIZES, { simple: false });
emit('tray.ico', TRAY_SIZES, { simple: true });
