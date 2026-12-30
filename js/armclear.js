// Keeps a posed figure's arms and hands out of its body. A pose made on one build (a recording,
// a slim figure's pose) puts the arms inside a broader one; here the figure's own thickness is
// measured from its mesh and the arms are moved out to the surface, elbow and wrist together.
let T;
export function setThree(t) { T = t; }

const V = () => new T.Vector3();
const BODY = ['pelvis', 'spine', 'chest', 'head', 'hipL', 'hipR'];
const q95 = (a, q) => { a.sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * q))]; };

// The body as stacks of ellipses (one stack per joint, along the joint's own up axis) and the
// arms' thickness, from the mesh at rest. rest() puts the figure in its rest pose.
export function measureBody(node, joints, H) {
  const F = joints.pelvis.parent; node.updateMatrixWorld(true);
  const inv = {}, pts = {}, p = V();
  for (const [n, j] of Object.entries(joints)) if (j && j.matrixWorld) inv[n] = new T.Matrix4().copy(j.matrixWorld).invert();
  node.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes.position || o.name === 'armor') return;
    const own = o.userData.joint, of = o.userData.boneOf; if (!own && !of) return;
    const n = o.geometry.attributes.position.count, step = Math.max(1, Math.floor(n / 9000));
    for (let v = 0; v < n; v += step) {
      const k = own || of(v); if (!k || !inv[k]) continue;
      o.getVertexPosition(v, p); p.applyMatrix4(o.matrixWorld).applyMatrix4(inv[k]);
      (pts[k] ||= []).push(p.x, p.y, p.z);
    }
  });
  const bh = 0.022 * H, stacks = {};
  for (const n of BODY) {
    const a = pts[n]; if (!a || a.length < 60) continue;
    let lo = Infinity, hi = -Infinity; for (let i = 1; i < a.length; i += 3) { lo = Math.min(lo, a[i]); hi = Math.max(hi, a[i]); }
    const N = Math.max(1, Math.ceil((hi - lo) / bh)), bins = Array.from({ length: N }, () => [[], []]);
    for (let i = 0; i < a.length; i += 3) { const k = Math.floor((a[i + 1] - lo) / bh); for (const q of [k - 1, k, k + 1]) if (q >= 0 && q < N) { bins[q][0].push(a[i]); bins[q][1].push(a[i + 2]); } }
    const sl = bins.map(([x, z]) => { if (x.length < 5) return null; const x0 = q95(x, 0.03), x1 = q95(x, 0.97), z0 = q95(z, 0.03), z1 = q95(z, 0.97); return [(x0 + x1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (z1 - z0) / 2]; });
    stacks[n] = { lo, bh, sl };
  }
  // limbs: usual distance of the skin from the line between the joints
  const thick = (n, child, dflt) => {
    const a = pts[n], c = joints[child]; if (!a || !c || a.length < 60) return dflt * H;
    const d = c.position.clone(), L = d.length() || 1; d.divideScalar(L); const r = [];
    for (let i = 0; i < a.length; i += 3) { p.set(a[i], a[i + 1], a[i + 2]); const t = p.dot(d); if (t > L * 0.3 && t < L * 0.95) r.push(Math.sqrt(Math.max(0, p.lengthSq() - t * t))); }
    return r.length > 10 ? Math.max(0.012 * H, Math.min(0.05 * H, q95(r, 0.55))) : dflt * H;
  };
  return { F, stacks, up: { L: thick('shoulderL', 'elbowL', 0.026), R: thick('shoulderR', 'elbowR', 0.026) }, fore: { L: thick('elbowL', 'handL', 0.02), R: thick('elbowR', 'handR', 0.02) }, hand: 0.011 * H };
}

// How far a ball at p (figure space) of radius r is inside the body: adds the way out to `out`.
function pushOut(M, body, p, r, out) {
  const q = V(), g = V(); let best = 0;
  for (const [n, { lo, bh, sl }] of Object.entries(body.stacks)) {
    q.copy(p).applyMatrix4(M[n].inv);
    const f = (q.y - lo) / bh - 0.5, k = Math.floor(f), s0 = sl[Math.max(0, Math.min(sl.length - 1, k))], s1 = sl[Math.max(0, Math.min(sl.length - 1, k + 1))];
    if (!s0 || !s1 || q.y < lo - r * 0.5 || q.y > lo + bh * sl.length + r * 0.5) continue;
    const t = Math.max(0, Math.min(1, f - k)), mix = (i) => s0[i] + (s1[i] - s0[i]) * t;
    const A = mix(2) + r, B = mix(3) + r, dx = q.x - mix(0), dz = q.z - mix(1), e = Math.hypot(dx / A, dz / B);
    if (e >= 1) continue;
    g.set(dx / (A * A), 0, dz / (B * B)); const gl = g.length();
    if (gl < 1e-6) { g.set(0, 0, 1); } else g.divideScalar(gl);
    // along the way out until the ellipse's edge
    const a = (g.x / A) ** 2 + (g.z / B) ** 2, b = 2 * (dx * g.x / (A * A) + dz * g.z / (B * B)), c = e * e - 1;
    const depth = (-b + Math.sqrt(Math.max(0, b * b - 4 * a * c))) / (2 * a);
    if (depth > best) { best = depth; out.copy(g).applyQuaternion(M[n].q).multiplyScalar(depth); }
  }
  return best;
}
const closest = (p, a, b) => { const d = b.clone().sub(a), t = Math.max(0, Math.min(1, p.clone().sub(a).dot(d) / (d.lengthSq() || 1))); return d.multiplyScalar(t).add(a); };

// Moves the arms of the posed figure (joints already set) out of its body. Returns the joints
// changed: { name: quaternion array }, and how deep the arms were in at the start and at the end.
export function clearArms(node, joints, body, H) {
  node.updateMatrixWorld(true);
  const Fi = new T.Matrix4().copy(body.F.matrixWorld).invert(), M = {}, res = {};
  const at = (n) => joints[n].getWorldPosition(V()).applyMatrix4(Fi);
  const fq = body.F.getWorldQuaternion(new T.Quaternion()).invert(), rot = (n) => fq.clone().multiply(joints[n].getWorldQuaternion(new T.Quaternion()));
  for (const n of Object.keys(body.stacks)) { const m = new T.Matrix4().multiplyMatrices(Fi, joints[n].matrixWorld); M[n] = { inv: m.clone().invert(), q: rot(n) }; }
  const arm = (S) => {
    const s = at('shoulder' + S), e = at('elbow' + S), w = at('hand' + S), hq = rot('hand' + S);
    const mid = joints['middle' + S + 1], m3 = joints['middle' + S + 3];
    const ax = e.clone().sub(s).normalize(), fx = w.clone().sub(e).normalize();
    const palm = mid ? at('middle' + S + 1).sub(w) : fx.clone().multiplyScalar(0.05 * H), tip = m3 ? at('middle' + S + 3).sub(w) : fx.clone().multiplyScalar(0.085 * H);
    return { S, s, e, w, hq, palm, tip, ax, fx, lu: e.distanceTo(s), lf: w.distanceTo(e), e0: e.clone(), w0: w.clone() };
  };
  const arms = [arm('L'), arm('R')], out = V(), slack = 0.004 * H;
  const depth = (A) => { let d = 0; const p = V(); for (const t of [0.6, 0.8, 1]) d = Math.max(d, pushOut(M, body, p.lerpVectors(A.s, A.e, t), body.up[A.S], out)); for (const t of [0.25, 0.5, 0.75, 1]) d = Math.max(d, pushOut(M, body, p.lerpVectors(A.e, A.w, t), body.fore[A.S], out)); return Math.max(d, pushOut(M, body, p.copy(A.w).add(A.palm), body.hand, out), pushOut(M, body, p.copy(A.w).add(A.tip), body.hand, out)); };
  const before = Math.max(depth(arms[0]), depth(arms[1]));
  const fit = (A) => { A.e.sub(A.s).setLength(A.lu).add(A.s); A.w.sub(A.e).setLength(A.lf).add(A.e); };
  const p = V();
  for (let it = 0; it < 24; it++) {
    let moved = 0;
    for (const A of arms) {
      const hit = (r) => { const d = pushOut(M, body, p, r, out); if (d <= slack) return false; out.multiplyScalar((d - slack * 0.5) / d); moved = Math.max(moved, d); return true; };
      for (const t of [0.6, 0.8]) { p.lerpVectors(A.s, A.e, t); if (hit(body.up[A.S] * 0.9)) A.e.addScaledVector(out, 0.7 / t); }
      for (const t of [0, 0.25, 0.5, 0.75, 1]) { p.lerpVectors(A.e, A.w, t); if (hit(body.fore[A.S])) { const k = 0.8 / ((1 - t) ** 2 + t * t); A.e.addScaledVector(out, k * (1 - t)); A.w.addScaledVector(out, k * t); } }
      for (const h of [A.palm, A.tip]) { p.copy(A.w).add(h); if (hit(body.hand)) A.w.addScaledVector(out, 0.8); }
      fit(A);
    }
    // the forearms and hands against the other arm: the one farther from the chest gives way
    if (M.chest) {
      const [A, B] = arms, front = new T.Vector3(0, 0, 1).applyQuaternion(M.chest.q);
      const da = A.w.dot(front) + A.e.dot(front), db = B.w.dot(front) + B.e.dot(front), O = da > db ? A : B, I = O === A ? B : A;
      for (const t of [0.15, 0.4, 0.65, 0.9, 1.15]) {
        if (t <= 1) p.lerpVectors(O.e, O.w, t); else p.copy(O.w).add(O.palm);
        const c1 = closest(p, I.e, I.w), c2 = closest(p, I.s, I.e), near = p.distanceTo(c1) < p.distanceTo(c2) ? c1 : c2, r = (t <= 1 ? body.fore[O.S] : body.hand) * 0.9 + body.fore[I.S] * 0.9, d = p.distanceTo(near);
        if (d >= r - slack) continue;
        const dir = p.clone().sub(near).normalize().multiplyScalar(d / r).addScaledVector(front, 1 - d / r).normalize();
        const tt = Math.min(1, t); O.w.addScaledVector(dir, (r - d) * 0.8 * tt); O.e.addScaledVector(dir, (r - d) * 0.5 * (1 - tt)); moved = Math.max(moved, r - d);
      }
      fit(O);
    }
    if (!moved) break;
  }
  for (const A of arms) {
    if (A.e.distanceTo(A.e0) < 0.0015 * H && A.w.distanceTo(A.w0) < 0.0015 * H) continue;
    const S = A.S, set = (n, q) => { const pq = fq.clone().multiply(joints[n].parent.getWorldQuaternion(new T.Quaternion())); joints[n].quaternion.copy(pq.invert().multiply(q)); joints[n].updateMatrixWorld(true); res[n] = joints[n].quaternion.toArray(); };
    set('shoulder' + S, new T.Quaternion().setFromUnitVectors(A.ax, A.e.clone().sub(A.s).normalize()).multiply(rot('shoulder' + S)));
    const f1 = at('hand' + S).sub(at('elbow' + S)).normalize();
    set('elbow' + S, new T.Quaternion().setFromUnitVectors(f1, A.w.clone().sub(A.e).normalize()).multiply(rot('elbow' + S)));
    // the hand keeps facing the way the pose has it, giving a little with the forearm
    set('hand' + S, A.hq.clone().slerp(rot('hand' + S), 0.35));
  }
  return { set: res, before, after: Math.max(depth(arms[0]), depth(arms[1])) };
}
