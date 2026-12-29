// Two people recorded together, played by two other figures: a hand that lay on a shoulder, a fist
// that met a chin or a kick that landed does so again, whatever size the figures are. The contacts
// are read from the recording; the arms (and a kicking leg) are bent to reach the same spot.
let T;
export function setThree(t) { T = t; }
const V = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
const step = (x, a, b) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// what can be touched: [name, from, to, thickness of a usual body (in heights), how much it gives way itself]
const PARTS = [
  ['belly', 'pelvis', 'chest', 0.075, 0], ['chest', 'chest', 'neck', 0.075, 0], ['head', 'head', '$top', 0.055, 0],
  ...['L', 'R'].flatMap((S) => [['collar' + S, 'neck', 'shoulder' + S, 0.035, 0], ['up' + S, 'shoulder' + S, 'elbow' + S, 0.028, 0.2], ['fore' + S, 'elbow' + S, 'hand' + S, 0.02, 0.4], ['palm' + S, 'hand' + S, '$palm' + S, 0.014, 0.5], ['thigh' + S, 'hip' + S, 'knee' + S, 0.048, 0], ['shin' + S, 'knee' + S, 'foot' + S, 0.03, 0]]),
];
const SOFT = /^(belly|chest|head|collar|thigh)/;
const HAND = 0.014;

// joints by name → the same with the middle of each palm, the ball of each foot and the top of the head
function points(at, H, top) {
  const o = { ...at };
  for (const S of ['L', 'R']) {
    const h = at['hand' + S], e = at['elbow' + S], m = at['middle' + S + '1'], f = at['foot' + S], t = at['toe' + S];
    if (h && e) o['$palm' + S] = m ? h.clone().lerp(m, 0.75) : h.clone().addScaledVector(h.clone().sub(e).normalize(), 0.05 * H);
    if (f) o['$ball' + S] = t ? f.clone().lerp(t, 0.5) : f.clone();
  }
  if (at.head && at.neck) o.$top = top || at.head.clone().addScaledVector(at.head.clone().sub(at.neck).normalize(), 0.09 * H);
  return o;
}
const near = (p, a, b) => { const d = b.clone().sub(a), t = Math.max(0, Math.min(1, p.clone().sub(a).dot(d) / (d.lengthSq() || 1))); return { t, q: d.multiplyScalar(t).add(a) }; };

// The contacts of a recording: for each frame and each of the four hands (and lifted feet), the parts
// of the other person it is on: where along the part, to which side, how far off, how surely.
// read(k) → [a, b]: the joints of both in one space; H: their heights there
export function contacts(n, read, H) {
  const out = []; let floor = Infinity; const all = [];
  for (let k = 0; k < n; k++) { const f = read(k).map((x, i) => points(x, H[i])); all.push(f); for (const x of f) for (const j of ['footL', 'footR']) if (x[j]) floor = Math.min(floor, x[j].y); }
  for (let k = 0; k < n; k++) {
    const c = [];
    for (const i of [0, 1]) {
      const me = all[k][i], you = all[k][1 - i], hm = H[i], hy = H[1 - i];
      for (const E of ['handL', 'handR', 'footL', 'footR']) {
        const foot = E[0] === 'f', p = me[(foot ? '$ball' : '$palm') + E.slice(4)]; if (!p) continue;
        const lift = foot ? step(me[E].y - floor, 0.14 * hm, 0.24 * hm) : 1; if (!lift) continue;
        const on = [];
        for (const [name, a, b, r] of PARTS) {
          if (!you[a] || !you[b] || (foot && /^(palm|shin)/.test(name))) continue;
          const { t, q } = near(p, you[a], you[b]), v = p.clone().sub(q), l = v.length(), gap = Math.max(0, l - r * hy - (foot ? 0.025 : HAND) * hm), w = 1 - step(gap, 0.018 * hy, 0.075 * hy);
          if (w > 0.01) on.push({ name, t, dir: l > 1e-6 ? v.divideScalar(l) : V(0, 0, 1), gap: gap / hy, w: w * lift, ax: you[b].clone().sub(you[a]).normalize() });
        }
        if (on.length) c.push({ i, E, on });
      }
    }
    out.push(c);
  }
  // the two heads: from the first one's to the second one's, in heights
  out.heads = all.map(([a, b]) => (a.head && b.head ? b.head.clone().sub(a.head).multiplyScalar(2 / (H[0] + H[1])) : null));
  return out;
}

// how far a figure's skin is from a point inside it, along a direction (figure units)
function skin(shape, at, q, p, dir, H, least) {
  const M = shape && Object.entries(shape.stacks).map(([n, s]) => ({ s, p: p.clone().sub(at[n]).applyQuaternion(q[n].clone().invert()), d: dir.clone().applyQuaternion(q[n].clone().invert()) })); let far = least;
  if (M) for (let r = 0.012 * H; r < 0.2 * H; r += 0.008 * H) for (const { s, p: a, d } of M) {
    const y = a.y + d.y * r, k = Math.floor((y - s.lo) / s.bh), e = s.sl[k]; if (!e) continue;
    if (Math.hypot((a.x + d.x * r - e[0]) / (e[2] || 1), (a.z + d.z * r - e[1]) / (e[3] || 1)) < 1) far = Math.max(far, r);
  }
  return far;
}

// One figure at one frame: joints and turns in the common space (its own units times z)
function stand(f, k, fk) {
  const p = f.track[k], g = fk(f.fig, p), w = p.$path || [0, 0], H = f.fig.H, o = V((w[0] - f.place[0]) * H, 0, (w[1] - f.place[1]) * H);
  const at = {}; for (const j in g.at) at[j] = g.at[j].clone().add(o);
  return { at, q: g.q };
}
function bodyPoints(f, s) {
  const st = f.shape && f.shape.stacks.head, H = f.fig.H, top = st && s.at.head ? V(0, Math.max(0.05 * H, (st.lo + st.bh * st.sl.length) * 0.8), 0).applyQuaternion(s.q.head).add(s.at.head) : null;
  return points(s.at, H, top);
}
// where the hand (or foot) should be, from where the parts of the other figure are now, minus where it is
function wish(c, me, you) {
  const A = me.now, B = you.now, S = c.E.slice(4), foot = c.E[0] === 'f', p = A.p[(foot ? '$ball' : '$palm') + S], sum = V(); let W = 0, sure = 0, give = 0;
  for (const o of c.on) {
    const [, a, b, r, g] = PARTS.find((x) => x[0] === o.name), P = B.p[a], Q = B.p[b]; if (!P || !Q || !p) continue;
    const H = you.fig.H, ax = Q.clone().sub(P).normalize(), dir = o.dir.clone().applyQuaternion(new T.Quaternion().setFromUnitVectors(o.ax, ax)), base = P.clone().lerp(Q, o.t);
    const L = o.name.slice(-1), thick = SOFT.test(o.name) ? skin(you.shape, B.at, B.q, base, dir, H, 0.03 * H) : /^up/.test(o.name) && you.shape ? you.shape.up[L] : /^fore/.test(o.name) && you.shape ? you.shape.fore[L] : r * H;
    // one common space: the other figure's units into metres, back into mine
    const goal = base.addScaledVector(dir, thick + o.gap * H).multiplyScalar(you.z).addScaledVector(dir, (foot ? 0.022 : HAND) * me.fig.H * me.z).multiplyScalar(1 / me.z);
    const w = o.w * Math.exp(-o.gap / 0.015); sum.addScaledVector(goal.sub(p), w); W += w; sure = Math.max(sure, o.w); give += g * w;
  }
  return W ? { d: sum.divideScalar(W), w: sure, give: give / W } : null;
}

// Bends one limb so its end moves by d; the hand keeps facing the way it did (giving a little).
const CHAIN = { hand: ['shoulder', 'elbow', 'hand'], foot: ['hip', 'knee', 'foot'] };
function bend(f, s, k, E, d, limitWrist) {
  const S = E.slice(4), [u, l, e] = CHAIN[E.slice(0, 4)].map((n) => n + S), pose = f.track[k], par = f.fig.joints[u].parent.name;
  if (!s.at[u] || !s.at[l] || !s.at[e] || !s.q[par]) return;
  const P0 = s.at[u], P1 = s.at[l], P2 = s.at[e], a = P0.distanceTo(P1), b = P1.distanceTo(P2), now = P2.distanceTo(P0), full = a + b;
  const from = P2.clone().sub(P0).normalize(), to = P2.clone().add(d).sub(P0), least = Math.min(Math.abs(a - b) * 1.02 + 0.12 * full, Math.max(now, 1e-4 * full)), gone = to.length(), D = Math.max(least, Math.min(Math.max(0.975 * full, now), gone));
  // (a limb folded up tight has no clear direction: it keeps the one it had)
  if (gone < 0.3 * full) to.addScaledVector(from, 0.3 * full - gone); const dir = to.normalize();
  // the elbow stays on the side it is on
  let pole = P1.clone().sub(P0); pole.addScaledVector(from, -pole.dot(from)).applyQuaternion(new T.Quaternion().setFromUnitVectors(from, dir));
  // (nearly straight: an elbow points down and back, a knee to the front; a knee never bends backwards)
  const arm = E[0] === 'h', hint = (arm ? V(0, -1, -0.4) : V(0, 0, 1)).applyQuaternion(arm && s.q.chest ? s.q.chest : s.q.pelvis); hint.addScaledVector(dir, -hint.dot(dir));
  if (hint.length() > 0.05) {
    hint.normalize(); if (!arm) { const back = pole.dot(hint); if (back < 0) pole.addScaledVector(hint, -1.02 * back); }
    const weak = (arm ? 0.02 : 0.09) * full - pole.length(); if (weak > 0) { if (!arm) pole.multiplyScalar(0.3); pole.addScaledVector(hint, weak * (arm ? 1 : 2)); }
  } else if (pole.length() < 1e-4 * full) pole.set(dir.z, 0, -dir.x);
  pole.normalize(); const c = Math.max(-1, Math.min(1, (a * a + D * D - b * b) / (2 * a * D)));
  const N1 = P0.clone().addScaledVector(dir, c * a).addScaledVector(pole, Math.sqrt(1 - c * c) * a), N2 = P0.clone().addScaledVector(dir, D);
  const r1 = new T.Quaternion().setFromUnitVectors(P1.clone().sub(P0).normalize(), N1.clone().sub(P0).normalize()), qu = r1.clone().multiply(s.q[u]);
  const f1 = P2.clone().sub(P1).normalize().applyQuaternion(r1), r2 = new T.Quaternion().setFromUnitVectors(f1, N2.clone().sub(N1).normalize()), ql = r2.clone().multiply(r1).multiply(s.q[l]);
  const carried = r2.clone().multiply(r1).multiply(s.q[e]), qe = s.q[e].clone().slerp(carried, E[0] === 'h' ? 0.35 : 0.8);
  pose[u] = s.q[par].clone().invert().multiply(qu).toArray(); pose[l] = qu.clone().invert().multiply(ql).toArray();
  let h = ql.clone().invert().multiply(qe); if (E[0] === 'h') h = limitWrist(h, S, f.fig); pose[e] = h.toArray();
}

// ── a kiss, forehead to forehead: the taller one bends down (at the hips, a little in the knees),
// the shorter one comes up on the toes, until the faces are level and touch ──
const LEAN = [['pelvis', 0.4], ['spine', 0.25], ['chest', 0.2], ['neck', 0.15]];
const middle = (f, s) => { const st = f.shape && f.shape.stacks.head; return st ? V(0, st.lo + st.bh * st.sl.length * 0.45, st.sl[Math.floor(st.sl.length * 0.45)]?.[1] || 0).applyQuaternion(s.q.head).add(s.at.head) : s.at.head.clone().add(V(0, 0.05 * f.fig.H, 0)); };
function lean(f, k, fk, axis, a, sits) { // turns the trunk forward by a, each part its share; the head looks on as it did
  const s = stand(f, k, fk), pose = f.track[k], now = {}; let sum = 0, up = null;
  for (const [j, w0] of LEAN) { if (sits && j === 'pelvis') continue; const w = sits ? w0 / 0.6 : w0; if (!s.q[j] || !pose[j]) continue; sum += w; const q = new T.Quaternion().setFromAxisAngle(axis, a * sum).multiply(s.q[j]), par = f.fig.joints[j].parent.name, pq = now[par] || up || s.q[par]; pose[j] = (pq ? pq.clone().invert().multiply(q) : q).toArray(); now[j] = q; up = q; }
  if (pose.head && up) { const carried = up.clone().multiply(new T.Quaternion(...pose.head)); pose.head = up.clone().invert().multiply(s.q.head.clone().slerp(carried, 0.35)).toArray(); }
}
function moveHead(f, k, fk, d, w, toward, limitWrist) {
  const H = f.fig.H, was = f.track[k], s0 = stand(f, k, fk), h0 = middle(f, s0), sits = s0.at.pelvis.y < 0.42 * H, goal = h0.clone().addScaledVector(d, w);
  const root = was.$root || [0, 0, 0], path = was.$path || [0, 0], axis = V(0, 1, 0).cross(toward).normalize(), drop = h0.y - goal.y;
  const knees = sits || drop <= 0 ? 0 : Math.min(0.05 * H, drop * 0.4), toes = sits || drop >= 0 ? 0 : Math.min(0.045 * H, -drop);
  const make = (a) => { f.track[k] = { ...was, $root: [root[0], root[1] + (toes - knees) / H, root[2]], $path: path.slice() }; if (a) lean(f, k, fk, axis, a, sits); return middle(f, stand(f, k, fk)); };
  let h = make(0); if (drop > knees + 0.002 * H) { let lo = 0, hi = sits ? 0.32 : 0.7; for (let i = 0; i < 7; i++) { const a = (lo + hi) / 2; h = make(a); if (h.y > goal.y) lo = a; else hi = a; } }
  // the hips go back as the head goes forward; the feet stay where they are
  const p = f.track[k], dx = goal.x - h.x, dz = goal.z - h.z, l = Math.hypot(dx, dz), m = Math.min(1, ((sits ? 0.02 : 0.12) * H) / (l || 1)); p.$path = [path[0] + (dx * m) / H, path[1] + (dz * m) / H];
  if (sits) return null;
  for (const S of ['L', 'R']) {
    const s = stand(f, k, fk), foot = 'foot' + S, t = s0.at[foot].clone(); let tip = 0;
    if (toes) { const len = 0.085 * H; tip = Math.asin(Math.min(0.8, toes / len)); t.y += toes; t.addScaledVector(V(0, 0, 1).applyQuaternion(s0.q[foot]).setY(0).normalize(), len * (1 - Math.cos(tip))); }
    bend(f, s, k, foot, t.sub(s.at[foot]), limitWrist); const s2 = stand(f, k, fk), qk = s2.q['knee' + S], side = V(1, 0, 0).applyQuaternion(s0.q[foot]);
    f.track[k][foot] = qk.clone().invert().multiply(new T.Quaternion().setFromAxisAngle(side, tip).multiply(s0.q[foot])).toArray();
  }
  return [dx / H, dz / H];
}
export function* fitHeads(C, figs, fk, limitWrist, ft) {
  const n = Math.min(C.length, ...figs.map((f) => f.track.length)), D = C.heads, dist = D.map((v) => (v ? v.length() : 9)), least = Math.min(...dist); if (least > 0.2) return figs;
  const sm = Math.max(1, 0.12 / ft), W = Math.ceil(sm * 2.5), top = dist.indexOf(least), sits = figs.some((f) => stand(f, top, fk).at.pelvis.y < 0.42 * f.fig.H), w = dist.map((x) => 1 - step(x, least + 0.015, least + (sits ? 0.07 : 0.16)));
  const wantAt = (k) => { // how the second head should move, the first one staying (common units)
    const [A, B] = figs.map((f) => stand(f, k, fk)), a = middle(figs[0], A), b = middle(figs[1], B), za = figs[0].z, zb = figs[1].z, dir = (D[k] || V(1, 0, 0)).clone().normalize();
    const far = skin(figs[0].shape, A.at, A.q, a, dir, figs[0].fig.H, 0.04 * figs[0].fig.H) * za + skin(figs[1].shape, B.at, B.q, b, dir.clone().negate(), figs[1].fig.H, 0.04 * figs[1].fig.H) * zb + (dist[k] - least) * (figs[0].fig.H * za + figs[1].fig.H * zb) / 2;
    return dir.multiplyScalar(far).add(a.multiplyScalar(za)).sub(b.multiplyScalar(zb));
  };
  // up and down: who has to come down does most of it, the other one rises as far as the toes let them
  const move = (k, q, wk) => { const tall = q.y > 0 ? 0 : 1, gap = Math.abs(q.y), low = figs[1 - tall], up = Math.min(gap * 0.4, 0.045 * low.fig.H * low.z), look = (D[k] || V(1, 0, 0)).clone().setY(0).normalize(); return figs.map((f, i) => { const g = i ? 1 : -1, all = sits ? 0 : 0.5 * Math.min(1, gap / (0.04 * low.fig.H * low.z)), h = i === tall ? 0.5 + all : 0.5 - all, v = V(q.x * g * h, i === tall ? -(gap - up) : up, q.z * g * h).multiplyScalar(1 / f.z); return moveHead(f, k, fk, v, wk, look.clone().multiplyScalar(-g), limitWrist); }); };
  // leaning in needs room: standing, they keep that much more distance all along
  if (!sits) for (let i = 0; i < 4; i++) { const was = figs.map((f) => f.track[top]), by = move(top, wantAt(top), 1); figs.forEach((f, j) => { f.track[top] = was[j]; const b = by[j]; if (!b) return; const l = Math.hypot(...b), m = 0.8 * Math.min(1, 0.14 / (l || 1)); f.track.forEach((p, k) => { const o = p.$path || [0, 0]; f.track[k] = { ...p, $path: [o[0] + b[0] * m, o[1] + b[1] * m] }; }); }); }
  const d = []; for (let k = 0; k < n; k++) { d.push(wantAt(k)); if (k % 10 === 9) yield; }
  for (let k = 0; k < n; k++) {
    const q = V(); let t = 0, wk = 0; for (let i = -W; i <= W; i++) { const j = Math.max(0, Math.min(n - 1, k + i)), e = Math.exp(-0.5 * (i / sm) ** 2); q.addScaledVector(d[j], e); wk += w[j] * e; t += e; }
    if (wk / t > 0.004) move(k, q.divideScalar(t), wk / t);
    if (k % 4 === 3) yield;
  }
  return figs;
}

const smooth = (a, sig) => { const W = Math.ceil(sig * 2.5), n = a.length; return a.map((_, k) => { const s = V(); let t = 0; for (let i = -W; i <= W; i++) { if (k + i < 0 || k + i >= n) continue; const g = Math.exp(-0.5 * (i / sig) ** 2); t += g; const v = a[k + i]; if (v) s.addScaledVector(v, g); } return s.divideScalar(t); }); };

// How much closer (or farther) the two should stand so that all contacts of the clip fit best:
// [x, z] in the first one's units, each takes half
export function stepIn(C, figs, fk) {
  const s = [0, 0]; let W = 0;
  for (let k = 0; k < C.length; k += 2) {
    if (!C[k].length) continue; for (const f of figs) { f.now = stand(f, k, fk); f.now.p = bodyPoints(f, f.now); }
    for (const c of C[k]) { if (c.E[0] === 'f') continue; const w = wish(c, figs[c.i], figs[1 - c.i]); if (!w) continue; const g = (c.i ? -1 : 1) * figs[c.i].z / figs[0].z, v = w.w ** 2; s[0] += g * w.d.x * v; s[1] += g * w.d.z * v; W += v; }
  }
  if (W < 1) return null; const lim = 0.1 * figs[0].fig.H, f = s.map((x) => x / W / 2), l = Math.hypot(...f); return l > lim ? f.map((x) => x * lim / l) : f;
}

// Fits both tracks (changed in place). figs: [{ fig, track, shape, z, place }]; works in slices.
// The way to a touch and back out of it takes as long as the limb's own pace allows: a slow hand
// drifts there and lets go gently, a punch keeps its snap.
const CAP = 0.09;
function ease(d, at, H, ft) {
  const n = d.length, rate = at.map((p, k) => { let v = 0, c = 0; for (let i = Math.max(1, k - 2); i <= Math.min(n - 1, k + 2); i++) { v += at[i].distanceTo(at[i - 1]); c++; } return (0.16 * H + Math.min(0.6 * H, 0.55 * v / c / ft)) * ft; });
  const run = (step0) => { const o = Array(n); for (let q = 0; q < n; q++) { const k = step0 > 0 ? q : n - 1 - q, was = o[k - step0]; if (!was || was.length() <= d[k].length()) { o[k] = d[k].clone(); continue; } const v = d[k].clone().sub(was), l = v.length(); o[k] = l > rate[k] ? was.clone().addScaledVector(v, rate[k] / l) : d[k].clone(); } return o; };
  const a = run(1), b = run(-1); return smooth(a.map((v, k) => { const x = v.length() ** 4, y = b[k].length() ** 4; return x + y > 1e-20 ? v.multiplyScalar(x / (x + y)).addScaledVector(b[k], y / (x + y)) : v; }), Math.max(0.6, 0.035 / ft));
}
export function* fit(C, figs, fk, limitWrist, ft) {
  const n = Math.min(C.length, ...figs.map((f) => f.track.length)), sig = Math.max(0.8, 0.05 / ft), was0 = {};
  for (let pass = 0; pass < 3; pass++) {
    const want = {};
    for (let k = 0; k < n; k++) {
      if (!C[k].length) continue; for (const f of figs) { f.now = stand(f, k, fk); f.now.p = bodyPoints(f, f.now); }
      for (const c of C[k]) {
        const w = wish(c, figs[c.i], figs[1 - c.i]); if (!w) continue; const key = c.i + c.E, H = figs[c.i].fig.H, d = w.d.multiplyScalar(w.w * (1 - w.give) * (c.E[0] === 'f' ? 0.8 : 1)), lim = 0.2 * H, l = d.length();
        if (l > lim) d.multiplyScalar(lim / l);
        // a touch far beyond this figure's reach is let go instead of lunged at; so is one right at the shoulder
        const [u, m, e] = CHAIN[c.E.slice(0, 4)].map((j) => figs[c.i].now.at[j + c.E.slice(4)]); if (u && m && e) { const far = e.clone().add(d).distanceTo(u) / (u.distanceTo(m) + m.distanceTo(e)); d.multiplyScalar((1 - step(far, 1.02, 1.3)) * step(far, 0.12, 0.4)); }
        // and no hand is carried far from where the recording has it
        if (e) { const o = ((was0[key] ||= [])[k] ||= e.clone()), all = e.clone().add(d).sub(o), t = all.length() / H; if (t > 0.13) d.copy(all.multiplyScalar((0.13 + CAP * (1 - Math.exp((0.13 - t) / CAP))) / t)).add(o).sub(e); }
        (want[key] ||= Array(n).fill(null))[k] = d;
      }
      if (k % 12 === 11) yield;
    }
    for (const key in want) {
      const i = +key[0], E = key.slice(1), f = figs[i], at = [];
      for (let k = 0; k < n; k++) { at.push(stand(f, k, fk).at[E].clone()); if (k % 24 === 23) yield; }
      const d = ease(smooth(want[key], sig), at, f.fig.H, ft);
      for (let k = 0; k < n; k++) { if (d[k].length() > 0.0008 * f.fig.H) bend(f, stand(f, k, fk), k, E, d[k], limitWrist); if (k % 12 === 11) yield; }
    }
  }
  return figs;
}
// Two hands on one hilt: where they were held together, the left one closes round the same hilt below
// the right one, and both turn so the blade runs in line with them.
export function* hilt(f, fk, bladeAxis, limitWrist, ft) {
  const n = f.track.length, H = f.fig.H, d = [], w = [], ax = [], sm = Math.max(1, 0.07 / ft), W = Math.ceil(sm * 2.5);
  for (let k = 0; k < n; k++) { const s0 = stand(f, k, fk), p = bodyPoints(f, s0); ax.push(bladeAxis(f.fig, 'R').applyQuaternion(s0.q.handR)); const v = p.$palmR && p.$palmL ? p.$palmR.clone().sub(p.$palmL) : V(1, 0, 0), l = v.length(); d.push(v); w.push(1 - step(l, 0.1 * H, 0.17 * H)); if (k % 16 === 15) yield; }
  // (held together for a while, not just passing by; the hand comes to the hilt and leaves it gently)
  const R = Math.round(0.14 / ft), over = (a, f2) => a.map((_, k) => { let x = a[k]; for (let i = -R; i <= R; i++) { const v = a[k + i]; if (v !== undefined) x = f2(x, v); } return x; });
  const held = over(over(w, Math.min), Math.max); for (let k = 0; k < n; k++) w[k] = Math.min(w[k], held[k]);
  if (!w.some((x) => x > 0.3)) return f;
  const sw = Math.max(1, 0.1 / ft), WW = Math.ceil(sw * 2.5), by1 = w.map((_, k) => { let a = 0, t = 0; for (let i = -WW; i <= WW; i++) { const v = w[k + i]; if (v === undefined) continue; const e = Math.exp(-0.5 * (i / sw) ** 2); a += v * e; t += e; } return a / t; });
  const turn = (k, S, dir, by) => { const s = stand(f, k, fk), h = 'hand' + S, now = bladeAxis(f.fig, S).applyQuaternion(s.q[h]), q = new T.Quaternion().slerp(new T.Quaternion().setFromUnitVectors(now, dir), by).multiply(s.q[h]); f.track[k][h] = limitWrist(s.q['elbow' + S].clone().invert().multiply(q), S, f.fig).toArray(); };
  for (let k = 0; k < n; k++) {
    const v = V(), g = V(); let t = 0; for (let i = -W; i <= W; i++) { const j = Math.max(0, Math.min(n - 1, k + i)), e = Math.exp(-0.5 * (i / sm) ** 2); v.addScaledVector(d[j], e * (0.05 + w[j])); g.addScaledVector(ax[j], e); t += e * (0.05 + w[j]); }
    // the line from hand to hand, never against the way the right fist holds the blade
    v.divideScalar(t); if (g.length() > 1e-6) { g.normalize(); v.addScaledVector(g, 0.03 * H - Math.min(0, v.dot(g))); }
    const by = by1[k]; if (by < 0.01 || v.length() < 0.005 * H) continue; v.normalize();
    turn(k, 'R', v, by);
    let s = stand(f, k, fk), p = bodyPoints(f, s); const line = bladeAxis(f.fig, 'R').applyQuaternion(s.q.handR);
    for (let i = 0; i < 2; i++) { bend(f, s, k, 'handL', p.$palmR.clone().addScaledVector(line, -0.062 * H).sub(p.$palmL).multiplyScalar(by), limitWrist); turn(k, 'L', line, by); s = stand(f, k, fk); p = bodyPoints(f, s); }
    if (k % 6 === 5) yield;
  }
  return f;
}
// how far the hands are from where they should touch, on average (figure heights); for tests
export function miss(C, figs, fk) {
  let s = 0, W = 0; for (let k = 0; k < C.length; k += 2) { if (!C[k].length || figs.some((f) => !f.track[k])) continue; for (const f of figs) { f.now = stand(f, k, fk); f.now.p = bodyPoints(f, f.now); } for (const c of C[k]) { const w = wish(c, figs[c.i], figs[1 - c.i]); if (w) { s += w.d.length() / figs[c.i].fig.H * w.w; W += w.w; } } }
  return W ? s / W : 0;
}
// Last of all: where a correction makes a limb jerk and the recording does not, the correction (not
// the recording) is spread over the frames around it.
export function* calm(f, raw, fk) {
  const n = f.track.length, H = f.fig.H; if (n < 8) return f;
  const jerk = (P) => { const o = Array(n).fill(0); for (let k = 2; k < n - 1; k++) { const l = P[k + 1].clone().addScaledVector(P[k], -3).addScaledVector(P[k - 1], 3).sub(P[k - 2]).length() / H; for (const i of [k - 1, k]) o[i] = Math.max(o[i], l); } return o; };
  const read = function* (trk) { const g = { ...f, track: trk }, P = {}; for (let k = 0; k < n; k++) { const at = stand(g, k, fk).at; for (const c in CHAIN) for (const S of ['L', 'R']) for (const j of CHAIN[c].slice(1)) if (at[j + S]) (P[j + S] ||= []).push(at[j + S]); if (k % 24 === 23) yield; } const J = {}; for (const j in P) if (P[j].length === n) J[j] = jerk(P[j]); return J; };
  const was = yield* read(raw);
  const best = {}, done = {}; // (a try that does not make it calmer is taken back)
  for (let it = 0; it < 5; it++) {
    const now = yield* read(f.track); let any = false;
    for (const c in CHAIN) for (const S of ['L', 'R']) {
      const js = CHAIN[c].map((j) => j + S), w = Array(n).fill(0); let hit = false;
      for (const j of js.slice(1)) if (now[j]) for (let k = 0; k < n; k++) if (now[j][k] > 0.045 && now[j][k] > was[j][k] * 1.15 + 0.01) { hit = true; for (let i = -6; i <= 6; i++) if (w[k + i] !== undefined) w[k + i] = Math.max(w[k + i], 1 - step(Math.abs(i), 3, 7)); }
      if (done[c + S]) continue;
      const worst = Math.max(0, ...js.slice(1).flatMap((j) => now[j] || [])), b = best[c + S];
      if (!b || worst < b.worst) best[c + S] = { worst, was: js.map((j) => f.track.map((p) => p[j])) };
      else { js.forEach((j, i) => { if (b.was[i][0]) for (let k = 0; k < n; k++) f.track[k] = { ...f.track[k], [j]: b.was[i][k] }; }); done[c + S] = true; continue; }
      if (!hit || it === 4) continue; any = true; const sig = 1.4 + 0.5 * it, W = Math.ceil(2.5 * sig);
      for (const j of js) {
        if (!raw[0][j] || !f.track[0][j]) continue;
        const d = raw.map((p, k) => new T.Quaternion(...p[j]).invert().multiply(new T.Quaternion(...f.track[k][j])));
        for (let k = 0; k < n; k++) if (w[k] > 0) {
          const s = [0, 0, 0, 0]; for (let i = -W; i <= W; i++) { const q = d[Math.max(0, Math.min(n - 1, k + i))], g = Math.exp(-0.5 * (i / sig) ** 2) * (q.dot(d[k]) < 0 ? -1 : 1) * Math.min(1, Math.abs(q.dot(d[k])) * 1.5); s[0] += q.x * g; s[1] += q.y * g; s[2] += q.z * g; s[3] += q.w * g; }
          f.track[k] = { ...f.track[k], [j]: new T.Quaternion(...raw[k][j]).multiply(d[k].clone().slerp(new T.Quaternion(...s).normalize(), w[k])).toArray() };
        }
      }
    }
    if (!any) break; yield;
  }
  return f;
}
