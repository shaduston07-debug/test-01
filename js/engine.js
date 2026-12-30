// Stamp-based stroke engine.
// Paint/erase stamps go into a per-stroke buffer that is composited onto the layer with
// the stroke opacity (so overlapping stamps never exceed it, like Procreate's "glaze").
// Smudge works directly on the layer.
import { makeCanvas, drawingCanvas, emptyRect, growRect, clampRect, clamp, hexToRgb } from './util.js';
import { snapshot, getBackup, pixelCmd } from './history.js';
import { getTintedTip, getTipMask, getGrain, isInkBrush, steadyInk } from './brushes.js';

const TAU = Math.PI * 2;
const smooth = (u) => { u = u < 0 ? 0 : u > 1 ? 1 : u; return u * u * (3 - 2 * u); };
// ibis "Duration" 100% ≈ a stretch of about eight brush widths (min a few pixels)
const fadeLen = (dur, size) => Math.max(4, (dur ?? 1) * 8 * size + 2);

export class StrokeEngine {
  constructor() {
    this.active = false;
    this.stampC = makeCanvas(64, 64);
    this.smudgeTmp = makeCanvas(64, 64);
  }

  ensure(w, h) {
    if (!this.buffer || this.buffer.width !== w || this.buffer.height !== h) {
      this.buffer = drawingCanvas(w, h);
      this.preview = drawingCanvas(w, h);
    }
  }

  // target: {canvas, layer, scale, matrix, toLocal}
  // o: {kind, color, size, opacity, symmetry, selection, simTaper, onChange}
  begin(target, brush, o) {
    if (o.steadyInk && isInkBrush(brush) && !brush.exact) brush = steadyInk(brush);
    // brushes that keep the original speed response and pressure/speed opacity (Pluma falcon)
    this.classic = !!(brush.classicSpeed || /pluma/i.test(brush.name || '') || brush.id === 'ibis-pluma-falcon');
    if (this.classic && o.solidColor) o = { ...o, solidColor: false };
    this.target = target; this.brush = brush; this.o = o;
    this.kind = o.kind || 'paint';
    // Colour-mixing brushes (Clip Studio's "Color mixing"): they paint through the smudge engine,
    // loading the brush colour into the paint the tip carries, so strokes blend with what is
    // already on the layer like wet paint.
    this.mix = null;
    if (this.kind === 'paint' && brush.mixOn) {
      const [mr, mg, mb] = hexToRgb(o.color || '#000000');
      this.mix = { r: mr, g: mg, b: mb, paint: clamp(brush.mixPaint ?? 0.5, 0, 1), density: clamp(brush.mixDensity ?? 0.9, 0, 1), stretch: clamp(brush.mixStretch ?? 0.6, 0, 1) };
      this.kind = 'smudge';
    }
    const W = target.canvas.width, H = target.canvas.height;
    this.W = W; this.H = H;
    this.ensure(W, H);
    this.tctx = target.canvas.getContext('2d');
    this.bctx = this.buffer.getContext('2d');
    this.bctx.setTransform(1, 0, 0, 1, 0, 0);
    this.bctx.globalCompositeOperation = 'source-over';
    this.bctx.clearRect(0, 0, W, H);
    this.size = o.size; this.opacity = o.opacity; this.scale = target.scale || 1;
    this.alphaLock = !!target.layer.alphaLock;
    // Fast path: plain painting on a normal 100% layer → the live stroke is drawn as an
    // overlay above the layer (no preview canvas, no per-frame copies).
    const L = target.layer;
    this.fast = !o.noFast && this.kind === 'paint' && !this.alphaLock && !o.selection && (L.opacity ?? 1) === 1 && (L.blend || 'source-over') === 'source-over';
    // Paint/erase don't touch the layer until the end, so only smudge needs a full snapshot.
    if (!o.noUndo && this.kind === 'smudge') snapshot(target.canvas);
    this.op = this.kind === 'erase' ? 'destination-out' : this.alphaLock ? 'source-atop' : 'source-over';
    this.tip = this.kind === 'paint' ? getTintedTip(brush, o.color) : getTintedTip(brush, '#000');
    this.mask = getTipMask(brush);
    this.dropGrain();
    this.grain = getGrain(brush);
    if (this.grain) {
      this.pattern = this.bctx.createPattern(this.grain, 'repeat');
    }
    this.bounds = emptyRect(); this.dirty = emptyRect(); this.frame = emptyRect(); this.vSm = null;
    // end taper: the last stamps are logged so the stroke's end can be re-drawn to a point on lift
    // ibis-style Fade: thickness / opacity ratios at the start and end of every stroke
    // (e.g. 185% = the ink swells into a blob), each over a "duration" of the stroke
    this.fade = brush.fadeStartSize != null || brush.fadeEndSize != null;
    const et = this.kind === 'smudge' ? 0 : (brush.endTaper ?? (brush.taperAlways ? brush.taper || 0 : 0));
    if (this.fade && this.kind !== 'smudge' && ((brush.fadeEndSize ?? 1) !== 1 || (brush.fadeEndAlpha ?? 1) !== 1)) {
      this.endLen = fadeLen(brush.fadeEndLen, this.size) / this.scale; this.endSize = brush.fadeEndSize ?? 1; this.endAlpha = brush.fadeEndAlpha ?? 1;
    } else {
      this.endLen = et > 0 ? (et * this.size * 4 + 1) / this.scale : 0; this.endSize = null; this.endAlpha = 1;
    }
    // post-correction amount (0 = strokes stay exactly as drawn … 1 = the brush's full end effect)
    this.liftK = clamp(o.liftAmount ?? (o.liftEffects ? 1 : 0), 0, 1);
    // ink blobs where strokes start / end (brush fades above 100 %): 0 = clean joins
    this.blobK = clamp(o.blobAmount ?? 0, 0, 1);
    if (!this.liftK) this.endLen = 0;
    this.tail = []; this.tailHead = 0;
    this.q = []; this.s = null; this.carry = 0; this.travel = 0; this.travelNow = 0; this.dir = 0; this.lastRaw = null;
    this.speed = 0; this.lastTime = null;
    this.sym = this.symTransforms(o.symmetry);
    if (this.kind !== 'smudge' && !this.fast) {
      const p = this.preview.getContext('2d');
      p.setTransform(1, 0, 0, 1, 0, 0); p.globalAlpha = 1; p.globalCompositeOperation = 'source-over';
      p.globalCompositeOperation = 'copy'; p.drawImage(target.canvas, 0, 0); p.globalCompositeOperation = 'source-over';
    } else if (this.kind === 'smudge') {
      const S = clamp(Math.ceil(this.size / this.scale), 2, 512);
      this.smS = S;
      this.smudgeBuf = makeCanvas(S, S);
      this.smudgeInit = false; this.sm = null;
      if (this.smudgeTmp.width < S) this.smudgeTmp = makeCanvas(S, S);
    }
    this.active = true;
  }

  symTransforms(sym) {
    if (!sym || sym.mode === 'off') return null;
    const cx = this.W / 2, cy = this.H / 2;
    const id = (x, y, a) => [x, y, a];
    const v = (x, y, a) => [2 * cx - x, y, Math.PI - a];
    const hz = (x, y, a) => [x, 2 * cy - y, -a];
    const both = (x, y, a) => [2 * cx - x, 2 * cy - y, a + Math.PI];
    if (sym.mode === 'vertical') return [id, v];
    if (sym.mode === 'horizontal') return [id, hz];
    if (sym.mode === 'quad') return [id, v, hz, both];
    if (sym.mode === 'radial') {
      const n = sym.count || 6, out = [];
      for (let k = 0; k < n; k++) {
        const t = (k / n) * TAU, c = Math.cos(t), s = Math.sin(t);
        out.push((x, y, a) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c, a + t]);
      }
      return out;
    }
    return null;
  }

  // p: doc-space {x, y, pressure, tilt}
  add(p) {
    if (!this.active) return;
    const l = this.target.toLocal(p.x, p.y);
    // Apple Pencil samples arrive unevenly (timestamps bunch up, positions sometimes only
    // update every other sample, pressure jitters). Brushes whose size / opacity follow
    // speed and pressure turned that into beads, so both are measured over time, not per sample.
    const pr = clamp(p.pressure, 0, 1);
    const hasT = p.time != null && this.lastTime != null;
    const dt = hasT ? clamp(p.time - this.lastTime, 0, 50) : 4;
    const pp = this.lastRaw ? this.lastRaw.p + (pr - this.lastRaw.p) * (1 - Math.exp(-Math.max(dt, 0.5) / 12)) : pr;
    const pt = { x: l.x, y: l.y, p: pp, t: p.tilt || 0, v: 0 };
    if (p.time != null) {
      // speed over a ~30 ms window of recent samples (screen px per ms)
      const H = this.speedHist || (this.speedHist = []);
      if (!this.lastRaw) H.length = 0;
      H.push(p.time, pt.x, pt.y);
      while (H.length > 6 && p.time - H[3] >= 30) H.splice(0, 3);
      const span = p.time - H[0];
      if (span >= 8) {
        const inst = Math.hypot(pt.x - H[1], pt.y - H[2]) * this.scale * (this.o.viewZoom || 1) / span;
        this.speed += (Math.min(inst, 8) - this.speed) * (1 - Math.exp(-Math.max(dt, 0.5) / 25));
      }
      this.lastTime = p.time;
    }
    pt.v = this.speed || 0;
    this.lastRaw = pt;
    if (!this.s) {
      this.s = { ...pt };
      this.q.push(this.s);
      this.stampAt(this.s);
      this.carry = this.spacingAt(this.s);
      return;
    }
    const k = 1 - clamp(this.brush.streamline, 0, 1) * 0.9;
    const s = {
      x: this.s.x + (pt.x - this.s.x) * k,
      y: this.s.y + (pt.y - this.s.y) * k,
      p: this.s.p + (pt.p - this.s.p) * Math.min(1, k * 1.6),
      t: pt.t, v: pt.v,
    };
    if (Math.hypot(s.x - this.s.x, s.y - this.s.y) < 0.35 / this.scale && Math.abs(s.p - this.s.p) < 0.02) return;
    this.s = s;
    this.pushPoint(s);
  }

  pushPoint(s) {
    const q = this.q; q.push(s);
    const n = q.length;
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, p: (a.p + b.p) / 2, t: (a.t + b.t) / 2, v: ((a.v || 0) + (b.v || 0)) / 2 });
    if (n === 2) { this.walk(q[0], mid(q[0], q[1])); return; }
    const a = mid(q[n - 3], q[n - 2]), c = q[n - 2], b = mid(q[n - 2], q[n - 1]);
    this.curve(a, c, b);
    if (q.length > 4) q.shift();
  }

  // quadratic segment a → b (control c), flattened into ~2 px pieces; no per-step allocations
  curve(a, c, b) {
    const len = Math.hypot(c.x - a.x, c.y - a.y) + Math.hypot(b.x - c.x, b.y - c.y);
    const steps = Math.max(1, Math.ceil(len / 2));
    const P = this._cp || (this._cp = [{ x: 0, y: 0, p: 0, t: 0, v: 0 }, { x: 0, y: 0, p: 0, t: 0, v: 0 }]);
    let prev = P[0], cur = P[1];
    prev.x = a.x; prev.y = a.y; prev.p = a.p; prev.t = a.t; prev.v = a.v || 0;
    const av = a.v || 0, bv = b.v || 0;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, u = 1 - t, k0 = u * u, k1 = 2 * u * t, k2 = t * t;
      cur.x = k0 * a.x + k1 * c.x + k2 * b.x; cur.y = k0 * a.y + k1 * c.y + k2 * b.y;
      cur.p = k0 * a.p + k1 * c.p + k2 * b.p; cur.t = k0 * a.t + k1 * c.t + k2 * b.t; cur.v = av * u + bv * t;
      this.walk(prev, cur);
      const tmp = prev; prev = cur; cur = tmp;
    }
  }

  walk(a, b) {
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
    if (len < 1e-6) return;
    if (len > 0.3) this.dir = Math.atan2(dy, dx);
    const pt = this._wp || (this._wp = { x: 0, y: 0, p: 0, t: 0, v: 0 });
    const av = a.v || 0, dv = (b.v || 0) - av;
    let pos = 0;
    while (pos + this.carry <= len) {
      pos += this.carry;
      const t = pos / len;
      pt.x = a.x + dx * t; pt.y = a.y + dy * t; pt.p = a.p + (b.p - a.p) * t; pt.t = a.t + (b.t - a.t) * t;
      // speed effects change gradually along the line (over ~2 brush widths), so uneven pen
      // sample timing can never show up as beads or dashes
      const vRaw = av + dv * t, step = Math.max(0.5, this.carry || 1);
      this.vSm = this.vSm == null ? vRaw : this.vSm + (vRaw - this.vSm) * Math.min(1, step / (this.classic ? this.size / this.scale * 2 + 6 : this.size / this.scale * 4 + 10));
      pt.v = this.vSm;
      this.travelNow = this.travel + pos;
      // stampAt returns the un-jittered size so spacing needn't recompute it
      this.carry = Math.max(0.4 / this.scale, this.stampAt(pt) * Math.max(this.kind === 'smudge' ? 0.12 : 0.01, this.brush.spacing)); // smudge: fewer, distance-scaled dabs
    }
    this.carry -= len - pos;
    this.travel += len;
  }

  sizeAt(pt) {
    const b = this.brush;
    const pr = b.pressureCurve ? Math.pow(pt.p, b.pressureCurve) : pt.p;
    // pressure can thin a stroke but never make it vanish: the lightest touch still draws at
    // "Lightest touch" (Settings › Pencil, default 35 %) of the size; opacity stays ≥ 50 %
    let s = this.size * Math.max(this.o.pressureFloor ?? 0.35, 1 - b.sizePressure * (1 - pr));
    s = Math.max(s, this.size * (b.minSize || 0));
    s *= 1 + (b.tiltSize || 0) * pt.t;
    // speed can thin a line a little (≤ 35 %), never make long fast lines vanish
    if (b.speedSize) s *= this.classic ? 1 - Math.min(0.35, b.speedSize * 0.6) * Math.min(1, (pt.v || 0) / 5) : 1 - Math.min(0.18, b.speedSize * 0.4) * Math.min(1, (pt.v || 0) / 6);
    if (this.fade) {
      let k = (b.fadeStartSize ?? 1);
      if (k > 1) k = 1 + (k - 1) * this.blobK; // ink blob at the start (0 = none)
      if (k !== 1) s *= k + (1 - k) * smooth((this.travelNow ?? this.travel) * this.scale / fadeLen(b.fadeStartLen, this.size));
    } else if ((this.o.simTaper || b.taperAlways) && b.taper > 0) {
      const L = b.taper * this.size * 4 + 1;
      s *= 0.15 + 0.85 * Math.min(1, (this.travelNow ?? this.travel) * this.scale / L);
    }
    return Math.max(0.3, s / this.scale);
  }
  spacingAt(pt) { return Math.max(0.4 / this.scale, this.sizeAt(pt) * Math.max(this.kind === 'smudge' ? 0.12 : 0.01, this.brush.spacing)); }

  stampAt(pt) {
    const b = this.brush;
    const base = this.sizeAt(pt);
    let size = base;
    if (b.sizeJitter) size *= 1 - b.sizeJitter * Math.random();
    // "opacity" dynamics are converted to per-stamp alpha so their steady state matches
    // Solid colour (default): pressure / tilt / speed change the size only — a stroke is always
    // the full colour, so overlapping strokes of one colour don't darken (like Procreate / CSP pens)
    const solid = this.o.solidColor;
    const o = solid ? 1 : Math.max(0.5, 1 - b.opacityPressure * (1 - pt.p)) * (1 - (b.tiltOpacity || 0) * pt.t) * (this.classic ? 1 - Math.min(0.25, (b.speedOpacity || 0) * 0.45) * Math.min(1, (pt.v || 0) / 5) : 1 - Math.min(0.15, (b.speedOpacity || 0) * 0.35) * Math.min(1, (pt.v || 0) / 6));
    const ao = o >= 0.999 ? 1 : 1 - Math.pow(1 - clamp(o, 0, 0.999), Math.max(0.02, b.spacing));
    let alpha = b.flow * (solid ? 1 : Math.max(0.3, 1 - (b.flowPressure || 0) * (1 - pt.p))) * ao;
    if (this.fade && (b.fadeStartAlpha ?? 1) !== 1) {
      let k = b.fadeStartAlpha;
      if (k > 1) k = 1 + (k - 1) * this.blobK;
      alpha = Math.min(1, alpha * (k + (1 - k) * smooth((this.travelNow ?? this.travel) * this.scale / fadeLen(b.fadeStartLen, this.size))));
    }
    if (this.kind === 'smudge') this.smP = pt.p ?? 1;
    let x = pt.x, y = pt.y;
    if (b.scatter) { x += (Math.random() - 0.5) * 2 * size * b.scatter; y += (Math.random() - 0.5) * 2 * size * b.scatter; }
    let ang = (b.rotation || 0) * Math.PI / 180 + (b.follow ? this.dir : 0) + (Math.random() - 0.5) * TAU * (b.angleJitter || 0);
    if (size < 1) { alpha *= size; size = 1; }
    const pad = size * 0.75 + 2;
    if (this.endLen) this.logStamp(x, y, size, alpha, ang);
    if (!this.sym) {
      // common case: no symmetry — no arrays, no closures
      if (this.kind === 'smudge') this.smudgeStamp(x, y, size, alpha); else this.drawStamp(x, y, size, alpha, ang);
      growRect(this.bounds, x, y, pad); growRect(this.dirty, x, y, pad); growRect(this.frame, x, y, pad);
      return base;
    }
    for (const f of this.sym) {
      const [sx, sy, sa] = f(x, y, ang);
      if (this.kind === 'smudge') this.smudgeStamp(sx, sy, size, alpha);
      else this.drawStamp(sx, sy, size, alpha, sa);
      growRect(this.bounds, sx, sy, pad); growRect(this.dirty, sx, sy, pad); growRect(this.frame, sx, sy, pad);
    }
    return base;
  }

  logStamp(x, y, size, alpha, ang) {
    const d = this.travelNow ?? this.travel, T = this.tail;
    T.push(x, y, size, alpha, ang, d);
    // keep only what a lift could still re-draw (taper length + a couple of stamp widths)
    const keep = d - this.endLen - size * 2 - 4;
    while (this.tailHead < T.length && T[this.tailHead + 5] < keep) this.tailHead += 6;
    if (this.tailHead > 6000) { T.splice(0, this.tailHead); this.tailHead = 0; }
  }
  // Re-draw the end of the stroke narrowing to a point (called on lift, before the stroke is
  // committed). Only the area under the tail's stamps is cleared and repainted, so the rest
  // of the stroke is untouched.
  taperEnd() {
    this.flushGrain();
    const T = this.tail, total = this.travel, L = this.endLen;
    if (!L || T.length - this.tailHead < 12) return;
    const grow = this.endSize != null ? Math.max(1, this.endSize) : 1;
    const ctx = this.bctx, rr = (i) => T[i + 2] * grow * Math.max(1, this.brush.roundness || 1) * 0.75 + 1.5;
    let first = -1;
    for (let i = this.tailHead; i < T.length; i += 6) if (total - T[i + 5] < L) { first = i; break; }
    if (first < 0) return;
    const sym = this.sym || [null];
    const path = new Path2D();
    for (let i = first; i < T.length; i += 6) for (const f of sym) {
      const [x, y] = f ? f(T[i], T[i + 1], 0) : [T[i], T[i + 1]];
      path.moveTo(x + rr(i), y); path.arc(x, y, rr(i), 0, TAU);
      growRect(this.bounds, x, y, rr(i) + 2); growRect(this.frame, x, y, rr(i) + 2);
    }
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'destination-out'; ctx.globalAlpha = 1; ctx.fill(path);
    ctx.restore();
    ctx.save(); ctx.clip(path);
    for (let i = this.tailHead; i < T.length; i += 6) {
      const rem = total - T[i + 5];
      let size = T[i + 2], alpha = T[i + 3];
      if (rem < L) {
        const u = Math.max(0, rem / L);
        const k = this.liftK;
        if (this.endSize != null) {
          const bl = (r) => (r > 1 ? 1 + (r - 1) * this.blobK : r);
          const f = smooth(u), es = 1 + (bl(this.endSize) - 1) * k, ea = 1 + (bl(this.endAlpha) - 1) * k;
          size *= es + (1 - es) * f;
          alpha = Math.min(1, alpha * (ea + (1 - ea) * f));
        } else size *= 1 - k * 0.9 * (1 - Math.sqrt(u));
      }
      if (size < 1) { alpha *= size; size = 1; }
      for (const f of sym) {
        if (f) { const [x, y, a] = f(T[i], T[i + 1], T[i + 4]); this.drawStamp(x, y, size, alpha, a); }
        else this.drawStamp(T[i], T[i + 1], size, alpha, T[i + 4]);
      }
    }
    this.flushGrain(); // the tail's dabs must land inside the clip
    ctx.restore();
    this.markFrame();
  }

  drawStamp(x, y, size, alpha, ang) {
    const ctx = this.bctx, b = this.brush;
    const w = size, h = size * (b.roundness || 1);
    const c = Math.cos(ang), s = Math.sin(ang);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    if (!this.grain) {
      ctx.setTransform(c, s, -s, c, x, y);
      ctx.drawImage(this.tip, -w / 2, -h / 2, w, h);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      return;
    }
    // grain: each dab is prepared in its own cell of an atlas canvas — the tip, then the
    // canvas-anchored texture cut out of it ('destination-out' with the inverted grain only
    // touches that cell) — and the cells are copied onto the stroke in batches. Same pixels as
    // masking every dab on a scratch canvas, but the GPU hand-over happens once per batch
    // instead of once per dab (that was the lag on iPad with small, textured pencils).
    const r = Math.ceil(Math.hypot(w, h) / 2) + 1, S = 2 * r;
    let A = this.atlas;
    if (!A || A.size < S + 2) A = this.atlas = { c: makeCanvas(Math.max(512, (S + 2) * 8), Math.max(512, (S + 2) * 8)), size: Math.max(512, (S + 2) * 8), x: 0, y: 0, row: 0, q: [] };
    if (A.x + S + 2 > A.size) { A.x = 0; A.y += A.row; A.row = 0; }
    if (A.y + S + 2 > A.size) { this.flushGrain(); A.x = A.y = A.row = 0; }
    const cx = A.x + 1, cy = A.y + 1;
    A.x += S + 2; A.row = Math.max(A.row, S + 2);
    const sc = A.c.getContext('2d');
    sc.setTransform(1, 0, 0, 1, 0, 0);
    sc.globalCompositeOperation = 'source-over';
    sc.clearRect(cx - 1, cy - 1, S + 2, S + 2);
    sc.setTransform(c, s, -s, c, cx + r, cy + r);
    sc.drawImage(this.tip, -w / 2, -h / 2, w, h);
    sc.setTransform(1, 0, 0, 1, 0, 0);
    sc.globalCompositeOperation = 'destination-out';
    const t = this.grainTileFor(S), tw = t.tw, th = t.th;
    const gx = (((x - r) % tw) + tw) % tw, gy = (((y - r) % th) + th) % th;
    sc.drawImage(t.inv, gx, gy, S, S, cx, cy, S, S);
    sc.globalCompositeOperation = 'source-over';
    A.q.push(cx, cy, S, x - r, y - r, ctx.globalAlpha);
  }
  // copy the queued grain dabs onto the stroke (in order, each with its own alpha)
  flushGrain() {
    const A = this.atlas;
    if (!A || !A.q.length) return;
    const ctx = this.bctx, q = A.q, ga = ctx.globalAlpha;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (let i = 0; i < q.length; i += 6) { ctx.globalAlpha = q[i + 5]; ctx.drawImage(A.c, q[i], q[i + 1], q[i + 2], q[i + 2], q[i + 3], q[i + 4], q[i + 2], q[i + 2]); }
    ctx.globalAlpha = ga;
    A.q.length = 0; A.x = A.y = A.row = 0;
  }
  dropGrain() { if (this.atlas) { this.atlas.q.length = 0; this.atlas.x = this.atlas.y = this.atlas.row = 0; } }

  // The grain at its brush scale, repeated so that any S×S window starting inside the first tile fits.
  grainTileFor(S) {
    const g = this.grain, gs = this.brush.grainScale || 1;
    const tw = Math.max(1, g.width * gs), th = Math.max(1, g.height * gs);
    const need = Math.ceil((S + Math.max(tw, th)) / Math.min(tw, th)) + 1;
    const cur = this._grainTile;
    if (cur && cur.g === g && cur.gs === gs && cur.n >= need) return cur;
    const n = Math.max(2, need), c = makeCanvas(Math.ceil(tw * n), Math.ceil(th * n)), x = c.getContext('2d');
    x.imageSmoothingEnabled = true;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) x.drawImage(g, i * tw, j * th, tw, th);
    // inverted (1 − grain) for cutting the texture out with 'destination-out'
    const inv = makeCanvas(c.width, c.height), ix = inv.getContext('2d');
    ix.fillStyle = '#000'; ix.fillRect(0, 0, c.width, c.height);
    ix.globalCompositeOperation = 'destination-out'; ix.drawImage(c, 0, 0);
    return (this._grainTile = { c, inv, g, gs, n, tw, th });
  }

  // Smudge / blend, like Procreate's smudge and Clip Studio's blend tools.
  // Runs entirely on the CPU in floating point: the layer is read once in 256 px tiles (only
  // where the tip goes), mixed in memory, and written back once per screen update. No GPU round
  // trips per dab (those stalled the iPad), and no 8-bit rounding drift.
  // · strength is per distance travelled (not per dab), pressure sets how much paint moves
  // · the tip carries paint and mixes in fresh paint as it travels (Smudge strength = how far)
  // · premultiplied mixing: smudges transparency both ways; alpha lock keeps opacity
  // · smudgeMode 'blur' softens what is under the tip instead of dragging it
  smTile(tx, ty) {
    const k = tx + ',' + ty, T = 256, st = this.sm;
    let t = st.tiles.get(k);
    if (!t) {
      const x = tx * T, y = ty * T, w = Math.min(T, this.W - x), h = Math.min(T, this.H - y);
      const id = this.tctx.getImageData(x, y, w, h);
      t = { x, y, w, h, id, d: id.data, dirty: null };
      st.tiles.set(k, t);
    }
    return t;
  }
  // straight RGBA (0-255) at integer pixel → premultiplied floats in out[o..o+3]
  smGet(x, y, out, o) {
    if (x < 0 || y < 0 || x >= this.W || y >= this.H) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0; return; }
    const t = this.smTile(x >> 8, y >> 8), i = ((y - t.y) * t.w + (x - t.x)) * 4, d = t.d, a = d[i + 3] / 255;
    out[o] = d[i] * a; out[o + 1] = d[i + 1] * a; out[o + 2] = d[i + 2] * a; out[o + 3] = a;
  }
  smSet(x, y, r, g, b, a) {
    const t = this.smTile(x >> 8, y >> 8), i = ((y - t.y) * t.w + (x - t.x)) * 4, d = t.d;
    if (a <= 0.0005) { d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 0; }
    else { const k = 1 / a; d[i] = r * k; d[i + 1] = g * k; d[i + 2] = b * k; d[i + 3] = a * 255; } // Uint8Clamped rounds to nearest
    const lx = x - t.x, ly = y - t.y, r0 = t.dirty;
    if (!r0) t.dirty = { x0: lx, y0: ly, x1: lx, y1: ly };
    else { if (lx < r0.x0) r0.x0 = lx; if (lx > r0.x1) r0.x1 = lx; if (ly < r0.y0) r0.y0 = ly; if (ly > r0.y1) r0.y1 = ly; }
  }
  // write changed tile areas back to the layer (once per frame, and at the end)
  smFlush() {
    const st = this.sm; if (!st) return;
    for (const t of st.tiles.values()) {
      const r = t.dirty; if (!r) continue;
      this.tctx.putImageData(t.id, t.x, t.y, r.x0, r.y0, r.x1 - r.x0 + 1, r.y1 - r.y0 + 1);
      t.dirty = null;
    }
  }
  smudgeSetup() {
    const N = clamp(Math.ceil(this.size / this.scale), 4, 160); // carried-paint resolution
    // tip shape as floats (alpha of the brush mask), sampled at N×N
    const mc = makeCanvas(N, N), mx = mc.getContext('2d', { willReadFrequently: true });
    mx.drawImage(this.mask, 0, 0, N, N);
    const md = mx.getImageData(0, 0, N, N).data, mask = new Float32Array(N * N);
    for (let i = 0; i < N * N; i++) mask[i] = md[i * 4 + 3] / 255;
    this.sm = { N, mask, buf: new Float32Array(N * N * 4), tiles: new Map(), init: false, last: null, px: new Float32Array(4) };
  }
  smudgeStamp(x, y, size, alpha) {
    const st = this.sm || (this.smudgeSetup(), this.sm), N = st.N, buf = st.buf, px = st.px;
    const blur = this.brush.smudgeMode === 'blur';
    const sx = x - size / 2, sy = y - size / 2, inv = N / size;
    const x0 = Math.max(0, Math.floor(sx)), y0 = Math.max(0, Math.floor(sy));
    const x1 = Math.min(this.W - 1, Math.ceil(sx + size)), y1 = Math.min(this.H - 1, Math.ceil(sy + size));
    if (x1 < x0 || y1 < y0) return;
    // sample the canvas under the tip at N×N (premultiplied)
    const sampleInto = (dst, keep) => {
      for (let v = 0; v < N; v++) for (let u = 0; u < N; u++) {
        this.smGet(Math.floor(sx + (u + 0.5) / inv), Math.floor(sy + (v + 0.5) / inv), px, 0);
        const o = (v * N + u) * 4;
        if (keep == null) { dst[o] = px[0]; dst[o + 1] = px[1]; dst[o + 2] = px[2]; dst[o + 3] = px[3]; }
        else { const f = 1 - keep; dst[o] = dst[o] * keep + px[0] * f; dst[o + 1] = dst[o + 1] * keep + px[1] * f; dst[o + 2] = dst[o + 2] * keep + px[2] * f; dst[o + 3] = dst[o + 3] * keep + px[3] * f; }
      }
    };
    const mix = this.mix;
    let first = false;
    if (!st.init) { sampleInto(buf, null); st.init = true; st.last = { x, y }; first = true; if (!blur && !mix) return; }
    const d = first ? size * 0.35 : st.last ? Math.hypot(x - st.last.x, y - st.last.y) : size * 0.1; // a mixing brush's tap leaves a dab
    st.last = { x, y };
    const step = clamp(d / Math.max(1, size), 0.02, 1);
    const p = this.smP ?? 1;
    const strength = mix ? mix.stretch : clamp(this.brush.smudgeStrength ?? 0.7, 0, 1);
    // per brush-width of travel: ~45% at light pressure, ~85–95% when pressing firmly
    const perDiam = clamp(alpha * this.opacity, 0, 1) * (0.5 + 0.5 * p) * (blur ? 1.1 : 1.15);
    const a = 1 - Math.pow(1 - clamp(perDiam, 0, 0.98), step);
    if (a <= 0.002) return;
    // blur source: a box-averaged copy of the area (radius ≈ a third of the tip), N×N
    let src = buf;
    if (blur) {
      src = st.blurBuf || (st.blurBuf = new Float32Array(N * N * 4));
      const k = 6, cell = (size * 2) / k, grid = new Float32Array(k * k * 4), bx0 = x - size, by0 = y - size;
      const sub = Math.max(1, Math.min(6, Math.round(cell / 4))); // samples per cell side
      for (let gy = 0; gy < k; gy++) for (let gx = 0; gx < k; gx++) {
        let r = 0, g = 0, b = 0, al = 0;
        for (let j = 0; j < sub; j++) for (let i = 0; i < sub; i++) {
          this.smGet(Math.floor(bx0 + (gx + (i + 0.5) / sub) * cell), Math.floor(by0 + (gy + (j + 0.5) / sub) * cell), px, 0);
          r += px[0]; g += px[1]; b += px[2]; al += px[3];
        }
        const q = 1 / (sub * sub), o = (gy * k + gx) * 4; grid[o] = r * q; grid[o + 1] = g * q; grid[o + 2] = b * q; grid[o + 3] = al * q;
      }
      // bilinear upsample of the averaged grid into the tip (the tip is the middle half of it)
      for (let v = 0; v < N; v++) for (let u = 0; u < N; u++) {
        const fx = clamp((size / 2 + (u + 0.5) / inv) / cell - 0.5, 0, k - 1), fy = clamp((size / 2 + (v + 0.5) / inv) / cell - 0.5, 0, k - 1);
        const ix = Math.min(k - 2, Math.floor(fx)), iy = Math.min(k - 2, Math.floor(fy)), tx = fx - ix, ty = fy - iy, o = (v * N + u) * 4;
        for (let c = 0; c < 4; c++) {
          const g00 = grid[(iy * k + ix) * 4 + c], g10 = grid[(iy * k + ix + 1) * 4 + c], g01 = grid[((iy + 1) * k + ix) * 4 + c], g11 = grid[((iy + 1) * k + ix + 1) * 4 + c];
          src[o + c] = (g00 * (1 - tx) + g10 * tx) * (1 - ty) + (g01 * (1 - tx) + g11 * tx) * ty;
        }
      }
    }
    if (mix) {
      // the paint on the tip: carried colour mixed with the brush colour (Amount of paint), its
      // opacity pulled towards full (Density of paint). On bare canvas it is the brush colour.
      src = st.mixBuf || (st.mixBuf = new Float32Array(N * N * 4));
      const pa = mix.paint, de = mix.density, R = mix.r, G = mix.g, B = mix.b;
      for (let o = 0, n = N * N * 4; o < n; o += 4) {
        const ca = buf[o + 3];
        let cr = R, cg = G, cb = B;
        if (ca > 0.001) { const k = 1 / ca; cr = buf[o] * k; cg = buf[o + 1] * k; cb = buf[o + 2] * k; cr += (R - cr) * pa; cg += (G - cg) * pa; cb += (B - cb) * pa; }
        // where the canvas is empty the paint amount also sets how much colour goes down
        const sa = ca + (1 - ca) * de;
        src[o] = cr * sa; src[o + 1] = cg * sa; src[o + 2] = cb * sa; src[o + 3] = sa;
      }
    }
    // mix: canvas × (1 − w) + source × w, w = a × tip   (alpha lock: keep the canvas opacity)
    const lock = this.alphaLock, mask = st.mask;
    for (let yy = y0; yy <= y1; yy++) {
      const v = Math.floor((yy + 0.5 - sy) * inv); if (v < 0 || v >= N) continue;
      // walk the row tile by tile: one tile lookup per segment, then plain array access
      for (let xs = x0; xs <= x1;) {
        const t = this.smTile(xs >> 8, yy >> 8), d = t.d, ly = yy - t.y, xe = Math.min(x1, t.x + t.w - 1);
        let dx0 = -1, dx1 = -1;
        for (let xx = xs; xx <= xe; xx++) {
          const u = Math.floor((xx + 0.5 - sx) * inv); if (u < 0 || u >= N) continue;
          const m = mask[v * N + u]; if (m <= 0.002) continue;
          const w = a * m, o = (v * N + u) * 4, i = (ly * t.w + (xx - t.x)) * 4;
          const da = d[i + 3] / 255;
          let r, g, bb, al;
          if (lock) {
            if (da <= 0) continue;
            const sa = src[o + 3], ws = w * sa;
            const dr = d[i], dg = d[i + 1], db = d[i + 2];
            const sr = sa > 0 ? src[o] / sa * 255 : dr, sg = sa > 0 ? src[o + 1] / sa * 255 : dg, sb = sa > 0 ? src[o + 2] / sa * 255 : db;
            d[i] = dr + (sr - dr) * ws; d[i + 1] = dg + (sg - dg) * ws; d[i + 2] = db + (sb - db) * ws;
          } else {
            const f = 1 - w;
            // premultiplied lerp (canvas pixels are straight 0-255; src is premultiplied 0-255·a)
            r = d[i] * da * f + src[o] * w; g = d[i + 1] * da * f + src[o + 1] * w; bb = d[i + 2] * da * f + src[o + 2] * w; al = da * f + src[o + 3] * w;
            if (al <= 0.0005) { d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 0; }
            else { const k = 1 / al; d[i] = r * k; d[i + 1] = g * k; d[i + 2] = bb * k; d[i + 3] = al * 255; }
          }
          const lx = xx - t.x; if (dx0 < 0) dx0 = lx; dx1 = lx;
        }
        if (dx0 >= 0) { const r0 = t.dirty; if (!r0) t.dirty = { x0: dx0, y0: ly, x1: dx1, y1: ly }; else { if (dx0 < r0.x0) r0.x0 = dx0; if (dx1 > r0.x1) r0.x1 = dx1; if (ly < r0.y0) r0.y0 = ly; if (ly > r0.y1) r0.y1 = ly; } }
        xs = xe + 1;
      }
    }
    // the tip mixes in fresh paint from under it as it travels
    if (!blur) sampleInto(buf, Math.pow(0.12 + 0.83 * strength, step));
  }

  // QuickShape: replace the stroke with a clean path (local coords, each {x,y,p,t}).
  reshape(points) {
    if (!this.active || this.kind === 'smudge') return;
    this.dirty = { ...this.bounds }; this.markFrame();
    this.dropGrain();
    this.bctx.setTransform(1, 0, 0, 1, 0, 0);
    this.bctx.clearRect(0, 0, this.W, this.H);
    // redraw like a real stroke of this pen: start fade from 0, end taper on lift (tail)
    this.carry = 0; this.travel = 0; this.travelNow = 0; this.tail = []; this.tailHead = 0; this.vSm = null;
    for (let i = 1; i < points.length; i++) this.walk(points[i - 1], points[i]);
    this.flushGrain();
    this.q = []; this.s = null;
  }
  avgPressure() { return this.lastRaw ? this.lastRaw.p : 1; }

  // Area changed since the last screen frame, in document coordinates (null = nothing).
  // Lets the app repaint just that part of the screen while a stroke is in progress.
  markFrame() { const b = this.bounds, f = this.frame; if (!b || !f) return; f.x0 = Math.min(f.x0, b.x0); f.y0 = Math.min(f.y0, b.y0); f.x1 = Math.max(f.x1, b.x1); f.y1 = Math.max(f.y1, b.y1); }
  takeFrame() {
    const f = this.frame;
    if (!f || !(f.x1 > f.x0 && f.y1 > f.y0)) return null;
    this.frame = emptyRect();
    const m = this.target && this.target.matrix;
    if (!m) return f;
    const out = emptyRect();
    for (const [x, y] of [[f.x0, f.y0], [f.x1, f.y0], [f.x0, f.y1], [f.x1, f.y1]]) { const p = m.transformPoint({ x, y }); growRect(out, p.x, p.y, 1); }
    return out;
  }

  // The stroke buffer is an 8-bit premultiplied canvas: hundreds of faint overlapping dabs drift
  // its colour (rounding), so soft edges / light pressure came out a different shade from the
  // chosen colour ("a second layer" over a fill of the same colour). A paint stroke is one colour,
  // so the buffer's colour is reset to exactly that colour, keeping only its alpha.
  trueColor(r) {
    if (this.kind !== 'paint' || !this.o.color || r.w <= 0 || r.h <= 0) return;
    const b = this.bctx;
    // 'source-in' is unbounded: clip to the rectangle or it would wipe the rest of the stroke
    b.save(); b.setTransform(1, 0, 0, 1, 0, 0); b.beginPath(); b.rect(r.x, r.y, r.w, r.h); b.clip();
    b.globalAlpha = 1; b.globalCompositeOperation = 'source-in';
    b.fillStyle = this.o.color; b.fillRect(r.x, r.y, r.w, r.h);
    b.restore();
  }

  updatePreview() {
    this.flushGrain();
    if (this.active && this.kind === 'smudge') { this.smFlush(); return; }
    if (!this.active || this.kind === 'smudge') return;
    if (this.fast) { this.dirty = emptyRect(); return; }
    const r = clampRect(this.dirty, this.W, this.H);
    this.dirty = emptyRect();
    if (r.w <= 0 || r.h <= 0) return;
    const sel = this.o.selection;
    const { x, y, w, h } = r;
    if (sel) {
      const b = this.bctx;
      b.save();
      // 'destination-in' is an unbounded operator: without the clip it would erase everything
      // outside this rectangle (the rest of the stroke painted in earlier frames)
      b.setTransform(1, 0, 0, 1, 0, 0); // the stroke context may carry a stamp transform
      b.beginPath(); b.rect(x, y, w, h); b.clip();
      b.globalCompositeOperation = 'destination-in'; b.globalAlpha = 1;
      if (this.target.matrix) {
        const m = this.target.matrix.inverse(); b.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
        b.drawImage(sel, 0, 0);
      } else b.drawImage(sel, x, y, w, h, x, y, w, h);
      b.restore();
    }
    this.trueColor(r);
    // only the changed rectangle is recomposited (source-rect copies, no full-canvas clip draws)
    const p = this.preview.getContext('2d');
    p.globalAlpha = 1; p.globalCompositeOperation = 'source-over';
    p.clearRect(x, y, w, h);
    p.drawImage(this.target.canvas, x, y, w, h, x, y, w, h);
    p.globalAlpha = this.opacity; p.globalCompositeOperation = this.op;
    p.drawImage(this.buffer, x, y, w, h, x, y, w, h);
    p.globalAlpha = 1; p.globalCompositeOperation = 'source-over';
  }

  previewFor(canvas) {
    return this.active && !this.fast && this.kind !== 'smudge' && this.target && canvas === this.target.canvas ? this.preview : null;
  }
  overlayFor(canvas) {
    this.flushGrain();
    if (!(this.active && this.fast && this.target && canvas === this.target.canvas)) return null;
    return { canvas: this.buffer, alpha: this.opacity, rect: clampRect(this.bounds, this.W, this.H) };
  }

  end(label) {
    if (!this.active) return null;
    this.flushGrain();
    if (this.kind === 'smudge') { this.smFlush(); this.sm = null; }
    if (this.kind !== 'smudge' && this.lastRaw && this.s) this.pushPoint({ ...this.lastRaw });
    if (this.kind !== 'smudge' && this.q.length >= 2) {
      const q = this.q, n = q.length;
      this.walk({ x: (q[n - 2].x + q[n - 1].x) / 2, y: (q[n - 2].y + q[n - 1].y) / 2, p: (q[n - 2].p + q[n - 1].p) / 2, t: q[n - 1].t }, q[n - 1]);
    }
    if (this.kind !== 'smudge' && this.liftK > 0) this.taperEnd();
    const rect = clampRect(this.bounds, this.W, this.H);
    // the preview is discarded now; only the selection mask still has to be applied
    if (this.kind !== 'smudge' && this.o.selection && rect.w > 0 && rect.h > 0) {
      this.dirty = { ...this.bounds };
      const b = this.bctx;
      b.save(); b.setTransform(1, 0, 0, 1, 0, 0); b.globalAlpha = 1; b.beginPath(); b.rect(rect.x, rect.y, rect.w, rect.h); b.clip(); b.globalCompositeOperation = 'destination-in';
      if (this.target.matrix) {
        const m = this.target.matrix.inverse(); b.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
        b.drawImage(this.o.selection, 0, 0);
      } else b.drawImage(this.o.selection, rect.x, rect.y, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
      b.restore();
    }
    let before = null;
    if (this.kind !== 'smudge' && rect.w > 0 && rect.h > 0 && !this.o.noUndo) {
      before = makeCanvas(rect.w, rect.h);
      before.getContext('2d').drawImage(this.target.canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
    }
    if (this.kind !== 'smudge' && rect.w > 0 && rect.h > 0) {
      this.trueColor(rect);
      const t = this.tctx;
      t.save();
      t.globalAlpha = this.opacity; t.globalCompositeOperation = this.op;
      t.drawImage(this.buffer, rect.x, rect.y, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
      t.restore();
    }
    this.active = false;
    this.markFrame();
    return this.o.noUndo ? null : pixelCmd(this.target.canvas, rect, label || this.kind, this.o.onChange, before);
  }

  cancel() {
    if (!this.active) return;
    this.dropGrain();
    if (this.kind === 'smudge') {
      this.sm = null;
      const r = clampRect(this.bounds, this.W, this.H);
      if (r.w > 0 && r.h > 0) {
        this.tctx.clearRect(r.x, r.y, r.w, r.h);
        this.tctx.drawImage(getBackup(), r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
      }
    }
    this.active = false; this.markFrame();
  }
}

// ── QuickShape detection (doc-space points) ──
// Each candidate shape is fitted and scored; a shape is only used when the stroke really is that
// shape (otherwise the stroke is left alone). zoom = view zoom, so tolerances are in screen terms.
function resample(pts, n) {
  const L = [0];
  for (let i = 1; i < pts.length; i++) L.push(L[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  const tot = L[L.length - 1], out = [];
  for (let k = 0, j = 0; k < n; k++) {
    const d = tot * k / (n - 1);
    while (j < pts.length - 2 && L[j + 1] < d) j++;
    const t = L[j + 1] > L[j] ? (d - L[j]) / (L[j + 1] - L[j]) : 0;
    out.push({ x: pts[j].x + (pts[j + 1].x - pts[j].x) * t, y: pts[j].y + (pts[j + 1].y - pts[j].y) * t });
  }
  return { q: out, len: tot };
}
const segDist = (p, a, b) => { const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy || 1; const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)); return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t); };
function rdp(q, i0, i1, eps, out) {
  let best = -1, dm = 0;
  for (let i = i0 + 1; i < i1; i++) { const d = segDist(q[i], q[i0], q[i1]); if (d > dm) { dm = d; best = i; } }
  if (dm > eps) { rdp(q, i0, best, eps, out); out.push(best); rdp(q, best, i1, eps, out); }
}
const angleAt = (a, b, c) => { const u = [a.x - b.x, a.y - b.y], v = [c.x - b.x, c.y - b.y]; return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / ((Math.hypot(...u) * Math.hypot(...v)) || 1)))) * 180 / Math.PI; };
function circle3(a, b, c) {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a.x * a.x + a.y * a.y, b2 = b.x * b.x + b.y * b.y, c2 = c.x * c.x + c.y * c.y;
  const cx = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d, cy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { cx, cy, r: Math.hypot(a.x - cx, a.y - cy) };
}
// least-squares circle through a set of points (Kåsa fit)
function fitCircle(q) {
  let sx = 0, sy = 0; for (const p of q) { sx += p.x; sy += p.y; }
  const mx = sx / q.length, my = sy / q.length;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const p of q) { const u = p.x - mx, v = p.y - my; suu += u * u; svv += v * v; suv += u * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u; }
  const det = suu * svv - suv * suv; if (Math.abs(det) < 1e-9) return null;
  const e = 0.5 * (suuu + suvv), f = 0.5 * (svvv + svuu);
  const uc = (e * svv - f * suv) / det, vc = (f * suu - e * suv) / det;
  return { cx: mx + uc, cy: my + vc, r: Math.sqrt(uc * uc + vc * vc + (suu + svv) / q.length) };
}
// mean distance from the points to a (closed or open) polygon
function polyErr(q, v, closed) {
  let e = 0; const n = v.length, m = closed ? n : n - 1;
  for (const p of q) { let d = Infinity; for (let i = 0; i < m; i++) d = Math.min(d, segDist(p, v[i], v[(i + 1) % n])); e += d; }
  return e / q.length;
}
// What the stroke was meant to be. Order of work:
//  1. clean the stroke: the pen rests (and often drifts into a little hook) while waiting for
//     the shape, and closed shapes overshoot or stop short of where they began;
//  2. open strokes: straight line, circular arc, or a polyline with clear corners;
//  3. closed strokes: the simplest polygon that fits is compared with the best ellipse and the
//     better fit wins (a sloppy circle is never turned into a hexagon, a box never into an oval);
//  4. tidy: rectangles get true right angles, near-level shapes are levelled, near-round ones
//     become circles.
// Anything that is none of these (S-curves, spirals, scribbles) is left exactly as drawn.
export function detectShape(pts, zoom = 1) {
  if (pts.length < 4) return (detectShape.why = 1, null);
  // 1a. drop the resting cluster at the end
  let raw = pts.map((p) => ({ x: p.x, y: p.y }));
  const rest = 5 / zoom, endP = raw[raw.length - 1];
  let cut = raw.length - 1; while (cut > 2 && Math.hypot(raw[cut - 1].x - endP.x, raw[cut - 1].y - endP.y) < rest) cut--;
  raw = raw.slice(0, cut + 1);
  if (raw.length < 4) return (detectShape.why = 2, null);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of raw) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  const diag = Math.hypot(x1 - x0, y1 - y0);
  if (diag * zoom < 18) return (detectShape.why = 3, null); // too small to mean a shape
  let { q, len } = resample(raw, 120);
  // 1b. a short hook at either end (the pen sliding as it stops / lands): cut it off
  const unhook = (arr) => {
    const n = arr.length, k = Math.max(3, Math.round(n * 0.07));
    const a = arr[n - 1], m = arr[n - 1 - k], b0 = arr[Math.max(0, n - 1 - 2 * k)];
    const turn = 180 - angleAt(b0, m, a);
    return turn > 50 ? arr.slice(0, n - k) : arr;
  };
  q = unhook(q); q = unhook(q.slice().reverse()).reverse();
  if (q.length < 100) ({ q, len } = resample(q, 120));
  const N = q.length;
  // length without the hand tremor (tremor adds a lot of path to a short stroke)
  { let l = 0; const st = 6; for (let i = st; i < N; i += st) l += Math.hypot(q[i].x - q[i - st].x, q[i].y - q[i - st].y); l += Math.hypot(q[N - 1].x - q[N - 1 - ((N - 1) % st)].x, q[N - 1].y - q[N - 1 - ((N - 1) % st)].y); len = l; }
  let a = q[0], b = q[N - 1];
  // closed? the ends meet (or cross: overshoot) after going round
  let gap = Math.hypot(b.x - a.x, b.y - a.y), closed = false, loop = null;
  if (len > diag * 1.6 && gap < len * 0.14) {
    // closest approach between the first and the last fifth of the stroke
    let best = Infinity, bi = 0, bj = N - 1; const k = Math.round(N * 0.2);
    for (let i = 0; i < k; i++) for (let j = N - k; j < N; j++) { const d = Math.hypot(q[i].x - q[j].x, q[i].y - q[j].y); if (d < best) { best = d; bi = i; bj = j; } }
    if (best < diag * 0.16 || gap < diag * 0.24) {
      closed = true;
      if (best < diag * 0.1 && (bi > 0 || bj < N - 1)) loop = q.slice(bi, bj); // overshoot trimmed
      else loop = q.slice(0, -1);
    }
  }
  const tolPx = 4 / zoom;
  if (!closed) {
    // ── straight line vs arc: both are fitted, the simpler one wins unless the arc is clearly better
    let dev = 0, sum = 0, side = 0;
    const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
    for (const p of q) { const d = ((p.x - a.x) * dy - (p.y - a.y) * dx) / L; dev = Math.max(dev, Math.abs(d)); sum += d * d; side += d; }
    const rmsLine = Math.sqrt(sum / N), bow = Math.abs(side / N); // bow: how far it leans to one side on average
    const straightish = len < gap * 1.12;
    if (straightish && dev < Math.max(gap * 0.04, tolPx)) return { type: 'line', x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    // arc: least-squares circle, one bend direction, less than a full turn
    const c = fitCircle(q);
    let arcOk = false, rmsArc = Infinity, mid = null;
    if (c && isFinite(c.r) && c.r < diag * 12) {
      let e = 0; for (const p of q) e += (Math.hypot(p.x - c.cx, p.y - c.cy) - c.r) ** 2;
      rmsArc = Math.sqrt(e / N);
      // it must travel round the centre in one direction (hand tremor barely moves the angle)
      const st = Math.max(3, Math.round(N / 20)); let pos = 0, neg = 0, prevA = Math.atan2(q[0].y - c.cy, q[0].x - c.cx);
      for (let i = st; i < N; i += st) { const an = Math.atan2(q[i].y - c.cy, q[i].x - c.cx); let d = an - prevA; while (d > Math.PI) d -= TAU; while (d < -Math.PI) d += TAU; if (d > 0) pos += d; else neg -= d; prevA = an; }
      const oneWay = Math.max(pos, neg) / ((pos + neg) || 1);
      const sweep = Math.max(pos, neg); // radians
      arcOk = oneWay > 0.9 && sweep < 5.9 && rmsArc < Math.max(len * 0.022, tolPx * 0.8);
      if (arcOk) { const m0 = q[N >> 1], ang = Math.atan2(m0.y - c.cy, m0.x - c.cx); mid = { x: c.cx + Math.cos(ang) * c.r, y: c.cy + Math.sin(ang) * c.r }; }
    }
    // a nearly straight stroke stays a line unless it clearly bows to one side
    if (straightish && dev < Math.max(gap * 0.085, tolPx * 1.6) && !(arcOk && bow > gap * 0.02 && rmsArc < rmsLine * 0.5)) return { type: 'line', x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    // ── polyline with clear corners (checked before the arc: an L is not a curve)
    let pl = null;
    for (const f of [0.07, 0.05, 0.035]) {
      const idx = [0]; rdp(q, 0, N - 1, Math.max(diag * f, tolPx), idx); idx.push(N - 1);
      if (idx.length < 3 || idx.length > 6) continue;
      const v = idx.map((i) => q[i]);
      const sharp = v.slice(1, -1).every((pt, i) => angleAt(v[i], pt, v[i + 2]) < 140);
      // every piece must be straight on its own (a curve cut into chords is not)
      let straight = true;
      for (let k = 0; k + 1 < idx.length && straight; k++) { const A = q[idx[k]], B = q[idx[k + 1]], sl = Math.hypot(B.x - A.x, B.y - A.y); let d = 0; for (let i = idx[k]; i <= idx[k + 1]; i++) d = Math.max(d, segDist(q[i], A, B)); if (d > Math.max(sl * 0.09, tolPx * 1.4)) straight = false; }
      if (sharp && straight && polyErr(q, v, false) < Math.max(diag * 0.02, tolPx * 0.7)) { pl = v; break; }
    }
    if (pl && !(arcOk && rmsArc < polyErr(q, pl, false) * 0.8)) return { type: 'poly', pts: pl, closed: false };
    if (arcOk) return { type: 'arc', x1: a.x, y1: a.y, x2: b.x, y2: b.y, mx: mid.x, my: mid.y };
    return (detectShape.why = 4, null); // a free curve: keep the stroke as drawn
  }
  // ── closed ──
  const M = loop.length;
  let cx = 0, cy = 0; for (const p of loop) { cx += p.x; cy += p.y; } cx /= M; cy /= M;
  let meanR = 0; for (const p of loop) meanR += Math.hypot(p.x - cx, p.y - cy); meanR /= M;
  // it has to go round its centre once (a figure-eight or a scribble does not)
  { let wind = 0, prevA = Math.atan2(loop[0].y - cy, loop[0].x - cx);
    for (let i = 1; i <= M; i++) { const p1 = loop[i % M], an = Math.atan2(p1.y - cy, p1.x - cx); let d = an - prevA; while (d > Math.PI) d -= TAU; while (d < -Math.PI) d += TAU; wind += d; prevA = an; }
    if (Math.abs(Math.abs(wind) - TAU) > 0.6) return (detectShape.why = 5, null); }
  // ellipse from the second moments of the outline
  let sxx = 0, syy = 0, sxy = 0; for (const p of loop) { const dx = p.x - cx, dy = p.y - cy; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  sxx /= M; syy /= M; sxy /= M;
  const tr = sxx + syy, det = sxx * syy - sxy * sxy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
  const l1 = tr / 2 + disc, l2 = Math.max(1e-9, tr / 2 - disc), rot = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let rx = Math.sqrt(2 * l1), ry = Math.sqrt(2 * l2);
  let errE = 0; const c0 = Math.cos(-rot), s0 = Math.sin(-rot);
  for (const p of loop) { const dx = p.x - cx, dy = p.y - cy, u = dx * c0 - dy * s0, v = dx * s0 + dy * c0; errE += Math.abs(Math.hypot(u / rx, v / ry) - 1) * Math.hypot(dx, dy); }
  errE /= M * meanR; // ≈ mean distance from the ellipse ÷ mean radius
  // simplest polygon that fits: corners from coarse to fine
  const ring = loop.concat([loop[0]]);
  let far = 0; for (let i = 1; i < M; i++) if (Math.hypot(loop[i].x - loop[0].x, loop[i].y - loop[0].y) > Math.hypot(loop[far].x - loop[0].x, loop[far].y - loop[0].y)) far = i;
  let poly = null, errP = Infinity;
  for (const f of [0.1, 0.075, 0.055, 0.04]) {
    const idx = [0]; rdp(ring, 0, far, diag * f, idx); idx.push(far); rdp(ring, far, M, diag * f, idx);
    let v = [...new Set(idx.filter((i) => i < M))].sort((m, n) => m - n).map((i) => loop[i]);
    // the stroke usually starts mid-edge: drop "corners" that are really straight
    for (let ch = true; ch && v.length > 3;) { ch = false; for (let i = 0; i < v.length; i++) { const n = v.length; if (angleAt(v[(i + n - 1) % n], v[i], v[(i + 1) % n]) > 152) { v.splice(i, 1); ch = true; break; } } }
    if (v.length < 3 || v.length > 6) continue;
    const e = polyErr(loop, v, true) / meanR;
    if (e < 0.05) { poly = v; errP = e; break; }
    if (e < errP) { poly = v; errP = e; }
  }
  // corners must be corners: the outline is straight between them (a circle cut into 6 chords bulges)
  const usePoly = poly && errP < 0.06 && (errP < errE * 0.75 || errE > 0.09);
  if (!usePoly) {
    if (errE > 0.12) return poly && errP < 0.075 ? { type: 'poly', pts: poly, closed: true } : null;
    if (Math.abs(rx - ry) < Math.max(rx, ry) * 0.1) rx = ry = (rx + ry) / 2; // nearly round → a circle
    const deg = ((rot * 180 / Math.PI) % 180 + 180) % 180;
    const r2 = Math.min(deg, 180 - deg) < 7 || Math.abs(deg - 90) < 7 ? (Math.abs(deg - 90) < 7 ? Math.PI / 2 : 0) : rot;
    return { type: 'ellipse', cx, cy, rx, ry, rot: r2 };
  }
  // refine the corners: least-squares line through each side's points, corners where they cross
  {
    const n = poly.length, lines = [];
    const at = poly.map((v) => loop.indexOf(v));
    for (let i = 0; i < n; i++) {
      let i0 = at[i], i1 = at[(i + 1) % n]; if (i1 <= i0) i1 += M;
      const span = i1 - i0, trim = Math.max(1, Math.round(span * 0.15)); // keep clear of the rounded corners
      let mx = 0, my = 0, cnt = 0; const ptsS = [];
      for (let k = i0 + trim; k <= i1 - trim; k++) { const p = loop[k % M]; ptsS.push(p); mx += p.x; my += p.y; cnt++; }
      if (cnt < 2) { lines.push(null); continue; }
      mx /= cnt; my /= cnt; let uu = 0, vv = 0, uv = 0; for (const p of ptsS) { uu += (p.x - mx) ** 2; vv += (p.y - my) ** 2; uv += (p.x - mx) * (p.y - my); }
      const th = 0.5 * Math.atan2(2 * uv, uu - vv); lines.push({ x: mx, y: my, dx: Math.cos(th), dy: Math.sin(th) });
    }
    if (lines.every(Boolean)) {
      const out = [];
      for (let i = 0; i < n; i++) {
        const A = lines[(i + n - 1) % n], B = lines[i], den = A.dx * B.dy - A.dy * B.dx;
        if (Math.abs(den) < 1e-6) { out.push(poly[i]); continue; }
        const t = ((B.x - A.x) * B.dy - (B.y - A.y) * B.dx) / den, X = { x: A.x + A.dx * t, y: A.y + A.dy * t };
        out.push(Math.hypot(X.x - poly[i].x, X.y - poly[i].y) < diag * 0.12 ? X : poly[i]);
      }
      poly = out;
    }
  }
  const n = poly.length, ang = poly.map((pt, i) => angleAt(poly[(i + n - 1) % n], pt, poly[(i + 1) % n]));
  if (n === 4 && ang.every((x) => Math.abs(x - 90) < 20)) {
    // a true rectangle: the sides' common direction, then the extents along it
    let sx2 = 0, sy2 = 0;
    for (let i = 0; i < 4; i++) { const e = { x: poly[(i + 1) % 4].x - poly[i].x, y: poly[(i + 1) % 4].y - poly[i].y }, L = Math.hypot(e.x, e.y), t4 = Math.atan2(e.y, e.x) * 4; sx2 += Math.cos(t4) * L; sy2 += Math.sin(t4) * L; }
    let th = Math.atan2(sy2, sx2) / 4;
    const dg = th * 180 / Math.PI, near = Math.round(dg / 90) * 90; if (Math.abs(dg - near) < 6) th = near * Math.PI / 180; // level it
    const ux = Math.cos(th), uy = Math.sin(th), pc = poly.reduce((s2, q2) => ({ x: s2.x + q2.x / 4, y: s2.y + q2.y / 4 }), { x: 0, y: 0 });
    let hw = 0, hh = 0; for (const q2 of poly) { hw += Math.abs((q2.x - pc.x) * ux + (q2.y - pc.y) * uy) / 4; hh += Math.abs(-(q2.x - pc.x) * uy + (q2.y - pc.y) * ux) / 4; }
    if (Math.abs(hw - hh) < Math.max(hw, hh) * 0.07) hw = hh = (hw + hh) / 2; // nearly square → square
    const R = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => ({ x: pc.x + ux * hw * i - uy * hh * j, y: pc.y + uy * hw * i + ux * hh * j }));
    return { type: 'poly', pts: R, closed: true, rect: true };
  }
  return { type: 'poly', pts: poly, closed: true };
}

export function shapePoints(sh, p = 1) {
  const out = [];
  if (sh.type === 'line') {
    out.push({ x: sh.x1, y: sh.y1, p, t: 0 }, { x: sh.x2, y: sh.y2, p, t: 0 });
  } else if (sh.type === 'ellipse') {
    const n = Math.max(48, Math.ceil((sh.rx + sh.ry) / 3));
    for (let i = 0; i <= n; i++) {
      const t = (i / n) * TAU, cr = Math.cos(sh.rot || 0), sr = Math.sin(sh.rot || 0), ex = Math.cos(t) * sh.rx, ey = Math.sin(t) * sh.ry;
      out.push({ x: sh.cx + ex * cr - ey * sr, y: sh.cy + ex * sr + ey * cr, p, t: 0 });
    }
  } else if (sh.type === 'arc') {
    // a true circular arc through start, middle and end
    const A = { x: sh.x1, y: sh.y1 }, M = { x: sh.mx, y: sh.my }, Bp = { x: sh.x2, y: sh.y2 }, c = circle3(A, M, Bp);
    if (!c) { out.push({ x: sh.x1, y: sh.y1, p, t: 0 }, { x: sh.x2, y: sh.y2, p, t: 0 }); return out; }
    const a0 = Math.atan2(A.y - c.cy, A.x - c.cx), am = Math.atan2(M.y - c.cy, M.x - c.cx), a1 = Math.atan2(Bp.y - c.cy, Bp.x - c.cx);
    const norm = (x) => ((x % TAU) + TAU) % TAU;
    let sweep = norm(a1 - a0);
    if (norm(am - a0) > sweep) sweep -= TAU; // go the way that passes through the middle point
    const n = Math.max(24, Math.ceil(Math.abs(sweep) * c.r / 3));
    for (let i = 0; i <= n; i++) { const t = a0 + sweep * i / n; out.push({ x: c.cx + Math.cos(t) * c.r, y: c.cy + Math.sin(t) * c.r, p, t: 0 }); }
  } else if (sh.type === 'poly') {
    const v = sh.closed ? sh.pts.concat([sh.pts[0]]) : sh.pts;
    for (let i = 0; i + 1 < v.length; i++) {
      const n = Math.max(2, Math.ceil(Math.hypot(v[i + 1].x - v[i].x, v[i + 1].y - v[i].y) / 4));
      for (let k = i ? 1 : 0; k <= n; k++) out.push({ x: v[i].x + (v[i + 1].x - v[i].x) * k / n, y: v[i].y + (v[i + 1].y - v[i].y) * k / n, p, t: 0 });
    }
  }
  return out;
}
