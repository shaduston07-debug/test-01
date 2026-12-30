// Document model: raster layers, vector layers (comic frames, balloons), animation tracks.
import { hooks } from './motion.js';
import { makeCanvas, drawingCanvas, canvasAlive, uid, canvasToBlob, blobToCanvas, dataURLToBlob, blobToDataURL } from './util.js';
import { encodePNG } from './pool.js';

// PNG-encode a layer only if it changed since the last save (canvas._ver is bumped by history).
async function blobFor(c) {
  const v = c._ver || 0;
  if (c._blob && c._blobVer === v) return c._blob;
  const b = await encodePNG(c);
  if ((c._ver || 0) === v) { c._blob = b; c._blobVer = v; }
  return b;
}
function seedBlob(c, blob) { if (blob instanceof Blob) { c._blob = blob; c._blobVer = c._ver || 0; } }

import { blendDraw, isCustomBlend, applyStack } from './blendgl.js';
export const BLEND_MODES = [
  ['source-over', 'Normal', 'N'], ['multiply', 'Multiply', 'M'], ['screen', 'Screen', 'S'],
  ['overlay', 'Overlay', 'O'], ['darken', 'Darken', 'D'], ['lighten', 'Lighten', 'L'],
  ['color-dodge', 'Color Dodge', 'CD'], ['color-burn', 'Color Burn', 'CB'], ['hard-light', 'Hard Light', 'HL'],
  ['soft-light', 'Soft Light', 'SL'], ['difference', 'Difference', 'Di'], ['exclusion', 'Exclusion', 'E'],
  ['hue', 'Hue', 'H'], ['saturation', 'Saturation', 'Sa'], ['color', 'Color', 'C'], ['luminosity', 'Luminosity', 'Lu'],
  ['lighter', 'Add (Glow)', 'A'],
  // Clip Studio / Photoshop modes drawn by js/blendgl.js
  ['x-linear-burn', 'Linear Burn', 'LB'], ['x-darker-color', 'Darker Color', 'DC'], ['x-linear-dodge', 'Linear Dodge (Add)', 'LD'],
  ['x-lighter-color', 'Lighter Color', 'LC'], ['x-vivid-light', 'Vivid Light', 'VL'], ['x-linear-light', 'Linear Light', 'LL'],
  ['x-pin-light', 'Pin Light', 'PL'], ['x-hard-mix', 'Hard Mix', 'HM'], ['x-subtract', 'Subtract', 'Su'], ['x-divide', 'Divide', 'Dv'],
];
export const blendShort = (b) => (BLEND_MODES.find((m) => m[0] === b) || BLEND_MODES[0])[2];

const LAYER_PROPS = ['id', 'type', 'name', 'visible', 'opacity', 'blend', 'alphaLock', 'clip', 'reference', 'panelMask', 'locked', 'groupId', 'collapsed', 'private', 'tint', 'tintShade', 'draft', 'express', 'border', 'borderWidth', 'borderColor', 'borderInner', 'fill'];

// Layer colour (display tint, like Clip Studio's layer colour): the layer's pixels shown in one
// colour, keeping their alpha. Cached per canvas and redone only when the layer changes.
// "Keep shading": instead of one flat colour, the layer is coloured over and keeps its light and
// dark — its grey values times the colour (white → the colour, darker parts → a darker colour).
let shadeTmp = null;
function paintTint(x, w, h, color, shade) {
  // x already holds the layer's pixels at (0, 0, w, h)
  if (!shade) { x.globalCompositeOperation = 'source-in'; x.fillStyle = color; x.fillRect(0, 0, w, h); x.globalCompositeOperation = 'source-over'; return; }
  if (!shadeTmp || shadeTmp.width < w || shadeTmp.height < h) shadeTmp = makeCanvas(Math.max(w, shadeTmp ? shadeTmp.width : 0), Math.max(h, shadeTmp ? shadeTmp.height : 0));
  const t = shadeTmp.getContext('2d');
  // an opaque copy (on white, so soft edges stay light): made grey, then multiplied by the colour
  t.globalCompositeOperation = 'copy'; t.fillStyle = '#ffffff'; t.fillRect(0, 0, w, h);
  t.globalCompositeOperation = 'source-over'; t.drawImage(x.canvas, 0, 0, w, h, 0, 0, w, h);
  t.globalCompositeOperation = 'saturation'; t.fillStyle = '#808080'; t.fillRect(0, 0, w, h);
  t.globalCompositeOperation = 'multiply'; t.fillStyle = color; t.fillRect(0, 0, w, h);
  t.globalCompositeOperation = 'source-over';
  // back onto the layer's own transparency
  x.globalCompositeOperation = 'source-atop'; x.drawImage(shadeTmp, 0, 0, w, h, 0, 0, w, h); x.globalCompositeOperation = 'source-over';
}
function tintOf(src, color, holder, key, shade) {
  let t = holder._tintC;
  if (!t || t.width !== src.width || t.height !== src.height) { t = holder._tintC = makeCanvas(src.width, src.height); holder._tintKey = null; }
  if (key != null && holder._tintKey === key) return t;
  const x = t.getContext('2d');
  x.globalCompositeOperation = 'copy'; x.drawImage(src, 0, 0); x.globalCompositeOperation = 'source-over';
  paintTint(x, t.width, t.height, color, shade);
  holder._tintKey = key;
  return t;
}
// Clip Studio-style layer effects: expression colour (gray / monochrome) and a border (outline).
// Like the tint they only change how the layer is shown; the pixels stay as painted.
const hasFx = (it) => !!(it.tint || it.express === 'gray' || it.express === 'mono' || (it.border && it.borderWidth > 0));
const fxKey = (it) => [it.tint, it.tintShade, it.express, it.border && it.borderWidth, it.border && it.borderColor, it.border && it.borderInner, it.border && it.borderErase ? it.borderErase._ver || 0 : ''].join('|');
let FILTER_OK = null;
function grayInPlace(x, w, h, mono) {
  if (!mono) {
    if (FILTER_OK == null) {
      // feature test by result: older WebKit accepts the property but ignores it
      try { const t = makeCanvas(1, 1).getContext('2d', { willReadFrequently: true }), r = makeCanvas(1, 1); r.getContext('2d').fillStyle = '#f00'; r.getContext('2d').fillRect(0, 0, 1, 1); t.filter = 'grayscale(1)'; t.drawImage(r, 0, 0); const p = t.getImageData(0, 0, 1, 1).data; FILTER_OK = Math.abs(p[0] - p[1]) < 8; } catch { FILTER_OK = false; }
    }
    if (FILTER_OK) {
      const c = makeCanvas(w, h), cx = c.getContext('2d');
      cx.filter = 'grayscale(1)'; cx.drawImage(x.canvas, 0, 0);
      x.globalCompositeOperation = 'copy'; x.drawImage(c, 0, 0); x.globalCompositeOperation = 'source-over';
      return;
    }
  }
  const id = x.getImageData(0, 0, w, h), d = id.data;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    let g = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    if (mono) { g = g < 128 ? 0 : 255; d[i + 3] = d[i + 3] < 110 ? 0 : 255; }
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  x.putImageData(id, 0, 0);
}
// Where the border may go: only where it faces the edge of the page. A spot counts when a straight
// line from it to the page edge (in any of 16 directions) crosses no paint, so anything enclosed by
// the drawing never gets a border, even where the line art has gaps. Done on a smaller copy, then
// grown back up to the lines.
const SEE_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 1], [2, -1], [-2, 1], [-2, -1], [1, 2], [1, -2], [-1, 2], [-1, -2]];
function outsideMask(src, g, holder) {
  const W = src.width, H = src.height, s = Math.min(1, Math.sqrt(1.6e6 / (W * H)));
  const lw = Math.max(1, Math.round(W * s)), lh = Math.max(1, Math.round(H * s));
  const grow = (from, to, r) => { // to = from grown by r (copies of a fixed source, so it doesn't compound)
    const x = to.getContext('2d'); x.globalCompositeOperation = 'copy'; x.drawImage(from, 0, 0); x.globalCompositeOperation = 'source-over';
    if (r < 0.5) return;
    for (let rr = r; rr > 0.4; rr -= Math.max(1, r / 3)) { const n = Math.max(8, Math.ceil(Math.PI * 2 * rr / 1.2)); for (let k = 0; k < n; k++) { const a = k / n * Math.PI * 2; x.drawImage(from, Math.cos(a) * rr, Math.sin(a) * rr); } }
  };
  const A = makeCanvas(lw, lh), B = makeCanvas(lw, lh);
  A.getContext('2d').drawImage(src, 0, 0, lw, lh);
  const gs = Math.max(1, g * s);
  grow(A, B, gs); // lines a little thicker, so a sight line can't slip through a hairline gap
  const bx = B.getContext('2d', { willReadFrequently: true }), id = bx.getImageData(0, 0, lw, lh), d = id.data, N = lw * lh;
  const paint = new Uint8Array(N); for (let i = 0; i < N; i++) paint[i] = d[i * 4 + 3] >= 40 ? 1 : 0;
  const seen = new Uint8Array(N), clear = new Uint8Array(N);
  for (const [dx, dy] of SEE_DIRS) {
    // clear[p]: nothing painted from p to the edge going (dx, dy) — filled in from the edge inwards
    const ys = dy > 0 ? [lh - 1, -1, -1] : [0, lh, 1], xs = dx > 0 ? [lw - 1, -1, -1] : [0, lw, 1];
    for (let y = ys[0]; y !== ys[1]; y += ys[2]) for (let x = xs[0]; x !== xs[1]; x += xs[2]) {
      const i = y * lw + x;
      if (paint[i]) { clear[i] = 0; continue; }
      const nx = x + dx, ny = y + dy;
      const c = nx < 0 || ny < 0 || nx >= lw || ny >= lh ? 1 : clear[ny * lw + nx];
      clear[i] = c; if (c) seen[i]++;
    }
  }
  // a sight line or two slipping in through a gap isn't enough: open space sees the edge 3+ ways
  for (let i = 0; i < N; i++) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = 0; d[i * 4 + 3] = seen[i] >= 3 ? 255 : 0; }
  bx.putImageData(id, 0, 0);
  grow(B, A, gs + 1); // grown back up to the lines
  // and not enclosed: a flood fill from the edges with the lines thickened so gaps up to about
  // twice the border width count as closed
  const g2 = Math.max(gs, (holder._g2 || g) * s), C = makeCanvas(lw, lh), D = makeCanvas(lw, lh);
  C.getContext('2d').drawImage(src, 0, 0, lw, lh); grow(C, D, g2);
  const dx2 = D.getContext('2d', { willReadFrequently: true }), id2 = dx2.getImageData(0, 0, lw, lh), e = id2.data, out = new Uint8Array(N), st = new Int32Array(N);
  let sp = 0;
  const push = (i) => { if (!out[i] && e[i * 4 + 3] < 40) { out[i] = 1; st[sp++] = i; } };
  for (let x = 0; x < lw; x++) { push(x); push((lh - 1) * lw + x); }
  for (let y = 0; y < lh; y++) { push(y * lw); push(y * lw + lw - 1); }
  while (sp) { const i = st[--sp], x = i % lw; if (x > 0) push(i - 1); if (x < lw - 1) push(i + 1); if (i >= lw) push(i - lw); if (i < N - lw) push(i + lw); }
  for (let i = 0; i < N; i++) { e[i * 4] = e[i * 4 + 1] = e[i * 4 + 2] = 0; e[i * 4 + 3] = out[i] ? 255 : 0; }
  dx2.putImageData(id2, 0, 0); grow(D, C, g2 + 1);
  const ax = A.getContext('2d'); ax.globalCompositeOperation = 'destination-in'; ax.drawImage(C, 0, 0); ax.globalCompositeOperation = 'source-over';
  let m = holder._outM;
  if (!m || m.width !== W || m.height !== H) m = holder._outM = makeCanvas(W, H);
  const mx = m.getContext('2d');
  mx.globalCompositeOperation = 'copy'; mx.imageSmoothingEnabled = true; mx.drawImage(A, 0, 0, W, H); mx.globalCompositeOperation = 'source-over';
  holder._outT = performance.now();
  return m;
}
// erase: the border-eraser mask to use (a live stroke's preview while erasing), default the layer's
function fxOf(src, it, holder, key, erase = it.borderErase) {
  let t = holder._fxC;
  if (!t || t.width !== src.width || t.height !== src.height) { t = holder._fxC = makeCanvas(src.width, src.height); holder._fxKey = null; }
  if (key != null && holder._fxKey === key) return t;
  const x = t.getContext('2d', { willReadFrequently: it.express === 'mono' || undefined });
  x.globalCompositeOperation = 'copy'; x.drawImage(src, 0, 0); x.globalCompositeOperation = 'source-over';
  if (it.tint) paintTint(x, t.width, t.height, it.tint, it.tintShade);
  else if (it.express === 'gray' || it.express === 'mono') grayInPlace(x, t.width, t.height, it.express === 'mono');
  if (it.border && it.borderWidth > 0) {
    // outline: the shape grown by the border width (rings of offset copies), in one colour, under the layer
    let b = holder._fxB;
    if (!b || b.width !== t.width || b.height !== t.height) b = holder._fxB = makeCanvas(t.width, t.height);
    const bx = b.getContext('2d'), r = it.borderWidth;
    bx.globalCompositeOperation = 'copy'; bx.drawImage(t, 0, 0); bx.globalCompositeOperation = 'source-over';
    for (let rr = r; rr > 0.5; rr -= Math.max(1.5, r / 4)) {
      const n = Math.max(8, Math.ceil(Math.PI * 2 * rr / 1.8));
      for (let k = 0; k < n; k++) { const a = k / n * Math.PI * 2; bx.drawImage(t, Math.cos(a) * rr, Math.sin(a) * rr); }
    }
    bx.globalCompositeOperation = 'source-in'; bx.fillStyle = it.borderColor || '#ffffff'; bx.fillRect(0, 0, b.width, b.height);
    if (!it.borderInner) {
      // only around the outside: while drawing (a preview every frame) the last mask is reused briefly
      const g = 3; holder._g2 = Math.max(4, Math.round(r));
      const m = key == null && holder._outM && performance.now() - (holder._outT || 0) < 300 ? holder._outM : outsideMask(t, g, holder);
      bx.globalCompositeOperation = 'destination-in'; bx.drawImage(m, 0, 0);
    }
    // the border eraser: painted spots take the border away (the layer's own pixels stay)
    if (erase) { bx.globalCompositeOperation = 'destination-out'; bx.drawImage(erase, 0, 0); }
    bx.globalCompositeOperation = 'source-over'; bx.drawImage(t, 0, 0);
    x.globalCompositeOperation = 'copy'; x.drawImage(b, 0, 0); x.globalCompositeOperation = 'source-over';
  }
  holder._fxKey = key;
  return t;
}
function fxRect(src, it, r) {
  let t = src._fxR;
  if (!t || t.width < r.w || t.height < r.h) t = src._fxR = makeCanvas(Math.max(r.w, 64), Math.max(r.h, 64));
  const x = t.getContext('2d');
  x.globalCompositeOperation = 'copy'; x.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h); x.globalCompositeOperation = 'source-over';
  if (it.tint) paintTint(x, r.w, r.h, it.tint, it.tintShade);
  else if (it.express === 'gray' || it.express === 'mono') { x.save(); x.beginPath(); x.rect(0, 0, r.w, r.h); x.clip(); grayRect(x, r.w, r.h, it.express === 'mono'); x.restore(); }
  return t;
}
function grayRect(x, w, h, mono) {
  const id = x.getImageData(0, 0, w, h), d = id.data;
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue;
    let g = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    if (mono) { g = g < 128 ? 0 : 255; d[i + 3] = d[i + 3] < 110 ? 0 : 255; }
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  x.putImageData(id, 0, 0);
}
function tintRect(src, color, r, shade) {
  let t = src._tintR;
  if (!t || t.width < r.w || t.height < r.h) t = src._tintR = makeCanvas(Math.max(r.w, 64), Math.max(r.h, 64));
  const x = t.getContext('2d');
  x.globalCompositeOperation = 'copy'; x.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h); x.globalCompositeOperation = 'source-over';
  paintTint(x, r.w, r.h, color, shade);
  return t;
}

// ───────── comic panels ─────────
// A panel is a rectangle {x, y, w, h} plus optional style: sk = vertical offsets of its corners
// [top-left, top-right, bottom-right, bottom-left] (slanted cuts), r = corner radius,
// style = solid | rounded | double | dashed | rough | none.
// p.pts = [[x, y], …]: a free-shaped panel (polygon / freehand / cut) — x, y, w, h hold its bounds.
export function panelCorners(p, inset = 0) {
  if (p.pts) {
    if (!inset) return p.pts;
    let cx = 0, cy = 0; for (const [x, y] of p.pts) { cx += x; cy += y; } cx /= p.pts.length; cy /= p.pts.length;
    return p.pts.map(([x, y]) => { const d = Math.hypot(x - cx, y - cy) || 1; return [x - (x - cx) / d * inset, y - (y - cy) / d * inset]; });
  }
  const k = p.sk || [0, 0, 0, 0], i = inset;
  return [[p.x + i, p.y + k[0] + i], [p.x + p.w - i, p.y + k[1] + i], [p.x + p.w - i, p.y + p.h + k[2] - i], [p.x + i, p.y + p.h + k[3] - i]];
}
export function panelShape(ctx, p, inset = 0, newPath = false) {
  if (newPath) ctx.beginPath();
  const c = panelCorners(p, inset), n = c.length;
  let r = Math.max(0, Math.min((p.r ?? (p.style === 'rounded' ? 36 : 0)) - inset * 0.5, p.w / 2 - inset, Math.abs(p.h) / 2 - inset));
  if (r && p.pts) { let e = Infinity; for (let k = 0; k < n; k++) { const a = c[k], b = c[(k + 1) % n]; e = Math.min(e, Math.hypot(b[0] - a[0], b[1] - a[1]) / 2); } r = Math.min(r, e); }
  if (!r || p.free) { ctx.moveTo(c[0][0], c[0][1]); for (let k = 1; k < n; k++) ctx.lineTo(c[k][0], c[k][1]); ctx.closePath(); return; }
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const m = mid(c[n - 1], c[0]); ctx.moveTo(m[0], m[1]);
  for (let k = 0; k < n; k++) ctx.arcTo(c[k][0], c[k][1], c[(k + 1) % n][0], c[(k + 1) % n][1], r);
  ctx.closePath();
}
// hand-drawn outline: the shape traced with a small steady wobble (same every redraw)
function roughPath(ctx, p, amp) {
  const c = panelCorners(p); let seed = 0;
  for (const ch of String(p.id || 'p')) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5);
  ctx.beginPath();
  for (let k = 0; k < c.length; k++) {
    const a = c[k], b = c[(k + 1) % c.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(2, Math.round(len / 60));
    const nx = -(b[1] - a[1]) / (len || 1), ny = (b[0] - a[0]) / (len || 1);
    for (let j = 0; j <= n; j++) { const t = j / n, o = (j === 0 || j === n) ? rnd() * amp * 0.4 : rnd() * amp; const x = a[0] + (b[0] - a[0]) * t + nx * o, y = a[1] + (b[1] - a[1]) * t + ny * o; if (k === 0 && j === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }
  }
  ctx.closePath();
}
export function drawPanelBorder(ctx, p, width, color, defStyle = 'solid') {
  const st = p.style || defStyle;
  if (st === 'none' || width <= 0) return;
  ctx.save(); ctx.strokeStyle = color; ctx.lineJoin = 'round';
  if (st === 'rough') { ctx.lineWidth = width; roughPath(ctx, p, Math.max(2, width * 0.6)); ctx.stroke(); ctx.restore(); return; }
  // stroke inside the panel edge only (clip to the shape, double width)
  panelShape(ctx, p, 0, true); ctx.clip();
  if (st === 'dashed') ctx.setLineDash([width * 4, width * 2.5]);
  if (st === 'double') {
    ctx.lineWidth = width * 0.9; panelShape(ctx, p, 0, true); ctx.stroke();
    ctx.lineWidth = width * 0.9; panelShape(ctx, p, width * 1.4, true); ctx.stroke();
  } else { ctx.lineWidth = width * 2; panelShape(ctx, p, 0, true); ctx.stroke(); }
  ctx.restore();
}

// a layer made as one solid colour that still is one (checked again whenever its pixels change)
function solidFill(l) {
  if (!l.fill || l.type !== 'raster' || !l.canvas) return null;
  const c = l.canvas, v = c._ver || 0;
  if (l._fillVer !== v) {
    l._fillVer = v; l._fillOk = false;
    try {
      const d = c.getContext('2d', { willReadFrequently: false }).getImageData(0, 0, c.width, c.height).data;
      const r = parseInt(l.fill.slice(1, 3), 16), g = parseInt(l.fill.slice(3, 5), 16), b = parseInt(l.fill.slice(5, 7), 16);
      let ok = true; for (let i = 0; i < d.length; i += 4) if (d[i + 3] !== 255 || Math.abs(d[i] - r) > 1 || Math.abs(d[i + 1] - g) > 1 || Math.abs(d[i + 2] - b) > 1) { ok = false; break; }
      l._fillOk = ok;
    } catch (e) { l._fillOk = false; }
  }
  return l._fillOk ? l.fill : null;
}
export class Layer {
  constructor(w, h, o = {}) {
    this.id = o.id || uid();
    this.type = o.type || 'raster';
    this.name = o.name || 'Layer';
    this.visible = o.visible ?? true;
    this.opacity = o.opacity ?? 1;
    this.blend = o.blend || 'source-over';
    this.alphaLock = !!o.alphaLock;
    this.tint = o.tint || null;
    this.tintShade = !!o.tintShade;
    this.borderInner = !!o.borderInner;
    this.clip = !!o.clip;
    this.fill = o.fill || null; // made as one solid colour (a colouring stack layer): drawn fast while it stays one
    this.reference = !!o.reference;
    this.panelMask = !!o.panelMask;
    this.locked = !!o.locked;
    // Groups: a 'group' item sits directly above its members, which carry its id.
    this.groupId = o.groupId || null;
    this.collapsed = !!o.collapsed;
    this.private = !!o.private; // hidden from the time-lapse (Procreate's "private photo")
    // Clip Studio layer options
    this.draft = !!o.draft;                 // draft layer: shown, but left out of exports and fill references
    this.express = o.express || 'color';    // expression colour: color | gray | mono
    this.border = !!o.border;               // border effect (outline)
    this.borderWidth = o.borderWidth ?? 4;
    this.borderColor = o.borderColor || '#ffffff';
    this.borderErase = null;             // border eraser mask (made on first use): where the border is taken away
    if (this.type === '3d') { this.scene3d = o.scene3d || null; this.models = o.models || new Map(); }
    if (this.type === 'raster' || this.type === '3d') {
      this.canvas = makeCanvas(w, h);
      // Safari returns no context when its canvas memory is exhausted
      if (!this.canvas.getContext('2d')) { this.canvas.width = this.canvas.height = 0; throw new Error('OUT_OF_MEMORY'); }
    }
    if (this.type === 'frames') {
      this.panels = o.panels || [];
      this.border = o.border ?? 6;
      this.borderColor = o.borderColor || '#111111';
    }
    if (this.type === 'balloons') this.balloons = o.balloons || [];
  }
  ensureBorderErase() {
    const c = this.canvas;
    if (!this.borderErase || this.borderErase.width !== c.width || this.borderErase.height !== c.height) this.borderErase = makeCanvas(c.width, c.height);
    this.borderErase._used = true;
    return this.borderErase;
  }
  get isRaster() { return this.type === 'raster'; }
  get hasPixels() { return this.type === 'raster' || this.type === '3d'; }
}

export class Track {
  constructor(o = {}) {
    this.id = o.id || uid();
    this.type = 'track';
    this.name = o.name || 'Track';
    this.visible = o.visible ?? true;
    this.opacity = o.opacity ?? 1;
    this.blend = o.blend || 'source-over';
    this.alphaLock = !!o.alphaLock;
    this.tint = o.tint || null;
    this.tintShade = !!o.tintShade;
    this.clip = !!o.clip;
    this.reference = !!o.reference;
    this.private = !!o.private;
    this.draft = !!o.draft;     // shown while working, left out of exports (exercise guides)
    this.locked = !!o.locked;
    this.cels = [];   // {id, start, dur, canvas}
    this.keys = o.keys || [];   // {f, x, y, s, r, o, ease}
  }
  get isRaster() { return true; }
  get hasPixels() { return true; }
  celAt(f) { return this.cels.find((c) => f >= c.start && f < c.start + c.dur) || null; }
  sortCels() { this.cels.sort((a, b) => a.start - b.start); }
  transformAt(f) {
    const k = this.keys;
    if (!k.length) return { x: 0, y: 0, s: 1, r: 0, o: 1 };
    if (f <= k[0].f) return k[0];
    const last = k[k.length - 1];
    if (f >= last.f) return last;
    let i = 0; while (k[i + 1].f < f) i++;
    const a = k[i], b = k[i + 1];
    let t = (f - a.f) / (b.f - a.f);
    if (a.ease === 'smooth') t = t * t * (3 - 2 * t);
    else if (a.ease === 'hold') t = 0;
    const L = (p, q) => p + (q - p) * t;
    return { x: L(a.x, b.x), y: L(a.y, b.y), s: L(a.s, b.s), r: L(a.r, b.r), o: L(a.o, b.o) };
  }
  setKey(f, t) {
    const i = this.keys.findIndex((k) => k.f === f);
    const key = { f, x: t.x, y: t.y, s: t.s, r: t.r, o: t.o, ease: t.ease || (i >= 0 ? this.keys[i].ease : 'smooth') };
    if (i >= 0) this.keys[i] = key; else { this.keys.push(key); this.keys.sort((a, b) => a.f - b.f); }
  }
}

// Doc-space → track-local matrix (track transforms pivot on the canvas centre).
export function trackMatrix(t, w, h) {
  return new DOMMatrix().translate(t.x + w / 2, t.y + h / 2).rotate(t.r).scale(t.s).translate(-w / 2, -h / 2);
}
const isIdentity = (t) => !t || (t.x === 0 && t.y === 0 && t.s === 1 && t.r === 0);

export class Doc {
  constructor(o = {}) {
    this.id = o.id || uid();
    this.name = o.name || 'Untitled';
    this.mode = o.mode || 'paint';
    this.width = o.width || 2048;
    this.height = o.height || 2048;
    this.bg = o.bg || '#ffffff';
    this.bgVisible = o.bgVisible ?? true;
    this.layers = [];
    this.tracks = [];
    this.active = 0;
    this.playhead = 0;
    this.anim = Object.assign({ fps: 12, length: 24, loop: 'loop', onion: { on: true, before: 2, after: 1, opacity: 0.35 } }, o.anim || {});
    this.webtoon = Object.assign({ sliceHeight: 1280, gutter: 60 }, o.webtoon || {});
    this._tmp = [];
    this.created = o.created || Date.now();
    this.folder = o.folder || null;
    this.timelapse = o.timelapse || null;
    // palettes made from pictures inserted into this project (kept with the file)
    this.projPalettes = Array.isArray(o.projPalettes) ? o.projPalettes : [];
    // perspective guide (vanishing points, horizon, snapping) — see perspective.js
    this.persp = o.persp || null;
    this.last3D = o.last3D || null; // the 3D layer the 3D tool goes back to
  }

  static create({ name, mode, width, height, bg }) {
    const d = new Doc({ name, mode, width, height, bg });
    if (mode === 'animate') {
      const t = new Track({ name: 'Track 1' });
      d.tracks.push(t);
      d.addCel(t, 0, 1);
    } else if (mode === 'webtoon') {
      d.layers.push(new Layer(width, height, { name: 'Colors', panelMask: true }));
      d.layers.push(new Layer(width, height, { name: 'Line art', panelMask: true }));
      d.layers.push(new Layer(width, height, { type: 'frames', name: 'Panels' }));
      d.layers.push(new Layer(width, height, { type: 'balloons', name: 'Balloons & Text' }));
      d.active = 1;
    } else {
      d.layers.push(new Layer(width, height, { name: 'Layer 1' }));
    }
    return d;
  }

  get items() { return this.mode === 'animate' ? this.tracks : this.layers; }
  get activeItem() { return this.items[this.active] || null; }
  get pixelBytes() { return this.width * this.height * 4; }
  rasterCount() {
    if (this.mode === 'animate') return this.tracks.reduce((n, t) => n + t.cels.length, 0);
    return this.layers.filter((l) => l.hasPixels).length;
  }
  framesLayer() { return this.layers.find((l) => l.type === 'frames'); }
  panels() { const f = this.framesLayer(); return f && f.visible ? f.panels : []; }

  addCel(track, start, dur = 1) {
    const cel = { id: uid(), start, dur, canvas: drawingCanvas(this.width, this.height) };
    track.cels.push(cel); track.sortCels();
    return cel;
  }

  // Where brush strokes land, plus the doc→local mapping.
  isLocked(it) {
    if (!it) return false;
    if (it.locked) return true;
    const g = it.groupId && this.items.find((x) => x.id === it.groupId);
    return !!(g && g.locked);
  }
  getTarget(create = true) {
    const it = this.activeItem;
    if (!it) return null;
    if (this.mode === 'animate' && this.isLocked(it)) return null;
    if (this.mode === 'animate') {
      let cel = it.celAt(this.playhead);
      if (!cel) { if (!create) return null; cel = this.addCel(it, this.playhead, 1); }
      const t = it.transformAt(this.playhead);
      const m = trackMatrix(t, this.width, this.height);
      const inv = m.inverse();
      return {
        canvas: cel.canvas, layer: it, cel, scale: t.s || 1, matrix: isIdentity(t) ? null : m,
        toLocal: (x, y) => { const p = inv.transformPoint({ x, y }); return { x: p.x, y: p.y }; },
      };
    }
    if (!it.isRaster || this.isLocked(it)) return null;
    return { canvas: it.canvas, layer: it, scale: 1, matrix: null, toLocal: (x, y) => ({ x, y }) };
  }

  // A drawing whose canvas got no memory takes no paint (see canvasAlive): give it a working one,
  // with the picture last saved from it. Returns false when there is no memory for that either.
  async reviveTarget(tg) {
    const old = tg.canvas, img = old._blob ? await readImage(old._blob) : null, c = drawingCanvas(this.width, this.height);
    if (!canvasAlive(c)) return false;
    if (img) { c.getContext('2d').drawImage(img.canvas, 0, 0); img.canvas.width = img.canvas.height = 0; seedBlob(c, old._blob); }
    for (const it of this.items) { if (it.canvas === old) it.canvas = c; for (const k of it.cels || []) if (k.canvas === old) k.canvas = c; }
    return true;
  }

  // Scratch canvas covering only rectangle reg (doc px): drawn with a translate(-reg.x, -reg.y),
  // so a clipping group repainted for a small changed area works on small images.
  tmpR(i, reg) {
    this._tmpR ||= [];
    let c = this._tmpR[i];
    if (!c) c = this._tmpR[i] = makeCanvas(reg.w, reg.h);
    if (c.width !== reg.w || c.height !== reg.h) { c.width = reg.w; c.height = reg.h; }
    const x = c.getContext('2d');
    x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
    x.clearRect(0, 0, c.width, c.height);
    x.setTransform(1, 0, 0, 1, -reg.x, -reg.y);
    return c;
  }
  // reg: only that doc-space rectangle is cleared and drawn (clip path set on the context)
  tmp(i, reg = null) {
    let c = this._tmp[i];
    if (!c || c.width !== this.width || c.height !== this.height) c = this._tmp[i] = makeCanvas(this.width, this.height);
    const x = c.getContext('2d');
    x.restore(); x.save(); // drop a clip left from the previous use
    x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
    if (reg) { x.clearRect(reg.x, reg.y, reg.w, reg.h); x.beginPath(); x.rect(reg.x, reg.y, reg.w, reg.h); x.clip(); }
    else x.clearRect(0, 0, c.width, c.height);
    return c;
  }

  // Source canvas + matrix + opacity for a raster-ish item at a given frame.
  // preview(canvas) may substitute a canvas; overlay(canvas) may add a live stroke on top.
  source(it, frame, preview, overlay) {
    let c, matrix = null, alpha = 1;
    if (it.type === 'track') {
      const cel = it.celAt(frame);
      if (!cel) return null;
      const t = it.transformAt(frame);
      c = cel.canvas; matrix = isIdentity(t) ? null : trackMatrix(t, this.width, this.height); alpha = t.o ?? 1;
    } else if (it.type === '3d' && it._live) {
      return { canvas: it._live, matrix: null, alpha: 1, overlay: null, size: [this.width, this.height] };
    } else if (it.type === 'raster' || it.type === '3d') c = it.canvas;
    else return null;
    const pv = preview && preview(c), ov = overlay ? overlay(c) : null;
    if (it.tint && !(it.border && it.borderWidth > 0)) {
      // live preview canvases change every frame; the layer itself only when its version does
      const canvas = pv ? tintOf(pv, it.tint, pv, null, it.tintShade) : tintOf(c, it.tint, c, (c._ver || 0) + ':' + it.tint + ':' + !!it.tintShade, it.tintShade);
      return { canvas, matrix, alpha, overlay: ov ? { ...ov, tint: it.tint, tintShade: it.tintShade } : null };
    }
    if (hasFx(it)) {
      // erasing the border: the eraser's live stroke stands in for the mask while it is drawn
      const pe = it.borderErase && preview ? preview(it.borderErase) : null;
      const canvas = pe ? fxOf(c, it, c, null, pe) : pv ? fxOf(pv, it, pv, null) : fxOf(c, it, c, (c._ver || 0) + ':' + fxKey(it));
      return { canvas, matrix, alpha, overlay: ov ? { ...ov, fx: it } : null };
    }
    return { canvas: pv || c, matrix, alpha, overlay: ov };
  }

  drawSource(ctx, src) {
    if (src.matrix) { ctx.save(); const m = src.matrix; ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f); }
    if (src.size) ctx.drawImage(src.canvas, 0, 0, src.size[0], src.size[1]);
    else ctx.drawImage(src.canvas, 0, 0);
    if (src.overlay) {
      const a = ctx.globalAlpha;
      ctx.globalAlpha = a * src.overlay.alpha;
      const r = src.overlay.rect;
      if (src.overlay.tint || src.overlay.fx) {
        const rr = r || { x: 0, y: 0, w: src.overlay.canvas.width, h: src.overlay.canvas.height };
        if (rr.w > 0 && rr.h > 0) ctx.drawImage(src.overlay.tint ? tintRect(src.overlay.canvas, src.overlay.tint, rr, src.overlay.tintShade) : fxRect(src.overlay.canvas, src.overlay.fx, rr), 0, 0, rr.w, rr.h, rr.x, rr.y, rr.w, rr.h);
      } else if (r) { if (r.w > 0 && r.h > 0) ctx.drawImage(src.overlay.canvas, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h); }
      else ctx.drawImage(src.overlay.canvas, 0, 0);
      ctx.globalAlpha = a;
    }
    if (src.matrix) ctx.restore();
  }

  panelPath(ctx) {
    ctx.beginPath();
    for (const p of this.panels()) panelShape(ctx, p);
  }

  // Draws the stack into ctx (whose transform maps doc px → target px).
  // o.from / o.to restrict it to a slice of the items (used for render caches).
  composite(ctx, o = {}) {
    const frame = o.frame ?? this.playhead;
    const preview = o.preview || null, overlay = o.overlay || null;
    const items = this.items;
    const from = o.from ?? 0, to = o.to ?? items.length;
    if (o.bg !== false && this.bgVisible) { ctx.fillStyle = this.bg; ctx.fillRect(0, 0, this.width, this.height); }
    if (o.underlay) o.underlay(ctx);
    // an animation's 3D layers: under all the tracks; hidden ones only while being posed
    if (this.mode === 'animate' && from === 0) for (const L of this.layers) {
      if (L.type !== '3d' || !(L.visible || (L._editing && !o.export))) continue;
      if ((o.filter && !o.filter(L)) || (L.draft && o.drafts === false)) continue; // hidden from the time-lapse / left out of exports
      if (hooks.frame3d && L.scene3d && (L.scene3d.objects.some((x) => x.motion) || (L.scene3d.shots || []).length)) hooks.frame3d(L, this, frame, o); // a figure playing a motion
      const src = this.source(L, frame, null, null); if (!src) continue;
      ctx.save(); ctx.globalAlpha = L.opacity ?? 1; this.drawSource(ctx, src); ctx.restore();
    }
    const groups = this.groupMap();
    for (let i = from; i < to; i++) {
      const it = items[i];
      if (it.type === 'group') {
        // clipping layers right above a folder clip to the folder's contents
        if (it.visible && items[i + 1] && items[i + 1].clip && (!o.filter || o.filter(it))) this.drawFolderClips(ctx, i, o);
        continue;
      }
      const grp = it.groupId ? groups.get(it.groupId) : null;
      if (grp && !grp.visible) continue;
      const gAlpha = grp ? grp.opacity : 1;
      if (it.clip && this.clipBase(i) >= 0) continue;
      const clips = [];
      if (it.hasPixels) for (let j = i + 1; j < items.length && items[j].clip; j++) clips.push(items[j]);
      if (!it.visible || (o.filter && !o.filter(it)) || (it.draft && o.drafts === false)) continue;
      if (it.type === 'frames' || it.type === 'balloons') {
        ctx.save(); ctx.globalAlpha = gAlpha;
        if (it.type === 'frames') this.drawFrames(ctx, it);
        else { ctx.globalAlpha *= it.opacity; drawBalloons(ctx, it.balloons, o.selectedBalloon); }
        ctx.restore(); continue;
      }
      const src = this.source(it, frame, preview, overlay);
      if (!src) continue;
      const visClips = clips.filter((c) => c.visible);
      const masked = it.panelMask && this.panels().length;
      ctx.save();
      // panel masks are a clip path on the destination — no off-screen passes
      if (masked) { this.panelPath(ctx); ctx.clip(); }
      const custom = isCustomBlend(it.blend);
      // o.region (doc px): only that part changed — off-screen group work is limited to it
      const reg = o.region || null;
      const devRect = (c) => { if (!reg) return null; const m = c.getTransform(), xs = [], ys = []; for (const [x, y] of [[reg.x, reg.y], [reg.x + reg.w, reg.y], [reg.x, reg.y + reg.h], [reg.x + reg.w, reg.y + reg.h]]) { xs.push(m.a * x + m.c * y + m.e); ys.push(m.b * x + m.d * y + m.f); } const x0 = Math.max(0, Math.floor(Math.min(...xs)) - 1), y0 = Math.max(0, Math.floor(Math.min(...ys)) - 1); return { x: x0, y: y0, w: Math.min(c.canvas.width, Math.ceil(Math.max(...xs)) + 1) - x0, h: Math.min(c.canvas.height, Math.ceil(Math.max(...ys)) + 1) - y0 }; };
      ctx.globalAlpha = it.opacity * src.alpha * gAlpha; ctx.globalCompositeOperation = custom ? 'source-over' : it.blend;
      if (!visClips.length) {
        if (custom) blendDraw(ctx, it.blend, (l) => this.drawSource(l, src), devRect(ctx)); else this.drawSource(ctx, src);
        ctx.restore();
        continue;
      }
      // Group: base + clipping masks rendered off-screen.
      const G = reg ? this.tmpR(0, reg) : this.tmp(0), g = G.getContext('2d');
      const at = reg ? [reg.x, reg.y] : [0, 0]; // where a scratch canvas sits in doc space
      this.drawSource(g, src);
      // a colouring stack (every clipping layer one solid colour): all of it in one GPU pass
      const fills = visClips.map((c) => { const col = solidFill(c); if (!col) return null; const cs = this.source(c, frame, preview, overlay); return cs && cs.canvas === c.canvas && !cs.matrix && !cs.overlay ? [col, c.blend, c.opacity * cs.alpha] : null; });
      if (fills.every(Boolean) && applyStack(G, fills.reverse())) {
        const put0 = (c) => (reg ? c.drawImage(G, 0, 0, reg.w, reg.h, reg.x, reg.y, reg.w, reg.h) : c.drawImage(G, 0, 0));
        if (custom) blendDraw(ctx, it.blend, put0, devRect(ctx)); else put0(ctx);
        ctx.restore();
        continue;
      }
      for (const c of visClips) {
        const cs = this.source(c, frame, preview, overlay); if (!cs) continue;
        if (c.blend === 'source-over') {
          // normal clipping: paint atop the group — keeps the base's alpha exactly and
          // shows the clip layer's own colour (no base colour bleeding through soft edges)
          g.globalCompositeOperation = 'source-atop';
          g.globalAlpha = c.opacity * cs.alpha;
          this.drawSource(g, cs);
        } else {
          // blend-mode clipping: compute blend(group, clip) off-screen, keep it only where the
          // clip layer has paint, then lay that atop the group (so the group's alpha is exact)
          const T = reg ? this.tmpR(1, reg) : this.tmp(1), t = T.getContext('2d'), a = c.opacity * cs.alpha;
          t.drawImage(G, ...at);
          if (isCustomBlend(c.blend)) { t.globalAlpha = a; blendDraw(t, c.blend, (l) => this.drawSource(l, cs), reg ? { x: 0, y: 0, w: reg.w, h: reg.h } : null); t.globalAlpha = 1; }
          else { t.globalCompositeOperation = c.blend; t.globalAlpha = a; this.drawSource(t, cs); }
          // keep it where the clip layer has paint (its opacity is already in the blend above)
          t.globalAlpha = 1; t.globalCompositeOperation = 'destination-in'; this.drawSource(t, cs);
          g.globalCompositeOperation = 'source-atop'; g.drawImage(T, ...at);
        }
        g.globalCompositeOperation = 'source-over'; g.globalAlpha = 1;
      }
      const put = (c) => (reg ? c.drawImage(G, 0, 0, reg.w, reg.h, reg.x, reg.y, reg.w, reg.h) : c.drawImage(G, 0, 0));
      if (custom) blendDraw(ctx, it.blend, put, devRect(ctx));
      else put(ctx);
      ctx.restore();
    }
  }

  drawFolderClips(ctx, hi, o) {
    const items = this.items, reg = o.region || null, [bs] = this.blockOf(hi);
    if (bs >= hi) return; // empty folder
    const frame = o.frame ?? this.playhead;
    // mask: what the folder's layers show (same drawing as the canvas, without background)
    const M = reg ? this.tmpR(2, reg) : this.tmp(2), mx = M.getContext('2d');
    this.composite(mx, { ...o, from: bs, to: hi, bg: false, underlay: null });
    const T = reg ? this.tmpR(3, reg) : this.tmp(3), t = T.getContext('2d');
    const at = reg ? [reg.x, reg.y] : [0, 0];
    // a colouring stack (every clipping layer one solid colour): the folder's picture coloured in one GPU pass
    {
      const fills = []; let ok = true;
      for (let j = hi + 1; j < items.length && items[j].clip; j++) {
        const c = items[j];
        if (!c.visible || (o.filter && !o.filter(c)) || (c.draft && o.drafts === false)) continue;
        const col = solidFill(c), cs = col && this.source(c, frame, o.preview || null, o.overlay || null);
        if (!cs || cs.canvas !== c.canvas || cs.matrix || cs.overlay) { ok = false; break; }
        fills.push([col, c.blend, c.opacity * cs.alpha]);
      }
      if (ok && fills.length) {
        t.save(); t.setTransform(1, 0, 0, 1, 0, 0); t.clearRect(0, 0, T.width, T.height); t.restore();
        t.drawImage(M, ...at);
        if (applyStack(T, fills.reverse())) {
          ctx.save(); ctx.globalCompositeOperation = 'source-over';
          if (reg) ctx.drawImage(T, 0, 0, reg.w, reg.h, reg.x, reg.y, reg.w, reg.h); else ctx.drawImage(T, 0, 0);
          ctx.restore();
          return;
        }
      }
    }
    for (let j = hi + 1; j < items.length && items[j].clip; j++) {
      const c = items[j];
      if (!c.visible || (o.filter && !o.filter(c)) || (c.draft && o.drafts === false)) continue;
      const cs = this.source(c, frame, o.preview || null, o.overlay || null); if (!cs) continue;
      // T is reused per layer: clear the drawn area again
      t.save(); t.setTransform(1, 0, 0, 1, 0, 0); t.clearRect(0, 0, T.width, T.height); t.restore();
      t.globalCompositeOperation = 'source-over'; t.globalAlpha = c.opacity * cs.alpha; this.drawSource(t, cs);
      t.globalAlpha = 1; t.globalCompositeOperation = 'destination-in'; t.drawImage(M, ...at); t.globalCompositeOperation = 'source-over';
      const put = (k) => (reg ? k.drawImage(T, 0, 0, reg.w, reg.h, reg.x, reg.y, reg.w, reg.h) : k.drawImage(T, 0, 0));
      ctx.save();
      if (isCustomBlend(c.blend)) blendDraw(ctx, c.blend, put, null);
      else { ctx.globalCompositeOperation = c.blend || 'source-over'; put(ctx); }
      ctx.restore();
    }
  }

  // [start, end) of the active item's clipping group.
  activeGroup() {
    const items = this.items, a = this.active;
    if (!items[a]) return [0, 0];
    let s = a;
    if (items[a].clip) { const b = this.clipBase(a); if (b >= 0) s = b; }
    // a folder with clipping layers on top: the folder's contents and those layers go together
    let head = items[s].type === 'group' ? s : -1;
    if (head < 0 && items[s].groupId) { const h = items.findIndex((x) => x.id === items[s].groupId); if (h >= 0 && items[h + 1] && items[h + 1].clip) head = h; }
    if (head >= 0 && items[head + 1] && items[head + 1].clip) {
      let e = head + 1; while (e < items.length && items[e].clip) e++;
      return [Math.min(s, this.blockOf(head)[0]), Math.max(e, a + 1)];
    }
    let e = s + 1;
    if (items[s].hasPixels) while (e < items.length && items[e].clip) e++;
    return [s, Math.max(e, a + 1)];
  }
  // Items above can be pre-flattened only if they all blend normally.
  canFlattenRange(from, to) {
    const items = this.items;
    for (let i = from; i < to; i++) {
      const it = items[i];
      if (it.visible && !it.clip && (it.type === 'raster' || it.type === 'track') && it.blend !== 'source-over') return false;
    }
    return true;
  }

  groupMap() {
    const m = new Map();
    for (const it of this.layers) if (it.type === 'group') m.set(it.id, it);
    return m;
  }
  // [start, end] indices of a group's block (members + header) or of a single item
  blockOf(i) {
    const items = this.items, it = items[i];
    if (!it || it.type !== 'group') return [i, i];
    let s = i;
    while (s > 0 && items[s - 1].groupId === it.id) s--;
    return [s, i];
  }

  clipBase(i) {
    const items = this.items;
    for (let j = i - 1; j >= 0; j--) {
      // a folder works as a base too: the clipping layer clips to everything inside it
      if (!items[j].clip) return items[j].hasPixels || items[j].type === 'group' ? j : -1;
    }
    return -1;
  }

  drawFrames(ctx, layer) {
    ctx.save();
    ctx.globalAlpha *= layer.opacity;
    for (const p of layer.panels) {
      if (p.fill) { ctx.fillStyle = p.fill; panelShape(ctx, p, 0, true); ctx.fill(); }
      drawPanelBorder(ctx, p, layer.border, layer.borderColor, layer.panelStyle || 'solid');
    }
    ctx.restore();
  }

  // Flattened image (doc size) — used for export, thumbnails, color picking.
  flatten(o = {}) {
    const c = makeCanvas(o.width || this.width, o.height || this.height);
    const x = c.getContext('2d');
    x.scale(c.width / this.width, c.height / this.height);
    // exports, thumbnails and fill references leave draft layers out (like Clip Studio)
    this.composite(x, { drafts: false, ...o });
    return c;
  }

  // ── serialization ──
  async serialize() {
    const out = {
      v: 1, id: this.id, name: this.name, mode: this.mode, width: this.width, height: this.height,
      bg: this.bg, bgVisible: this.bgVisible, active: this.active, playhead: this.playhead,
      anim: this.anim, webtoon: this.webtoon, created: this.created, folder: this.folder, timelapse: this.timelapse, projPalettes: this.projPalettes, persp: this.persp, last3D: this.last3D || null, layers: [], tracks: [],
    };
    for (const l of this.layers) {
      if (l._preview) continue; // a colouring stack being previewed isn't saved
      const o = {}; for (const k of LAYER_PROPS) o[k] = l[k];
      if (l.type === 'raster' || l.type === '3d') o.png = blobFor(l.canvas); // encoded in parallel below
      if (l.type === 'raster' && l.borderErase && l.borderErase._used) o.bePng = blobFor(l.borderErase);
      if (l.type === '3d') { o.scene3d = l.scene3d; o.models = [...l.models.values()]; }
      if (l.type === 'frames') Object.assign(o, { panels: l.panels, border: l.border, borderColor: l.borderColor });
      if (l.type === 'balloons') o.balloons = l.balloons;
      out.layers.push(o);
    }
    for (const t of this.tracks) {
      const o = { id: t.id, name: t.name, visible: t.visible, opacity: t.opacity, blend: t.blend, alphaLock: t.alphaLock, clip: t.clip, private: t.private, draft: t.draft, locked: t.locked, tint: t.tint || null, tintShade: !!t.tintShade, keys: t.keys, cels: [] };
      for (const c of t.cels) o.cels.push({ start: c.start, dur: c.dur, png: blobFor(c.canvas) });
      out.tracks.push(o);
    }
    // all layer PNGs encode at once across the worker cores
    await Promise.all([...out.layers, ...out.tracks.flatMap((t) => t.cels)].filter((x) => x.png).map(async (x) => { x.png = await x.png; }));
    await Promise.all(out.layers.filter((x) => x.bePng).map(async (x) => { x.bePng = await x.bePng; }));
    return out;
  }

  static async deserialize(o) {
    const d = new Doc(o);
    for (const lo of o.layers || []) {
      const l = new Layer(d.width, d.height, lo);
      if (l.type === '3d') {
        l.scene3d = lo.scene3d;
        l.models = new Map();
        for (const m of lo.models || []) { const blob = await asBlob(m.blob); l.models.set(m.id, { ...m, blob: blob ? new Blob([await blob.arrayBuffer().catch(() => new ArrayBuffer(0))], { type: blob.type }) : blob }); }
      }
      if ((l.type === 'raster' || l.type === '3d') && lo.png) {
        const img = await readImage(lo.png);
        if (img) { l.canvas.getContext('2d').drawImage(img.canvas, 0, 0); seedBlob(l.canvas, img.blob); } else (d.unreadable ||= []).push(l.name);
      }
      if (l.type === 'raster' && lo.bePng) { const img = await readImage(lo.bePng); if (img) l.ensureBorderErase().getContext('2d').drawImage(img.canvas, 0, 0); }
      d.layers.push(l);
    }
    for (const to of o.tracks || []) {
      const t = new Track(to);
      if (t.name === 'Guide (help)' && to.draft == null) t.draft = t.locked = true; // guides saved before tracks had the flag
      for (const co of to.cels) {
        const cel = d.addCel(t, co.start, co.dur);
        if (co.png) {
          const img = await readImage(co.png);
          if (img) { cel.canvas.getContext('2d').drawImage(img.canvas, 0, 0); seedBlob(cel.canvas, img.blob); } else (d.unreadable ||= []).push(t.name + ' frame ' + (co.start + 1));
        }
      }
      d.tracks.push(t);
    }
    d.active = Math.min(o.active || 0, Math.max(0, d.items.length - 1));
    d.playhead = o.playhead || 0;
    return d;
  }

  // Portable single-file project (.inkwell = JSON with embedded PNGs)
  async toFile() {
    const s = await this.serialize();
    const conv = async (x) => (x instanceof Blob ? await blobToDataURL(x) : x);
    for (const l of s.layers) {
      if (l.png) l.png = await conv(l.png);
      if (l.bePng) l.bePng = await conv(l.bePng);
      if (l.models) l.models = await Promise.all(l.models.map(async (m) => ({ ...m, blob: await conv(m.blob) })));
    }
    for (const t of s.tracks) for (const c of t.cels) c.png = await conv(c.png);
    return new Blob([JSON.stringify(s)], { type: 'application/json' });
  }

  resize(newW, newH, anchorY = 0) {
    const move = (c) => {
      const n = makeCanvas(newW, newH);
      n.getContext('2d').drawImage(c, 0, anchorY);
      return n;
    };
    for (const l of this.layers) {
      if (l.type === 'raster' || l.type === '3d') l.canvas = move(l.canvas);
      if (anchorY && l.type === 'frames') for (const p of l.panels) p.y += anchorY;
      if (anchorY && l.type === 'balloons') for (const b of l.balloons) { b.y += anchorY; if (b.tail) b.tail.y += anchorY; }
    }
    for (const t of this.tracks) for (const c of t.cels) c.canvas = move(c.canvas);
    this.width = newW; this.height = newH; this._tmp = [];
  }
}

async function asBlob(x) { return x instanceof Blob ? x : x && typeof x === 'object' && x.bytes ? new Blob([x.bytes], { type: x.type || 'image/png' }) : dataURLToBlob(x); }
// Decode a stored layer image. A Blob that can't be read (WebKit storage bug) is retried as a fresh
// copy; if that fails too the caller gets null and the rest of the drawing still opens.
async function readImage(x) {
  const b = await asBlob(x);
  try { return { canvas: await blobToCanvas(b), blob: b }; } catch { /* retry below */ }
  try { const fresh = new Blob([await b.arrayBuffer()], { type: b.type || 'image/png' }); return { canvas: await blobToCanvas(fresh), blob: fresh }; } catch { return null; }
}

// ───────── speech balloons ─────────
// Fonts that ship with iPadOS (with fallbacks elsewhere). 'custom:<family>' = an imported font.
export const BALLOON_FONTS = {
  comic: '"Comic Neue", "Chalkboard SE", "Comic Sans MS", "Marker Felt", sans-serif',
  sans: '-apple-system, "SF Pro Text", "Helvetica Neue", Arial, sans-serif',
  rounded: 'ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  bold: '"Arial Black", "Helvetica Neue", Impact, sans-serif',
  marker: '"Marker Felt", "Chalkboard SE", fantasy',
  hand: 'Noteworthy, "Bradley Hand", "Segoe Print", cursive',
  typewriter: '"American Typewriter", "Courier New", monospace',
  futura: 'Futura, "Avenir Next", "Century Gothic", sans-serif',
  avenir: '"Avenir Next", Avenir, "Segoe UI", sans-serif',
  script: '"Snell Roundhand", "Savoye LET", "Brush Script MT", cursive',
  mono: 'ui-monospace, Menlo, Consolas, monospace',
  gothicJP: '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif',
  minchoJP: '"Hiragino Mincho ProN", "Noto Serif JP", serif',
};
export const FONT_LABELS = [['comic', 'Comic'], ['sans', 'System'], ['rounded', 'Rounded'], ['serif', 'Serif'], ['bold', 'Heavy'], ['marker', 'Marker'], ['hand', 'Handwriting'], ['typewriter', 'Typewriter'], ['futura', 'Futura'], ['avenir', 'Avenir'], ['script', 'Script'], ['mono', 'Mono'], ['gothicJP', 'Manga Gothic (JP)'], ['minchoJP', 'Manga Mincho (JP)']];
export const fontFamily = (key) => (key && key.startsWith('custom:') ? `"${key.slice(7)}", sans-serif` : BALLOON_FONTS[key] || BALLOON_FONTS.comic);

function bodyPath(ctx, b) {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, rx = b.w / 2, ry = b.h / 2;
  if (b.shape === 'rect') {
    const r = Math.min(24, rx, ry);
    ctx.roundRect ? ctx.roundRect(b.x, b.y, b.w, b.h, r) : ctx.rect(b.x, b.y, b.w, b.h);
  } else if (b.shape === 'cloud') {
    const n = Math.max(8, Math.round((rx + ry) / 22));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const px = cx + Math.cos(a) * rx * 0.82, py = cy + Math.sin(a) * ry * 0.82;
      const r = Math.min(rx, ry) * 0.38;
      ctx.moveTo(px + r, py); ctx.arc(px, py, r, 0, Math.PI * 2);
    }
    ctx.moveTo(cx + rx * 0.85, cy); ctx.ellipse(cx, cy, rx * 0.85, ry * 0.85, 0, 0, Math.PI * 2);
  } else if (b.shape === 'burst') {
    const n = Math.max(12, Math.round((rx + ry) / 14));
    for (let i = 0; i <= n * 2; i++) {
      const a = (i / (n * 2)) * Math.PI * 2;
      const k = i % 2 ? 0.78 : 1.08 + ((i * 7919) % 5) * 0.03;
      const px = cx + Math.cos(a) * rx * k, py = cy + Math.sin(a) * ry * k;
      i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
    }
    ctx.closePath();
  } else {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  }
}

function tailPath(ctx, b) {
  if (!b.tail || b.shape === 'none') return;
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  const dx = b.tail.x - cx, dy = b.tail.y - cy, len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len, ny = dx / len, half = Math.min(b.w, b.h) * 0.14;
  if (b.shape === 'cloud') {
    // thought bubbles: a trail of shrinking circles
    for (let i = 1; i <= 3; i++) {
      const t = 0.55 + i * 0.15, r = half * (1 - i * 0.24);
      const px = cx + dx * t, py = cy + dy * t;
      ctx.moveTo(px + r, py); ctx.arc(px, py, r, 0, Math.PI * 2);
    }
    return;
  }
  ctx.moveTo(cx + nx * half, cy + ny * half);
  ctx.quadraticCurveTo(cx + dx * 0.6 + nx * half * 0.2, cy + dy * 0.6 + ny * half * 0.2, b.tail.x, b.tail.y);
  ctx.quadraticCurveTo(cx + dx * 0.5 - nx * half * 0.3, cy + dy * 0.5 - ny * half * 0.3, cx - nx * half, cy - ny * half);
  ctx.closePath();
}

export function wrapText(ctx, text, maxW) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      const test = line ? line + ' ' + word : word;
      if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = word; }
      else line = test;
    }
    lines.push(line);
  }
  return lines;
}

export function drawBalloons(ctx, balloons, selectedId) {
  for (const b of balloons) {
    ctx.save();
    const lw = b.lineWidth ?? 4;
    if (b.shape !== 'none') {
      // stroke everything twice as wide, then fill: the outline of the union remains
      ctx.beginPath(); bodyPath(ctx, b); tailPath(ctx, b);
      ctx.lineWidth = lw * 2; ctx.strokeStyle = b.stroke || '#000'; ctx.lineJoin = 'round';
      if (lw > 0) ctx.stroke();
      ctx.fillStyle = b.fill || '#fff';
      ctx.beginPath(); bodyPath(ctx, b); ctx.fill();
      ctx.beginPath(); tailPath(ctx, b); ctx.fill();
    }
    drawBalloonText(ctx, b);
    ctx.restore();
  }
}

// Text inside a balloon / text box: font, weight, italic, alignment, vertical (manga) layout,
// and an optional outline around the letters.
function drawBalloonText(ctx, b) {
  const size = b.fontSize || 28;
  const weight = b.bold || b.font === 'bold' ? '800' : (b.weight || '600');
  ctx.font = `${b.italic ? 'italic ' : ''}${weight} ${size}px ${fontFamily(b.font)}`;
  ctx.fillStyle = b.textColor || '#000';
  ctx.textBaseline = 'middle';
  const none = b.shape === 'none';
  const outlineW = b.textOutline ?? (none && b.outline !== false ? Math.max(3, size * 0.16) : 0);
  const outlineCol = b.textOutlineColor || b.fill || '#fff';
  const draw = (str, x, y) => {
    if (outlineW > 0) { ctx.lineWidth = outlineW; ctx.strokeStyle = outlineCol; ctx.lineJoin = 'round'; ctx.strokeText(str, x, y); }
    ctx.fillText(str, x, y);
  };
  const pad = none ? 1 : b.shape === 'rect' ? 0.86 : 0.72;
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  if (b.vertical) {
    // columns read right-to-left, characters stacked top-to-bottom
    const step = size * 1.06, perCol = Math.max(1, Math.floor((b.h * pad) / step));
    const cols = [];
    for (const para of String(b.text || '').split('\n')) {
      const chars = [...para];
      if (!chars.length) { cols.push([]); continue; }
      for (let i = 0; i < chars.length; i += perCol) cols.push(chars.slice(i, i + perCol));
    }
    const colW = size * 1.25, total = cols.length * colW;
    ctx.textAlign = 'center';
    cols.forEach((col, ci) => {
      const x = cx + total / 2 - colW / 2 - ci * colW;
      const top = cy - ((col.length - 1) * step) / 2;
      col.forEach((ch, k) => {
        const y = top + k * step;
        if (/[ー〜～—\-–()（）「」『』\[\]…]/.test(ch)) { ctx.save(); ctx.translate(x, y); ctx.rotate(Math.PI / 2); draw(ch, 0, 0); ctx.restore(); }
        else draw(ch, x, y);
      });
    });
    return;
  }
  const lines = wrapText(ctx, b.text || '', b.w * pad);
  const lh = size * (b.lineHeight || 1.18), top = cy - ((lines.length - 1) * lh) / 2;
  const align = b.align || 'center';
  const inner = b.w * pad;
  const x = align === 'left' ? cx - inner / 2 : align === 'right' ? cx + inner / 2 : cx;
  ctx.textAlign = align;
  lines.forEach((ln, i) => draw(ln, x, top + i * lh));
}
