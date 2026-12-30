// Fill, selection, transform and pixel adjustments.
import { makeCanvas, hexToRgb, clamp, emptyRect, growRect } from './util.js';
import { runLook } from './looks.js';
import { runLighting } from './lighting.js';

// ───────── flood fill ─────────
// Square max-filter of radius r, limited to box (x0,y0,x1,y1 inclusive) grown by r.
function dilate(mask, w, h, r, box) {
  if (r <= 0) return mask;
  const bx0 = Math.max(0, (box ? box.x0 : 0) - r), bx1 = Math.min(w - 1, (box ? box.x1 : w - 1) + r);
  const by0 = Math.max(0, (box ? box.y0 : 0) - r), by1 = Math.min(h - 1, (box ? box.y1 : h - 1) + r);
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = by0; y <= by1; y++) {
    const row = y * w; let count = 0;
    for (let x = bx0; x < Math.min(bx0 + r, bx1 + 1); x++) count += mask[row + x];
    for (let x = bx0; x <= bx1; x++) {
      if (x + r <= bx1) count += mask[row + x + r];
      if (x - r - 1 >= bx0) count -= mask[row + x - r - 1];
      tmp[row + x] = count > 0 ? 1 : 0;
    }
  }
  // vertical pass row by row with running per-column counts (cache-friendly, unlike walking
  // down each column)
  const cw = bx1 - bx0 + 1, cnt = new Int32Array(cw);
  for (let y = by0; y < Math.min(by0 + r, by1 + 1); y++) { const row = y * w + bx0; for (let c = 0; c < cw; c++) cnt[c] += tmp[row + c]; }
  for (let y = by0; y <= by1; y++) {
    if (y + r <= by1) { const row = (y + r) * w + bx0; for (let c = 0; c < cw; c++) cnt[c] += tmp[row + c]; }
    if (y - r - 1 >= by0) { const row = (y - r - 1) * w + bx0; for (let c = 0; c < cw; c++) cnt[c] -= tmp[row + c]; }
    const orow = y * w + bx0;
    for (let c = 0; c < cw; c++) out[orow + c] = cnt[c] > 0 ? 1 : 0;
  }
  out.bbox = { x0: bx0, y0: by0, x1: bx1, y1: by1 };
  return out;
}

// Scanline flood fill. open(i) says whether pixel i may be filled; the bounding box of the
// result is kept on .bbox so later steps only touch that area.
function scanFillWith(open, w, h, sx, sy) {
  const out = new Uint8Array(w * h);
  let x0 = sx, x1 = sx, y0 = sy, y1 = sy;
  if (!open(sy * w + sx)) { out.bbox = null; return out; }
  const stack = [sx, sy];
  while (stack.length) {
    const y = stack.pop(); let x = stack.pop();
    let i = y * w + x;
    while (x > 0 && !out[i - 1] && open(i - 1)) { x--; i--; }
    if (x < x0) x0 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    let up = false, down = false;
    for (; x < w && !out[i] && open(i); x++, i++) {
      out[i] = 1;
      if (y > 0) { const u = !out[i - w] && open(i - w); if (u && !up) { stack.push(x, y - 1); up = true; } else if (!u) up = false; }
      if (y < h - 1) { const d = !out[i + w] && open(i + w); if (d && !down) { stack.push(x, y + 1); down = true; } else if (!d) down = false; }
    }
    if (x - 1 > x1) x1 = x - 1;
  }
  out.bbox = { x0, y0, x1, y1 };
  return out;
}
// same scanline fill with direct array access (no per-pixel function call): fills where
// mask[i] === want
function scanFill(mask, w, h, sx, sy, want = 1) {
  const out = new Uint8Array(w * h);
  let x0 = sx, x1 = sx, y0 = sy, y1 = sy;
  if (mask[sy * w + sx] !== want) { out.bbox = null; return out; }
  const stack = [sx, sy];
  while (stack.length) {
    const y = stack.pop(); let x = stack.pop();
    let i = y * w + x;
    while (x > 0 && !out[i - 1] && mask[i - 1] === want) { x--; i--; }
    if (x < x0) x0 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    let up = false, down = false;
    for (; x < w && !out[i] && mask[i] === want; x++, i++) {
      out[i] = 1;
      if (y > 0) { const u = !out[i - w] && mask[i - w] === want; if (u && !up) { stack.push(x, y - 1); up = true; } else if (!u) up = false; }
      if (y < h - 1) { const d = !out[i + w] && mask[i + w] === want; if (d && !down) { stack.push(x, y + 1); down = true; } else if (!d) down = false; }
    }
    if (x - 1 > x1) x1 = x - 1;
  }
  out.bbox = { x0, y0, x1, y1 };
  return out;
}

// colour-distance test against the seed (premultiplied-ish so transparent pixels match
// regardless of their rgb); evaluated lazily and memoised
function similarity(src, w, h, x, y, tolerance) {
  const k = (y * w + x) * 4, sr = src[k], sg = src[k + 1], sb = src[k + 2], sa = src[k + 3];
  const tol = tolerance * 255, memo = new Uint8Array(w * h);
  return (i) => {
    const m = memo[i]; if (m) return m === 1;
    const j = i * 4, a = src[j + 3];
    const d = Math.max(Math.abs(a - sa), Math.abs(src[j] * a - sr * sa) / 255, Math.abs(src[j + 1] * a - sg * sa) / 255, Math.abs(src[j + 2] * a - sb * sa) / 255);
    memo[i] = d <= tol ? 1 : 2;
    return d <= tol;
  };
}


// refCanvas: what boundaries are read from (doc space). Returns a doc-sized canvas with the fill.
// Pure flood-fill core (runs on the main thread or in a worker): returns the filled region
// as a 0/1 mask, or null when nothing would be filled.
export function fillRegion(src, w, h, x, y, { tolerance = 0.1, gap = 0, expand = 1, color = null } = {}) {
  x = Math.floor(x); y = Math.floor(y);
  if (x < 0 || y < 0 || x >= w || y >= h) return null;
  const n = w * h;
  let region;
  // barrier map: 1 = line / different colour, 0 = open (one tight loop, same test as similarity())
  const k = (y * w + x) * 4, sr = src[k], sg = src[k + 1], sb = src[k + 2], sa = src[k + 3], tol = tolerance * 255;
  const srA = sr * sa / 255, sgA = sg * sa / 255, sbA = sb * sa / 255;
  const barrier = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const a = src[j + 3];
    if (Math.abs(a - sa) > tol || Math.abs(src[j] * a / 255 - srA) > tol || Math.abs(src[j + 1] * a / 255 - sgA) > tol || Math.abs(src[j + 2] * a / 255 - sbA) > tol) barrier[i] = 1;
  }
  if (gap > 0) {
    const thick = dilate(barrier, w, h, gap); // 1 = barrier grown by the gap size
    const s0 = y * w + x;
    if (!thick[s0]) {
      region = scanFill(thick, w, h, x, y, 0);
      // grow back into the original open area that gap-closing shaved off (only around the fill)
      const grown = dilate(region, w, h, gap + 1, region.bbox), gb = grown.bbox;
      for (let yy = gb.y0; yy <= gb.y1; yy++) for (let i = yy * w + gb.x0, e = yy * w + gb.x1; i <= e; i++) region[i] = grown[i] && !barrier[i] ? 1 : 0;
      region.bbox = gb;
    } else region = scanFill(barrier, w, h, x, y, 0);
  } else region = scanFill(barrier, w, h, x, y, 0);
  if (!region.bbox) return null;
  // soak into touching soft edges already painted in the fill colour (faint brush edges,
  // anti-aliasing), so no lighter half-transparent band is left between the fill and earlier
  // paint. Only see-through pixels of that colour join; solid paint stays a wall, so the fill
  // can't travel through it into other areas.
  if (color) {
    const [cr, cg, cb] = color, ct = 40;
    let any = false;
    const m = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      if (region[i]) { m[i] = 1; continue; }
      const a = src[j + 3];
      if (a > 0 && a < 250 && Math.abs(src[j] - cr) <= ct && Math.abs(src[j + 1] - cg) <= ct && Math.abs(src[j + 2] - cb) <= ct) { m[i] = 1; any = true; }
    }
    if (any) region = scanFill(m, w, h, x, y, 1);
  }
  if (expand > 0) region = dilate(region, w, h, expand, region.bbox);
  return region;
}

// Region mask → canvas (coloured fill, or alpha-only when color is null), optionally clipped.
export function regionToCanvas(region, w, h, color, selection) {
  const out = makeCanvas(w, h), ox = out.getContext('2d');
  const b = region.bbox || { x0: 0, y0: 0, x1: w - 1, y1: h - 1 };
  const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
  const id = ox.createImageData(bw, bh), d32 = new Uint32Array(id.data.buffer);
  const [r, g, bl] = color ? hexToRgb(color) : [0, 0, 0];
  // one 32-bit write per pixel (RGBA bytes in memory order, little-endian)
  const px = new Uint32Array(new Uint8Array([r, g, bl, 255]).buffer)[0];
  for (let y = 0; y < bh; y++) {
    const ri = (y + b.y0) * w + b.x0;
    for (let x = 0, j = y * bw; x < bw; x++, j++) if (region[ri + x]) d32[j] = px;
  }
  ox.putImageData(id, b.x0, b.y0);
  if (selection) { ox.globalCompositeOperation = 'destination-in'; ox.drawImage(selection, 0, 0); }
  out.bbox = { x: b.x0, y: b.y0, w: bw, h: bh };
  return out;
}


// ───────── selection ─────────
// The selection is an alpha mask. Vector shapes also keep their outlines for crisp
// marching ants; mask-only results (magic wand, feather, intersect) show computed edges.
export class Selection {
  constructor(w, h) { this.w = w; this.h = h; this.mask = null; this.paths = []; this.vector = true; this.ver = 0; }
  get active() { return !!this.mask; }
  clear() { this.mask = null; this.paths = []; this.vector = true; this.ver++; }
  newMask() { return makeCanvas(this.w, this.h); }
  // op: replace | add | subtract | intersect  (src = full-size mask canvas)
  combine(src, op = 'replace') {
    if (!this.mask || op === 'replace') {
      if (op === 'subtract' || op === 'intersect') { if (!this.mask) return; }
      else { this.mask = src; this.ver++; if (this.isEmpty()) this.clear(); return; }
    }
    const x = this.mask.getContext('2d');
    x.globalCompositeOperation = op === 'add' ? 'source-over' : op === 'subtract' ? 'destination-out' : 'destination-in';
    x.drawImage(src, 0, 0);
    x.globalCompositeOperation = 'source-over';
    this.ver++;
    if (this.isEmpty()) this.clear();
  }
  apply(shape, op = 'replace') {
    const m = this.newMask(), x = m.getContext('2d');
    x.fillStyle = '#000'; x.beginPath(); tracePath(x, shape); x.fill();
    if (op === 'replace' || !this.mask) { this.paths = []; this.vector = true; }
    if (op === 'intersect') this.vector = false;
    this.combine(m, op);
    if (this.mask && this.vector) this.paths.push({ shape, op });
  }
  applyMask(m, op = 'replace') {
    this.vector = false; this.paths = [];
    this.combine(m, op);
  }
  isEmpty() {
    const d = this.mask.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, this.w, this.h).data;
    for (let i = 3; i < d.length; i += 32) if (d[i]) return false;
    for (let i = 3; i < d.length; i += 4) if (d[i]) return false;
    return true;
  }
  invert() {
    if (!this.mask) { this.selectAll(); return; }
    const m = this.newMask(), t = m.getContext('2d');
    t.fillRect(0, 0, this.w, this.h);
    t.globalCompositeOperation = 'destination-out'; t.drawImage(this.mask, 0, 0);
    this.mask = m; this.vector = false; this.paths = []; this.ver++;
  }
  selectAll() { this.clear(); this.apply({ type: 'rect', x: 0, y: 0, w: this.w, h: this.h }); }
  fromAlpha(canvas) { const m = this.newMask(); m.getContext('2d').drawImage(canvas, 0, 0); this.mask = null; this.applyMask(m, 'replace'); }
  feather(r) {
    if (!this.mask || r <= 0) return;
    const x = this.mask.getContext('2d', { willReadFrequently: true });
    const id = x.getImageData(0, 0, this.w, this.h);
    gaussian(id.data, this.w, this.h, r);
    x.putImageData(id, 0, 0);
    this.vector = false; this.paths = []; this.ver++;
  }
  snapshot() {
    const c = this.mask ? this.newMask() : null;
    if (c) c.getContext('2d').drawImage(this.mask, 0, 0);
    return { mask: c, paths: [...this.paths], vector: this.vector };
  }
  restore(s) {
    if (s.mask) { const c = this.newMask(); c.getContext('2d').drawImage(s.mask, 0, 0); this.mask = c; } else this.mask = null;
    this.paths = [...s.paths]; this.vector = s.vector; this.ver++;
  }
  bounds() { return this.mask ? alphaBounds(this.mask) : null; }
  // 1-px dashed edge image for non-vector selections (computed once per change)
  edges() {
    if (this._edgeVer === this.ver && this._edges) return this._edges;
    const w = this.w, h = this.h;
    const src = this.mask.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    const out = this._edges && this._edges.width === w && this._edges.height === h ? this._edges : makeCanvas(w, h);
    const ox = out.getContext('2d'), id = ox.createImageData(w, h), d = id.data;
    const on = (i) => src[i * 4 + 3] >= 128;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!on(i)) continue;
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && on(i - 1) && on(i + 1) && on(i - w) && on(i + w)) continue;
      const v = ((x + y) >> 2) & 1 ? 255 : 0;
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v; d[i * 4 + 3] = 255;
    }
    ox.putImageData(id, 0, 0);
    this._edges = out; this._edgeVer = this.ver;
    return out;
  }
}

// Magic-wand region (Automatic selection). ref: ImageData of what is sampled.
// Magic-wand (Automatic selection) core: 0/1 region of similar colour connected to (x, y).
export function wandRegion(src, w, h, x, y, tolerance) {
  x = Math.floor(x); y = Math.floor(y);
  if (x < 0 || y < 0 || x >= w || y >= h) { const e = new Uint8Array(w * h); e.bbox = null; return e; }
  return scanFillWith(similarity(src, w, h, x, y, tolerance), w, h, x, y);
}
export function wandMask(ref, x, y, tolerance) {
  return regionToCanvas(wandRegion(ref.data, ref.width, ref.height, x, y, tolerance), ref.width, ref.height, null, null);
}

export function tracePath(x, s) {
  if (s.type === 'rect') x.rect(s.x, s.y, s.w, s.h);
  else if (s.type === 'ellipse') x.ellipse(s.cx, s.cy, Math.abs(s.rx), Math.abs(s.ry), 0, 0, Math.PI * 2);
  else if (s.type === 'poly' && s.pts.length) { x.moveTo(s.pts[0].x, s.pts[0].y); for (const p of s.pts) x.lineTo(p.x, p.y); x.closePath(); }
}

export function alphaBounds(canvas) {
  const w = canvas.width, h = canvas.height;
  const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) if (d[row + x * 4 + 3]) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return null;
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// ───────── transform (free transform of a layer or the selected pixels) ─────────
// The floating pixels' box (bbox) maps to a shape in layer space:
//  • a quad (4 corners): a parallelogram is an exact affine draw, any other quad is a
//    perspective (distort) drawn as a fine triangle mesh;
//  • a warp: a 4×4 bicubic Bézier patch (16 control points), also drawn as a mesh.
// Every move / scale / rotate / flip is a point function applied to the corners (and the
// warp points), so the modes combine freely and nothing is lost when switching between them.
export class FloatingTransform {
  constructor(target, selection) {
    const c = target.canvas;
    this.target = target;
    this.float = makeCanvas(c.width, c.height);
    const f = this.float.getContext('2d');
    f.drawImage(c, 0, 0);
    if (selection && selection.active) { f.globalCompositeOperation = 'destination-in'; f.drawImage(selection.mask, 0, 0); }
    this.bbox = alphaBounds(this.float) || { x: 0, y: 0, w: c.width, h: c.height };
    // cut from the layer
    const t = c.getContext('2d');
    this.original = makeCanvas(c.width, c.height);
    this.original.getContext('2d').drawImage(c, 0, 0);
    if (selection && selection.active) { t.save(); t.globalCompositeOperation = 'destination-out'; t.drawImage(selection.mask, 0, 0); t.restore(); }
    else t.clearRect(0, 0, c.width, c.height);
    this.preview = makeCanvas(c.width, c.height);
    this.smooth = true;
    this.reset();
  }
  reset() {
    const b = this.bbox;
    this.q = [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y }, { x: b.x + b.w, y: b.y + b.h }, { x: b.x, y: b.y + b.h }];
    this.warp = null;
    this.update();
  }
  state() { return { q: this.q.map((p) => ({ ...p })), warp: this.warp && this.warp.map((p) => ({ ...p })) }; }
  setState(s) { this.q = s.q.map((p) => ({ ...p })); this.warp = s.warp && s.warp.map((p) => ({ ...p })); }
  get center() { const q = this.corners(); return { x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4, y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4 }; }
  corners() { const w = this.warp; return w ? [w[0], w[3], w[15], w[12]] : this.q; }
  // apply a point function to the whole shape
  apply(fn) {
    this.q = this.q.map((p) => fn(p));
    if (this.warp) this.warp = this.warp.map((p) => fn(p));
  }
  affine(m) { this.apply((p) => ({ x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f })); }
  isAffine() {
    if (this.warp) return false;
    const q = this.q, tol = 0.02;
    return Math.abs(q[0].x + q[2].x - q[1].x - q[3].x) < tol && Math.abs(q[0].y + q[2].y - q[1].y - q[3].y) < tol;
  }
  // box space → layer space affine (only meaningful when isAffine())
  matrix() {
    const b = this.bbox, q = this.q;
    const a = (q[1].x - q[0].x) / b.w, bb = (q[1].y - q[0].y) / b.w, c = (q[3].x - q[0].x) / b.h, d = (q[3].y - q[0].y) / b.h;
    return new DOMMatrix([a, bb, c, d, q[0].x - a * b.x - c * b.y, q[0].y - bb * b.x - d * b.y]);
  }
  // unit square → quad (projective)
  homography() {
    const [p0, p1, p2, p3] = this.q;
    const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dy1 = p1.y - p2.y, dy2 = p3.y - p2.y;
    const sx = p0.x - p1.x + p2.x - p3.x, sy = p0.y - p1.y + p2.y - p3.y;
    let g = 0, h = 0;
    const den = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(sx) > 1e-9 || Math.abs(sy) > 1e-9) { if (Math.abs(den) > 1e-12) { g = (sx * dy2 - dx2 * sy) / den; h = (dx1 * sy - sx * dy1) / den; } }
    const a = p1.x - p0.x + g * p1.x, b = p3.x - p0.x + h * p3.x, c = p0.x;
    const d = p1.y - p0.y + g * p1.y, e = p3.y - p0.y + h * p3.y, f = p0.y;
    return (u, v) => { const w = g * u + h * v + 1; return { x: (a * u + b * v + c) / w, y: (d * u + e * v + f) / w }; };
  }
  // control points of a warp patch made from the current quad
  toWarp() {
    if (this.warp) return;
    const H = this.homography(), w = [];
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) w.push(H(i / 3, j / 3));
    this.warp = w;
  }
  // the shape as a function of box coordinates (u, v ∈ [0, 1])
  mapper() {
    if (!this.warp) return this.homography();
    const P = this.warp;
    const B = (t) => { const s = 1 - t; return [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t]; };
    return (u, v) => {
      const bu = B(u), bv = B(v); let x = 0, y = 0;
      for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) { const w = bu[i] * bv[j], p = P[j * 4 + i]; x += w * p.x; y += w * p.y; }
      return { x, y };
    };
  }
  // outline in layer space (closed polyline)
  outline(n = 24) {
    if (!this.warp) return this.q.slice(); // quad edges stay straight (also in perspective)
    const f = this.mapper(), pts = [];
    for (let i = 0; i < n; i++) pts.push(f(i / n, 0));
    for (let i = 0; i < n; i++) pts.push(f(1, i / n));
    for (let i = n; i > 0; i--) pts.push(f(i / n, 1));
    for (let i = n; i > 0; i--) pts.push(f(0, i / n));
    return pts;
  }
  // draws the floating pixels through the current shape into ctx (identity transform)
  drawTo(ctx, quality) {
    ctx.imageSmoothingEnabled = this.smooth; ctx.imageSmoothingQuality = 'high';
    if (this.isAffine()) {
      const m = this.matrix();
      ctx.save(); ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
      ctx.drawImage(this.float, 0, 0); ctx.restore();
      return;
    }
    const b = this.bbox, f = this.mapper();
    const N = Math.max(4, Math.min(48, Math.round(quality || 20)));
    const P = [];
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) P.push(f(i / N, j / N));
    const sx = (i) => b.x + (b.w * i) / N, sy = (j) => b.y + (b.h * j) / N;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const p00 = P[j * (N + 1) + i], p10 = P[j * (N + 1) + i + 1], p01 = P[(j + 1) * (N + 1) + i], p11 = P[(j + 1) * (N + 1) + i + 1];
      const s00 = { x: sx(i), y: sy(j) }, s10 = { x: sx(i + 1), y: sy(j) }, s01 = { x: sx(i), y: sy(j + 1) }, s11 = { x: sx(i + 1), y: sy(j + 1) };
      drawTri(ctx, this.float, s00, s10, s01, p00, p10, p01);
      drawTri(ctx, this.float, s10, s11, s01, p10, p11, p01);
    }
  }
  update(quality) {
    const p = this.preview.getContext('2d');
    p.setTransform(1, 0, 0, 1, 0, 0);
    p.clearRect(0, 0, this.preview.width, this.preview.height);
    p.drawImage(this.target.canvas, 0, 0);
    this.drawTo(p, quality || 14);
  }
  commit() {
    const t = this.target.canvas.getContext('2d');
    t.save(); t.setTransform(1, 0, 0, 1, 0, 0);
    this.drawTo(t, 40); t.restore();
  }
  cancel() {
    const t = this.target.canvas.getContext('2d');
    t.clearRect(0, 0, this.target.canvas.width, this.target.canvas.height);
    t.drawImage(this.original, 0, 0);
  }
}
// one textured triangle: source triangle s0 s1 s2 of img → destination d0 d1 d2. The clip
// triangle is grown by ~0.6 px so neighbouring triangles leave no hairline seams.
function drawTri(ctx, img, s0, s1, s2, d0, d1, d2) {
  const den = (s1.x - s0.x) * (s2.y - s0.y) - (s2.x - s0.x) * (s1.y - s0.y);
  if (!den) return;
  const a = ((d1.x - d0.x) * (s2.y - s0.y) - (d2.x - d0.x) * (s1.y - s0.y)) / den;
  const c = ((d2.x - d0.x) * (s1.x - s0.x) - (d1.x - d0.x) * (s2.x - s0.x)) / den;
  const b = ((d1.y - d0.y) * (s2.y - s0.y) - (d2.y - d0.y) * (s1.y - s0.y)) / den;
  const d = ((d2.y - d0.y) * (s1.x - s0.x) - (d1.y - d0.y) * (s2.x - s0.x)) / den;
  const e = d0.x - a * s0.x - c * s0.y, f = d0.y - b * s0.x - d * s0.y;
  const cx = (d0.x + d1.x + d2.x) / 3, cy = (d0.y + d1.y + d2.y) / 3;
  const grow = (p) => { const dx = p.x - cx, dy = p.y - cy, L = Math.hypot(dx, dy) || 1; return [p.x + (dx / L) * 0.6, p.y + (dy / L) * 0.6]; };
  ctx.save();
  ctx.beginPath(); ctx.moveTo(...grow(d0)); ctx.lineTo(...grow(d1)); ctx.lineTo(...grow(d2)); ctx.closePath(); ctx.clip();
  ctx.setTransform(a, b, c, d, e, f);
  const x0 = Math.max(0, Math.floor(Math.min(s0.x, s1.x, s2.x)) - 2), y0 = Math.max(0, Math.floor(Math.min(s0.y, s1.y, s2.y)) - 2);
  const x1 = Math.min(img.width, Math.ceil(Math.max(s0.x, s1.x, s2.x)) + 2), y1 = Math.min(img.height, Math.ceil(Math.max(s0.y, s1.y, s2.y)) + 2);
  if (x1 > x0 && y1 > y0) ctx.drawImage(img, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
  ctx.restore();
}

// ───────── adjustments (operate on ImageData in place) ─────────
function rgb2hsl(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hh / 6, s, l];
}
function hsl2rgb(hh, s, l) {
  if (!s) return [l, l, l];
  const f = (p, q, t) => { if (t < 0) t += 1; if (t > 1) t -= 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  return [f(p, q, hh + 1 / 3), f(p, q, hh), f(p, q, hh - 1 / 3)];
}

// re-samples the picture: each output pixel takes the colour at fn(x, y) (bilinear); outside = clear
function remap(d, w, h, fn) {
  const src = d.slice();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [sx, sy] = fn(x, y), o = (y * w + x) * 4;
    if (!(sx > -1 && sy > -1 && sx < w && sy < h)) { d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; continue; }
    const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
    const xa = Math.max(0, x0), ya = Math.max(0, y0), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const i00 = (ya * w + xa) * 4, i10 = (ya * w + x1) * 4, i01 = (y1 * w + xa) * 4, i11 = (y1 * w + x1) * 4;
    for (let c = 0; c < 4; c++) d[o + c] = (src[i00 + c] * (1 - fx) + src[i10 + c] * fx) * (1 - fy) + (src[i01 + c] * (1 - fx) + src[i11 + c] * fx) * fy;
  }
}
// the picture as a flat card turned away from the camera (a true perspective projection): one edge
// recedes and gets smaller, the other comes closer. side: turned about the vertical axis
// (t > 0: the right side goes away); else about the horizontal one (t > 0: the top goes away,
// as when looking up at something tall)
function keystone(d, w, h, t, depth, side) {
  if (!t) return;
  const ang = (side ? 1 : -1) * t * (20 + 35 * depth) * Math.PI / 180, f = 1.4, ca = Math.cos(ang), sa = Math.sin(ang);
  const W2 = (w - 1) / 2, H2 = (h - 1) / 2, s = Math.max(W2, H2), uMax = W2 / s, vMax = H2 / s;
  // output point (X, Y) → point (u, v) on the card: a is the coordinate along the turned axis
  const inv = (X, Y) => {
    const P = side ? X : Y, Q = side ? Y : X, den = ca * f - P * sa; if (den <= 1e-6) return null;
    const a = (P * f) / den, b = (Q * (f + a * sa)) / f;
    return side ? [a, b] : [b, a];
  };
  // zoom so the frame stays covered by the card (no empty corners)
  let k = 1;
  for (let it = 0; it < 6; it++) {
    let m = 0;
    for (const [X, Y] of [[-uMax, -vMax], [uMax, -vMax], [-uMax, vMax], [uMax, vMax]]) { const r = inv(X / k, Y / k); if (!r) { m = 2; break; } m = Math.max(m, Math.abs(r[0]) / uMax, Math.abs(r[1]) / vMax); }
    if (m <= 1.0005) break; k *= m;
  }
  remap(d, w, h, (x, y) => { const r = inv((x - W2) / s / k, (y - H2) / s / k); return r ? [W2 + r[0] * s, H2 + r[1] * s] : [-9, -9]; });
}
export const ADJUSTMENTS = {
  // a one-tap look from the Filters gallery (p.look names it)
  look: {
    name: 'Filter', hidden: true,
    params: [['strength', 'Strength', 0, 100, 100, 1]],
    banded: true, // gets p.bandY / p.fullH when split across cores
    run(d, p, w, h) { runLook(d, w, h, p.look, p.strength / 100, gaussian, p.fullH ? { y0: p.bandY || 0, H: p.fullH } : null); },
  },
  hsb: {
    name: 'Hue, Saturation, Brightness',
    params: [['hue', 'Hue', -180, 180, 0, 1], ['sat', 'Saturation', -100, 100, 0, 1], ['bri', 'Brightness', -100, 100, 0, 1]],
    run(d, p) {
      const dh = p.hue / 360, ds = p.sat / 100, db = p.bri / 100;
      for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3]) continue;
        let [hh, s, l] = rgb2hsl(d[i] / 255, d[i + 1] / 255, d[i + 2] / 255);
        hh = (hh + dh + 1) % 1;
        s = clamp(ds > 0 ? s + (1 - s) * ds : s * (1 + ds), 0, 1);
        l = clamp(db > 0 ? l + (1 - l) * db : l * (1 + db), 0, 1);
        const [r, g, b] = hsl2rgb(hh, s, l);
        d[i] = r * 255; d[i + 1] = g * 255; d[i + 2] = b * 255;
      }
    },
  },
  balance: {
    name: 'Color Balance',
    params: [['r', 'Cyan ↔ Red', -100, 100, 0, 1], ['g', 'Magenta ↔ Green', -100, 100, 0, 1], ['b', 'Yellow ↔ Blue', -100, 100, 0, 1]],
    run(d, p) { for (let i = 0; i < d.length; i += 4) { d[i] = clamp(d[i] + p.r * 1.27, 0, 255); d[i + 1] = clamp(d[i + 1] + p.g * 1.27, 0, 255); d[i + 2] = clamp(d[i + 2] + p.b * 1.27, 0, 255); } },
  },
  curves: {
    name: 'Levels / Contrast',
    params: [['black', 'Black point', 0, 254, 0, 1], ['white', 'White point', 1, 255, 255, 1], ['gamma', 'Gamma', 0.2, 3, 1, 0.01], ['contrast', 'Contrast', -100, 100, 0, 1]],
    run(d, p) {
      const lut = new Uint8ClampedArray(256), c = p.contrast / 100, cf = c >= 0 ? 1 / (1 - c * 0.99) : 1 + c;
      for (let v = 0; v < 256; v++) {
        let x = clamp((v - p.black) / Math.max(1, p.white - p.black), 0, 1);
        x = Math.pow(x, 1 / p.gamma);
        x = (x - 0.5) * cf + 0.5;
        lut[v] = x * 255;
      }
      for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
    },
  },
  // Fisheye lens: bulges (or pinches) the picture around a centre, like a fisheye / wide lens.
  // Size 100 = the lens reaches the corners; the edge of the lens blends smoothly into the rest.
  fisheye: {
    name: 'Fisheye lens',
    full: true,
    params: [['strength', 'Strength (− pinch · + fisheye)', -100, 100, 60, 1], ['size', 'Lens size (% of the picture)', 10, 150, 100, 1], ['cx', 'Centre left ↔ right (%)', 0, 100, 50, 1], ['cy', 'Centre top ↕ bottom (%)', 0, 100, 50, 1]],
    run(d, p, w, h) {
      const k = p.strength / 100; if (!k) return;
      const src = d.slice(), cx = (p.cx / 100) * (w - 1), cy = (p.cy / 100) * (h - 1);
      const R = Math.max(1, (p.size / 100) * Math.hypot(w, h) / 2);
      // rs = r·(1 ∓ a·(1−r²)²): the middle is magnified (fisheye) or squeezed (pinch) by a limited
      // amount (up to 4× / 0.5×), and the lens edge joins the untouched picture smoothly
      const a = k > 0 ? 0.75 * k : -0.9 * k, sgn = k > 0 ? -1 : 1;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const dx = x - cx, dy = y - cy, r = Math.hypot(dx, dy) / R;
        if (r >= 1) continue;
        const q = 1 - r * r, f = 1 + sgn * a * q * q;
        const sx = cx + dx * f, sy = cy + dy * f;
        // bilinear sample
        const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
        const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1), xa = Math.max(0, x0), ya = Math.max(0, y0);
        const i00 = (ya * w + xa) * 4, i10 = (ya * w + x1) * 4, i01 = (y1 * w + xa) * 4, i11 = (y1 * w + x1) * 4, o = (y * w + x) * 4;
        for (let c = 0; c < 4; c++) d[o + c] = (src[i00 + c] * (1 - fx) + src[i10 + c] * fx) * (1 - fy) + (src[i01 + c] * (1 - fx) + src[i11 + c] * fx) * fy;
      }
    },
  },
  // ── dynamic perspective: the whole picture re-projected as if seen through another lens / angle ──
  wideAngle: {
    name: 'Wide-angle lens (barrel / pincushion)',
    full: true,
    params: [['strength', 'Strength (− pincushion · + barrel)', -100, 100, 50, 1], ['fill', 'Zoom to fill the frame (0/1)', 0, 1, 1, 1]],
    run(d, p, w, h) {
      const k = (p.strength / 100) * 0.45; if (!k) return;
      const cx = (w - 1) / 2, cy = (h - 1) / 2, R = Math.hypot(w, h) / 2;
      // a point at radius r shows what was at r·(1 + k·r²): straight lines bow outward (barrel) or in
      const z = p.fill && k > 0 ? 1 / (1 + k) : 1;
      remap(d, w, h, (x, y) => { const dx = (x - cx) / R, dy = (y - cy) / R, r2 = dx * dx + dy * dy, f = z * (1 + k * r2); return [cx + dx * f * R, cy + dy * f * R]; });
    },
  },
  tilt: {
    name: 'Worm’s-eye / bird’s-eye view',
    full: true,
    params: [['angle', 'Angle (− looking down · + looking up)', -100, 100, 50, 1], ['depth', 'Foreshortening', 0, 100, 50, 1]],
    run(d, p, w, h) { keystone(d, w, h, p.angle / 100, p.depth / 100, false); },
  },
  sideTilt: {
    name: 'Side view tilt (turn left / right)',
    full: true,
    params: [['angle', 'Angle (− left side away · + right side away)', -100, 100, 40, 1], ['depth', 'Foreshortening', 0, 100, 50, 1]],
    run(d, p, w, h) { keystone(d, w, h, p.angle / 100, p.depth / 100, true); },
  },
  dutch: {
    name: 'Dutch angle (tilted camera)',
    full: true,
    params: [['angle', 'Tilt (degrees)', -45, 45, 15, 1], ['fill', 'Zoom to fill the frame (0/1)', 0, 1, 1, 1]],
    run(d, p, w, h) {
      const a = (p.angle * Math.PI) / 180; if (!a) return;
      const c = Math.cos(a), sn = Math.sin(a), cx = (w - 1) / 2, cy = (h - 1) / 2;
      // zoom so the turned picture still covers the whole frame
      const z = p.fill ? 1 / (Math.abs(c) + Math.abs(sn) * Math.max(w / h, h / w)) : 1;
      remap(d, w, h, (x, y) => { const dx = (x - cx) * z, dy = (y - cy) * z; return [cx + dx * c + dy * sn, cy - dx * sn + dy * c]; });
    },
  },
  curvilinear: {
    name: 'Curvilinear perspective (bend lines)',
    full: true,
    params: [['horiz', 'Bend vertical lines (−in · +out)', -100, 100, 50, 1], ['vert', 'Bend horizontal lines (−in · +out)', -100, 100, 50, 1]],
    run(d, p, w, h) {
      const a = (p.horiz / 100) * 0.35, b = (p.vert / 100) * 0.35; if (!a && !b) return;
      const cx = (w - 1) / 2, cy = (h - 1) / 2;
      // like 4- and 5-point perspective: straight lines bow out (or in) through the middle of the frame
      remap(d, w, h, (x, y) => { const nx = (x - cx) / cx, ny = (y - cy) / cy; return [cx + (nx / (1 + a * (1 - ny * ny))) * cx, cy + (ny / (1 + b * (1 - nx * nx))) * cy]; });
    },
  },
  punch: {
    name: 'Extreme foreshortening (punch toward the viewer)',
    full: true,
    params: [['strength', 'Strength', 0, 100, 60, 1], ['size', 'Reach (% of the picture)', 10, 150, 60, 1], ['cx', 'Point left ↔ right (%)', 0, 100, 50, 1], ['cy', 'Point top ↕ bottom (%)', 0, 100, 50, 1]],
    run(d, p, w, h) {
      const k = p.strength / 100; if (!k) return;
      const cx = (p.cx / 100) * (w - 1), cy = (p.cy / 100) * (h - 1), R = Math.max(1, (p.size / 100) * Math.hypot(w, h) / 2);
      // the nearest thing (the point) gets much bigger, what's further out shrinks back toward its
      // place: a fist or a foot thrust at the camera
      remap(d, w, h, (x, y) => {
        const dx = x - cx, dy = y - cy, r = Math.hypot(dx, dy) / R; if (r >= 1) return [x, y];
        const f = Math.pow(r, 1 + 1.6 * k) / Math.max(1e-6, r); return [cx + dx * f, cy + dy * f];
      });
    },
  },
  blur: {
    name: 'Gaussian Blur',
    params: [['radius', 'Radius', 0, 60, 4, 1]],
    run(d, p, w, h) { if (p.radius > 0) gaussian(d, w, h, p.radius); },
  },
  sharpen: {
    name: 'Sharpen',
    params: [['amount', 'Amount', 0, 200, 60, 1], ['radius', 'Radius', 1, 10, 2, 1]],
    run(d, p, w, h) {
      const orig = new Uint8ClampedArray(d); gaussian(orig, w, h, p.radius);
      const a = p.amount / 100;
      for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = clamp(d[i + c] + (d[i + c] - orig[i + c]) * a, 0, 255);
    },
  },
  noise: {
    name: 'Noise',
    params: [['amount', 'Amount', 0, 100, 15, 1], ['mono', 'Monochrome (0/1)', 0, 1, 1, 1]],
    run(d, p) {
      const a = p.amount * 1.6;
      for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3]) continue;
        const n = (Math.random() - 0.5) * a;
        d[i] = clamp(d[i] + n, 0, 255);
        d[i + 1] = clamp(d[i + 1] + (p.mono ? n : (Math.random() - 0.5) * a), 0, 255);
        d[i + 2] = clamp(d[i + 2] + (p.mono ? n : (Math.random() - 0.5) * a), 0, 255);
      }
    },
  },
  posterize: {
    name: 'Posterize',
    params: [['levels', 'Levels', 2, 32, 6, 1]],
    run(d, p) { const s = 255 / (p.levels - 1); for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = Math.round(d[i + c] / s) * s; },
  },
  threshold: {
    name: 'Threshold (B/W)',
    params: [['level', 'Level', 0, 255, 128, 1]],
    run(d, p) { for (let i = 0; i < d.length; i += 4) { const v = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 >= p.level ? 255 : 0; d[i] = d[i + 1] = d[i + 2] = v; } },
  },
  invert: {
    name: 'Invert colors', params: [],
    run(d) { for (let i = 0; i < d.length; i += 4) { d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2]; } },
  },
  lumToAlpha: {
    name: 'Brightness → Opacity (scan line art)',
    params: [['cut', 'Paper cut-off', 0, 100, 10, 1]],
    run(d, p) {
      const cut = p.cut / 100;
      for (let i = 0; i < d.length; i += 4) {
        const l = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) / 255;
        const a = clamp((1 - l - cut) / (1 - cut || 1), 0, 1);
        d[i + 3] = d[i + 3] * a; d[i] = d[i + 1] = d[i + 2] = 0;
      }
    },
  },
  lineColor: {
    name: 'Change line color (uses current color)', params: [],
    run(d, p) { const [r, g, b] = hexToRgb(p.color); for (let i = 0; i < d.length; i += 4) { d[i] = r; d[i + 1] = g; d[i + 2] = b; } },
  },
  // Curves: drag points on a graph to remap tones — p.curves = { rgb, r, g, b }, each a list of
  // [x, y] points (0–1); RGB first, then each colour channel on its own
  toneCurve: {
    name: 'Curves', hidden: true,
    params: [['mix', 'Strength', 0, 100, 100, 1]],
    run(d, p) {
      const C = p.curves || {}, m = (p.mix ?? 100) / 100;
      const all = curveLUT(C.rgb), lr = curveLUT(C.r), lg = curveLUT(C.g), lb = curveLUT(C.b);
      const R = new Uint8ClampedArray(256), G = new Uint8ClampedArray(256), B = new Uint8ClampedArray(256);
      for (let v = 0; v < 256; v++) { R[v] = v + (lr[all[v]] - v) * m; G[v] = v + (lg[all[v]] - v) * m; B[v] = v + (lb[all[v]] - v) * m; }
      for (let i = 0; i < d.length; i += 4) { d[i] = R[d[i]]; d[i + 1] = G[d[i + 1]]; d[i + 2] = B[d[i + 2]]; }
    },
  },
  // a light on a flat drawing (see lighting.js); its direction / colour come from the light pad
  lighting: {
    name: 'Lighting', hidden: true, full: true,
    params: [['strength', 'Strength', 0, 100, 100, 1], ['depth', 'Depth (how rounded)', 0, 100, 35, 1], ['detail', 'Line detail', 0, 100, 40, 1], ['soft', 'Softness', 0, 100, 30, 1], ['shadows', 'Shadows', 0, 100, 60, 1], ['shine', 'Shine', 0, 100, 25, 1], ['cast', 'Cast shadows', 0, 100, 60, 1], ['ao', 'Shadows in creases', 0, 100, 40, 1], ['lampH', 'Lamp height (Lamp light)', 2, 100, 35, 1], ['gaps', 'Close gaps in line art', 0, 100, 30, 1]],
    run(d, p, w, h) { runLighting(d, p, w, h); },
  },
  gradientMap: {
    name: 'Gradient Map',
    params: [['mix', 'Strength', 0, 100, 100, 1]],
    // p.stops: [[pos 0–1, '#rrggbb'], …] mapped from dark to light
    run(d, p) {
      const stops = (p.stops && p.stops.length >= 2 ? p.stops : GRADIENT_PRESETS[0].stops).slice().sort((a, b) => a[0] - b[0]);
      const lut = gradientLUT(stops), m = p.mix / 100;
      for (let i = 0; i < d.length; i += 4) {
        const l = Math.round(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) * 3;
        d[i] += (lut[l] - d[i]) * m; d[i + 1] += (lut[l + 1] - d[i + 1]) * m; d[i + 2] += (lut[l + 2] - d[i + 2]) * m;
      }
    },
  },
};

// A smooth curve through the points (monotone cubic, so it never overshoots into wobbles), as
// a 256-entry lookup table. Points are [x, y] in 0–1; no points = a straight line.
export function curveLUT(pts) {
  const lut = new Uint8ClampedArray(256);
  const P = (pts && pts.length ? pts : [[0, 0], [1, 1]]).slice().sort((a, b) => a[0] - b[0]);
  if (P[0][0] > 0) P.unshift([0, P[0][1]]);
  if (P[P.length - 1][0] < 1) P.push([1, P[P.length - 1][1]]);
  const n = P.length, dx = [], sl = [], t = new Array(n);
  for (let i = 0; i < n - 1; i++) { dx[i] = Math.max(1e-6, P[i + 1][0] - P[i][0]); sl[i] = (P[i + 1][1] - P[i][1]) / dx[i]; }
  t[0] = sl[0]; t[n - 1] = sl[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = sl[i - 1] * sl[i] <= 0 ? 0 : (sl[i - 1] + sl[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (sl[i] === 0) { t[i] = t[i + 1] = 0; continue; }
    const a = t[i] / sl[i], b = t[i + 1] / sl[i], q = a * a + b * b;
    if (q > 9) { const k = 3 / Math.sqrt(q); t[i] = k * a * sl[i]; t[i + 1] = k * b * sl[i]; }
  }
  let k = 0;
  for (let v = 0; v < 256; v++) {
    const x = v / 255;
    while (k < n - 2 && x > P[k + 1][0]) k++;
    const h = dx[k], u = clamp((x - P[k][0]) / h, 0, 1), u2 = u * u, u3 = u2 * u;
    const y = (2 * u3 - 3 * u2 + 1) * P[k][1] + (u3 - 2 * u2 + u) * h * t[k] + (-2 * u3 + 3 * u2) * P[k + 1][1] + (u3 - u2) * h * t[k + 1];
    lut[v] = clamp(y, 0, 1) * 255;
  }
  return lut;
}

// 256-entry RGB lookup table for a gradient (stops sorted by position)
export function gradientLUT(stops) {
  const lut = new Uint8ClampedArray(256 * 3), rgb = stops.map(([pos, hex]) => [pos, ...hexToRgb(hex)]);
  for (let v = 0; v < 256; v++) {
    const t = v / 255;
    let k = 0; while (k < rgb.length - 2 && t > rgb[k + 1][0]) k++;
    const a = rgb[k], b = rgb[Math.min(k + 1, rgb.length - 1)];
    const f = b[0] > a[0] ? clamp((t - a[0]) / (b[0] - a[0]), 0, 1) : 0;
    for (let c = 0; c < 3; c++) lut[v * 3 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * f;
  }
  return lut;
}
const G = (name, ...cols) => ({ name, stops: cols.map((c, i) => [i / (cols.length - 1), c]) });
export const GRADIENT_PRESETS = [
  G('Noir', '#000000', '#3a3a3a', '#f2f2f2'),
  G('Sepia', '#1e0f05', '#7a4b26', '#e9cfa3', '#fff8ea'),
  G('Golden Hour', '#1b0a2a', '#b5323c', '#f6a03a', '#ffeab0'),
  G('Sunset', '#0d0630', '#6a1b6d', '#e8486a', '#ffb36b', '#fff1c1'),
  G('Ocean', '#020b1a', '#08386b', '#1f8ec2', '#9fe7f2', '#f2ffff'),
  G('Forest', '#06120a', '#1f4a2a', '#6a9a4a', '#dfe9b0'),
  G('Ice', '#05061a', '#2b3d8c', '#7fb8e8', '#ffffff'),
  G('Fire', '#000000', '#5a0a00', '#d43b00', '#ffb000', '#fff7c0'),
  G('Neon City', '#07021a', '#3a0ca3', '#f72585', '#4cc9f0', '#e8fbff'),
  G('Pastel Dream', '#5b5a8f', '#c79bd9', '#ffc4d6', '#fff4c9'),
  G('Mystic', '#0b0014', '#3c096c', '#9d4edd', '#e0aaff'),
  G('Blood Moon', '#050000', '#4a0000', '#b3001b', '#ff8a65'),
  G('Toxic', '#010a01', '#1f4d00', '#7fff00', '#f4ffcc'),
  G('Twilight', '#0f0c29', '#302b63', '#c06c84', '#f8b195'),
  G('Copper', '#120804', '#5e2c12', '#c26a35', '#f5c79a'),
  G('Infrared', '#000000', '#2b00ff', '#ff0055', '#ffee00', '#ffffff'),
  G('Duotone Pink/Blue', '#1a2a6c', '#ff6fb5'),
  G('Duotone Teal/Orange', '#004e5a', '#ff9e57'),
  G('Vintage Film', '#2b1d14', '#6b5a43', '#c2b280', '#f4ecd8'),
  G('Mint Chocolate', '#2a1810', '#5b3a29', '#98d8c8', '#f1fff8'),
];

export function gaussian(d, w, h, r) {
  // three box blurs ≈ gaussian, on premultiplied channels so transparent edges don't darken
  if (Math.min(w, h) < 3) return;
  const n = w * h, ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) { const a = d[i * 4 + 3] / 255; ch[3][i] = d[i * 4 + 3]; for (let c = 0; c < 3; c++) ch[c][i] = d[i * 4 + c] * a; }
  const box = Math.min(Math.max(1, Math.round(r / 1.7)), ((Math.min(w, h) - 1) / 2) | 0);
  if (box < 1) return;
  const tmp = new Float32Array(n);
  for (const a of ch) for (let pass = 0; pass < 3; pass++) { boxH(a, tmp, w, h, box); boxV(tmp, a, w, h, box); }
  for (let i = 0; i < n; i++) {
    const a = ch[3][i]; d[i * 4 + 3] = a;
    for (let c = 0; c < 3; c++) d[i * 4 + c] = a > 0 ? ch[c][i] / (a / 255) : 0;
  }
}
function boxH(src, dst, w, h, r) {
  const iarr = 1 / (r + r + 1);
  for (let y = 0; y < h; y++) {
    let ti = y * w, li = ti, ri = ti + r;
    const fv = src[ti], lv = src[ti + w - 1];
    let val = (r + 1) * fv;
    for (let j = 0; j < r; j++) val += src[ti + Math.min(j, w - 1)];
    for (let j = 0; j <= r; j++) { val += src[Math.min(ri++, y * w + w - 1)] - fv; dst[ti++] = val * iarr; }
    for (let j = r + 1; j < w - r; j++) { val += src[ri++] - src[li++]; dst[ti++] = val * iarr; }
    for (let j = Math.max(w - r, r + 1); j < w; j++) { val += lv - src[li++]; dst[ti++] = val * iarr; }
  }
}
function boxV(src, dst, w, h, r) {
  const iarr = 1 / (r + r + 1);
  for (let x = 0; x < w; x++) {
    let ti = x, li = ti, ri = ti + r * w;
    const fv = src[ti], lv = src[ti + w * (h - 1)];
    let val = (r + 1) * fv;
    for (let j = 0; j < r; j++) val += src[ti + Math.min(j, h - 1) * w];
    for (let j = 0; j <= r; j++) { val += src[Math.min(ri, x + (h - 1) * w)] - fv; ri += w; dst[ti] = val * iarr; ti += w; }
    for (let j = r + 1; j < h - r; j++) { val += src[ri] - src[li]; ri += w; li += w; dst[ti] = val * iarr; ti += w; }
    for (let j = Math.max(h - r, r + 1); j < h; j++) { val += lv - src[li]; li += w; dst[ti] = val * iarr; ti += w; }
  }
}

export { emptyRect, growRect };
