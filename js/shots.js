// Camera shots for the 3D layers of an animation: a list of cuts, each with its own angle, lens and
// movement. The movements are camera paths taken from film scenes (vendor/mocap/moves.json, see
// Credits), kept as angles and distances around the performer, so they frame any motion.
// A shot: { f: first timeline frame, mv: movement id, from: degrees round the performer (0 = their
// front), el: height angle, fit: closeness (1 = the whole body), fov, roll, fish, shake, side } or, turned by
// hand, { f, cam: { pos, target (from the performer), fov, roll, … } }.
const D = Math.PI / 180, clamp = (v, a, b) => Math.max(a, Math.min(b, v)), mix = (a, b, w) => a + (b - a) * w;
export const HEIGHTS = [['Eye level', 4], ['Low', -22], ['Worm’s eye', -55], ['High', 32], ['Bird’s eye', 62]];
export const SIDES = [['Front', 0], ['Three-quarter', 38], ['Side', 88], ['Behind', 148]];
export const CLOSE = [['Close', 0.55], ['Medium', 0.76], ['Whole body', 1], ['Wide', 1.5]];
export const LENSES = [['Long', 18], ['Normal', 35], ['Wide', 62], ['Very wide', 88]];
export const TILTS = [['Level', 0], ['Tilted left', -14], ['Tilted right', 14]];

let _moves = null;
export async function loadMoves() { if (!_moves) _moves = fetch('vendor/mocap/moves.json').then((r) => { if (!r.ok) throw new Error('camera moves not found'); return r.json(); }).then((l) => { moves.clear(); for (const m of l) moves.set(m.id, m); return moves; }).catch((e) => { _moves = null; throw e; }); return _moves; }
export const moves = new Map();
export const moveGroups = () => [...new Set([...moves.values()].map((m) => m.g))];

// ── the performer over time ──
const gauss = (v, s) => { if (s < 0.3) return v.slice(); const W = Math.ceil(s * 2.5), n = v.length, g = []; for (let i = -W; i <= W; i++) g.push(Math.exp(-0.5 * (i / s) ** 2)); return v.map((_, k) => { let a = 0, b = 0; for (let i = -W; i <= W; i++) { const w = g[i + W]; a += w * v[clamp(k + i, 0, n - 1)]; b += w; } return a / b; }); };
// boxes[k] = { lo:[x,y,z], hi:[…], yaw|null } on every `step`-th frame
export function subject(boxes, { fps, step = 1, floor = 0, H = 1.7, hits = [], n }) {
  let last = (boxes.find((b) => b.yaw != null) || { yaw: 0 }).yaw; const yaw = boxes.map((b) => { if (b.yaw != null) last += Math.atan2(Math.sin(b.yaw - last), Math.cos(b.yaw - last)); return last; });
  const c = [0, 1, 2].map((i) => boxes.map((b) => (b.lo[i] + b.hi[i]) / 2)), s = (0.28 * fps) / step;
  return { n, fps, step, floor, H, hits, c, a: [gauss(c[0], s), gauss(c[1], s * 1.3), gauss(c[2], s)], top: gauss(boxes.map((b) => b.hi[1]), s * 1.3), hh: boxes.map((b) => (b.hi[1] - b.lo[1]) / 2), hw: boxes.map((b) => Math.hypot(b.hi[0] - b.lo[0], b.hi[2] - b.lo[2]) / 2), yaw: gauss(yaw, s), fits: new Map() };
}
const at = (S, v, f) => { const x = clamp(f / S.step, 0, v.length - 1), i = Math.floor(x); return mix(v[i], v[Math.min(v.length - 1, i + 1)], x - i); };
export const anchorAt = (S, f) => S.a.map((v) => at(S, v, f));
export function shotIndex(shots, f) { let i = 0; for (let k = 1; k < shots.length; k++) if (shots[k].f <= f + 1e-6) i = k; return i; }

// how far away, and what the camera follows: the smoothed performer, or (standing still) the
// middle of the ground they cover, so they run through the picture
function fitOf(S, q, f0, f1, A) {
  const key = [f0, f1, A.toFixed(3), q.mv || '', q.el, q.fov, q.stay ? 1 : 0].join('|'); if (S.fits.has(key)) return S.fits.get(key);
  const tv = Math.tan((q.fov * D) / 2), k = Math.max(1, (f1 - f0) / 30), fs = []; for (let f = f0; f < f1; f += k) fs.push(f); if (!fs.length) fs.push(f0);
  const range = (v) => { const x = fs.map((f) => at(S, v, f)); return [Math.min(...x), Math.max(...x)]; }, box = S.a.map(range), far = Math.hypot(box[0][1] - box[0][0], box[2][1] - box[2][0]);
  const still = !!q.stay && far < S.H * 2.2 ? box.map((b) => (b[0] + b[1]) / 2) : null; let d = S.H * 0.6;
  const cE = Math.cos((q.el || 0) * D), sE = Math.abs(Math.sin((q.el || 0) * D));
  for (const f of fs) {
    const c = S.c.map((v) => at(S, v, f)), a = still || anchorAt(S, f), hh = at(S, S.hh, f), hw = at(S, S.hw, f), off = Math.hypot(c[0] - a[0], c[2] - a[2]);
    d = Math.max(d, (Math.abs(c[1] - a[1]) * cE + hh * cE + hw * sE * 0.75 + off * sE) / tv + hw * 0.4, (off + hw) / (tv * A) + hw * 0.4);
  }
  const r = { d: d * (1.06 - 0.12 * sE), still }; S.fits.set(key, r); return r;
}
const keyAt = (m, u) => { const x = clamp(u, 0, 1) * (m.k.length - 1), i = Math.min(m.k.length - 2, Math.floor(x)), w = x - i, P = (j) => m.k[clamp(j, 0, m.k.length - 1)], w2 = w * w, w3 = w2 * w; return P(i).map((v, q) => ((2 * v) + (P(i + 1)[q] - P(i - 1)[q]) * w + (2 * P(i - 1)[q] - 5 * v + 4 * P(i + 1)[q] - P(i + 2)[q]) * w2 + (3 * v - P(i - 1)[q] - 3 * P(i + 1)[q] + P(i + 2)[q]) * w3) / 2); };

// the height angle a movement starts from, so it doesn't end below the floor
export const startAt = (m) => Math.round(Math.max(4, 3 - (Math.min(...m.k.map((x) => x[1])) / D) * 0.85));

// the camera on timeline frame f (with a fraction while it plays); A = width / height
export function shotCamera(S, shots, f, A) {
  const i = shotIndex(shots, Math.floor(f + 1e-6)), q0 = shots[i], f0 = q0.f, f1 = Math.max(f0 + 1, i + 1 < shots.length ? shots[i + 1].f : S.n);
  if (q0.cam) { const a = anchorAt(S, f), c = q0.cam; return { fish: 0, roll: 0, shift: 0, ortho: false, lensSet: true, ...c, pos: c.pos.map((v, k) => v + a[k]), target: c.target.map((v, k) => v + a[k]) }; }
  const q = { from: 38, el: 4, fit: 1, fov: 35, roll: 0, ...q0 }, m = q.mv && moves.get(q.mv), fit = fitOf(S, q, f0, f1, A), a = fit.still || anchorAt(S, f), tv = Math.tan((q.fov * D) / 2);
  let k = [0, 0, 1, 0, 0, 0];
  if (m) { // at the film's own pace, a little quicker or slower to suit the length of the shot
    const len = (f1 - f0) / S.fps, dur = m.sec / clamp(m.sec / Math.max(0.2, len), 0.6, 1.7), u = (f - f0) / S.fps / dur; k = keyAt(m, u);
    const most = Math.max(...m.k.map((x, j) => (j / (m.k.length - 1) <= Math.max(0.3, len / dur) ? x[2] : 0))); k[2] = Math.max(at(S, S.hw, f) > S.H * 0.55 ? 0.6 : 0.42, k[2] / most);
  }
  const az = at(S, S.yaw, f0 + Math.min(4, (f1 - f0) / 3)) + (q.from * (q.side || 1)) * D + k[0] * (q.flip ? -1 : 1), el = clamp(q.el * D + k[1] * 0.85, -65 * D, 82 * D);
  let d = Math.max(S.H * 0.35, fit.d * q.fit * k[2]), y = a[1] + Math.sin(el) * d; const lo = S.floor + S.H * 0.05; if (y < lo) y = lo;
  const h = Math.sqrt(Math.max(d * d * 0.04, d * d - (y - a[1]) ** 2)), pos = [a[0] + Math.sin(az) * h, y, a[2] + Math.cos(az) * h];
  const su = clamp(k[3], -0.3, 0.3) * 0.6 * tv * A * d, sv = clamp(k[4], -0.35, 0.35) * 0.6 * tv * d, right = [Math.cos(az), 0, -Math.sin(az)];
  const tgt = [a[0] - right[0] * su, a[1] + sv, a[2] - right[2] * su]; let fov = q.fov;
  if (q.fit < 0.9) tgt[1] += (1 - q.fit) * at(S, S.hh, f) * 0.75; // closer in: the upper body
  tgt[1] = Math.max(tgt[1], Math.min(at(S, S.top, f) - (0.74 * tv * d) / Math.cos(el), a[1] + at(S, S.hh, f))); // and never cut off at the head
  if (q.shake) for (const hit of S.hits) { const t = (f - hit) / S.fps; if (t < 0 || t > 0.4) continue; const w = Math.exp(-t * 10) * d * tv * 0.05, dx = Math.sin(t * 62 + 1) * w, dy = Math.cos(t * 75) * w; for (const p of [pos, tgt]) { p[0] += right[0] * dx; p[1] += dy; p[2] += right[2] * dx; } fov *= 1 - 0.07 * Math.exp(-t * 8); }
  return { pos, target: tgt, fov, roll: q.roll + (k[5] / D) * 0.8, fish: q.fish || 0, shift: 0, ortho: false, lensSet: true };
}

// ── a cut sequence made for a motion: it cuts just before each hit and shows it from a strong angle ──
export const rng = (s) => () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
export function actionShots(S, from, len, seed = 1, two = false) {
  const R = rng(seed * 7919), fps = S.fps, side = R() < 0.5 ? -1 : 1, end = from + len, one = (g) => { const l = [...moves.values()].filter((m) => m.g === g); return l.length ? l[Math.floor(R() * l.length)].id : undefined; };
  const cuts = [from], least = 0.75 * fps, hits = S.hits.filter((h) => h > from + 2 && h < end - 2);
  for (const h of hits) { const c = Math.round(h - 0.3 * fps); if (c - cuts[cuts.length - 1] >= least && end - c >= 0.6 * fps) cuts.push(c); }
  for (let i = 0; i < cuts.length; i++) { const a = cuts[i], b = cuts[i + 1] ?? end, n = Math.floor((b - a) / (2.4 * fps)); if (n > 0) { cuts.splice(i + 1, 0, ...Array.from({ length: n }, (_, j) => Math.round(a + ((b - a) * (j + 1)) / (n + 1)))); i += n; } }
  // a strong angle for a hit; and for what leads up to it
  const HIT = [{ from: 28, el: -26, fov: 62, fit: 0.95, roll: -5 }, { from: 88, el: -4, fov: 30, fit: 0.98 }, { from: 14, el: -10, fov: 74, fit: 0.98, roll: 7 }, { from: 52, el: 38, fov: 46, fit: 0.95, roll: -6 }, { from: 128, el: -14, fov: 55, fit: 0.95 }, { from: 40, el: -45, fov: 72, fit: 0.95, roll: 11 }];
  const LINK = [() => ({ from: 40, el: 6, fov: 35, fit: 1.12, mv: one('Crane down') }), () => ({ from: 70, el: 2, fov: 32, fit: 1, mv: one('Follow along') }), () => ({ from: 24, el: -6, fov: 40, fit: 1, mv: one('Push in') }), () => ({ from: 150, el: 12, fov: 45, fit: 1.05, mv: one('Arc right') }), () => ({ from: 55, el: 26, fov: 42, fit: 1.05, mv: one('Crane and round') }), () => ({ from: 30, el: 0, fov: 34, fit: 0.9, mv: one('Handheld') })];
  const order = (n) => { const a = Array.from({ length: n }, (_, i) => i); for (let i = n - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const oh = order(HIT.length), ol = order(LINK.length); let ih = 0, il = 0;
  return cuts.map((f, i) => {
    const b = cuts[i + 1] ?? end, hit = hits.some((h) => h >= f && h < b), q = hit ? { ...HIT[oh[ih++ % oh.length]], shake: 1, mv: R() < 0.5 ? one('Handheld') : undefined } : LINK[ol[il++ % ol.length]]();
    if (two) q.from = Math.min(62, q.from * 0.45); if (!q.mv) delete q.mv; else q.el = Math.max(q.el, hit ? q.el : startAt(moves.get(q.mv))); if (q.roll) q.roll *= side;
    return { f, ...q, side };
  });
}
export const shotName = (q) => { if (q.cam) return 'Your own view'; const near = (l, v) => l.reduce((a, b) => (Math.abs(b[1] - v) < Math.abs(a[1] - v) ? b : a))[0]; const m = q.mv && moves.get(q.mv); return [m ? m.g : 'Still', near(HEIGHTS, q.el ?? 4).toLowerCase(), near(SIDES, q.from ?? 38).toLowerCase()].join(', '); };
