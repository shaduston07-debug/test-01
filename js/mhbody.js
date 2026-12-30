// Human bodies for the 3D figures, all rigged with the app's own skeleton (same joint names, so poses,
// IK, BVH, hand shapes and held weapons work on every one):
// - the planar drawing figures (planar-humans.glb): body shaping, new hands, wrists, neck and hit boxes
// - older figures on the MakeHuman "hm08" base mesh (CC0), kept so older canvases still open
// - automatic rigging of imported people (rigImported / geometricRigMap)
import * as S from './sculpt.js';
import { makeJoints, stdMat, HUMAN_REST, PLANAR_HAND_REST, mirrorPose } from './models3d.js';

let T = null;
export function setThree(t) { T = t; S.setThree(t); }

let assetP = null;
function loadAsset() {
  return (assetP ||= fetch(new URL('../vendor/mh-base.bin', import.meta.url)).then((r) => { if (!r.ok) throw new Error('base mesh missing'); return r.arrayBuffer(); }).then((buf) => {
    const dv = new DataView(buf);
    if (String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)) !== 'MHB1') throw new Error('bad base mesh');
    const nv = dv.getUint32(4, true), nq = dv.getUint32(8, true), nj = dv.getUint32(12, true);
    const pos = new Float32Array(buf.slice(16, 16 + nv * 12));
    const quads = new Uint16Array(buf.slice(16 + nv * 12, 16 + nv * 12 + nq * 8));
    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 16 + nv * 12 + nq * 8, nj)));
    return { pos, quads, meta };
  }));
}

// ───────── Blender-built figures (vendor/models/figure-*.glb) ─────────
// The body is shaped with MakeHuman's own female / male, muscle, weight and proportion targets,
// subdivided, rigged with artist-made weights already merged onto our joint names, and carries
// baked ambient occlusion in its vertex colours. Two morph targets (slim, strong) drive Build;
// the scene extras hold the joint positions for each, so the skeleton follows the body.
const glbP = {};
function loadFigureGLB(sex) {
  return (glbP[sex] ||= (async () => {
    const r = await fetch(new URL(`../vendor/models/figure-${sex}.glb`, import.meta.url));
    if (!r.ok) throw new Error('figure model missing');
    const buf = await r.arrayBuffer();
    const gltf = await new Promise((res, rej) => new T.GLTFLoader().parse(buf, '', res, rej));
    const x = gltf.parser.json.scenes[0].extras;
    if (!x || x.inkwell !== 'figure') throw new Error('not a figure model');
    let mesh = null;
    gltf.scene.traverse((o) => { if (o.isSkinnedMesh && !mesh) mesh = o; });
    const g = mesh.geometry, nv = g.attributes.position.count;
    // skin: glTF joint order → our joint order, weights as floats
    const names = mesh.skeleton.bones.map((bn, i) => x.joints[i] || bn.name);
    const ji = g.attributes.skinIndex.array, wi = g.attributes.skinWeight;
    const si = new Uint16Array(nv * 4), sw = new Float32Array(nv * 4);
    for (let i = 0; i < nv * 4; i++) { si[i] = ji[i]; sw[i] = wi.normalized ? wi.array[i] / 255 : wi.array[i]; }
    const col = g.attributes.color, colors = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) colors[i * 3 + k] = col ? col.getComponent(i, k) : 1;
    // morph deltas may be stored as normalized int16 (scale in the extras)
    const morph = Object.fromEntries((x.morphs || []).map((n, i) => {
      const a = g.morphAttributes.position[i].array;
      if (a instanceof Float32Array) return [n, a];
      const k = ((x.morphScales && x.morphScales[i]) || 1) / 32767;
      return [n, Float32Array.from(a, (v) => v * k)];
    }));
    return { x, names, base: g.attributes.position.array, idx: g.index.array, si, sw, colors, morph, nv };
  })());
}

// musculature / body fat (0…1); documents from before the 2D pad only have a single build value
export function bodyShape(b) {
  if (b.muscle != null && b.fat != null) return { muscle: b.muscle, fat: b.fat };
  const k = b.build ?? 0.45, c = (v) => Math.max(0, Math.min(1, v));
  return { muscle: c(0.5 + (k - 0.5) * 0.9), fat: c(0.5 + (k - 0.5) * 0.7) };
}

// ───────── per-part proportions (like Clip Studio's body-shape part editing) ─────────
// parts: { key: [width, length] } (1 = unchanged). Each part scales its bones' part of the mesh:
// length along the bone, width across it; everything further out (child joints) follows.
export const BODY_PARTS = [
  ['head', 'Head', ['head']], ['neck', 'Neck', ['neck']], ['shoulders', 'Shoulders', ['clavL', 'clavR']],
  ['chest', 'Chest', ['chest']], ['waist', 'Waist', ['spine']], ['hips', 'Hips', ['pelvis']],
  ['upperArms', 'Upper arms', ['shoulderL', 'shoulderR']], ['forearms', 'Forearms', ['elbowL', 'elbowR']], ['hands', 'Hands', ['handL', 'handR', '*fingers']],
  ['thighs', 'Thighs', ['hipL', 'hipR']], ['calves', 'Lower legs', ['kneeL', 'kneeR']], ['feet', 'Feet', ['footL', 'footR', 'toeL', 'toeR']],
];
const FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky'];
function parentOf(n) {
  const m = /^(thumb|index|middle|ring|pinky)([LR])(\d)$/.exec(n);
  if (m) return m[3] === '1' ? 'hand' + m[2] : m[1] + m[2] + (+m[3] - 1);
  const side = /([LR])$/.exec(n), s = side ? side[1] : '';
  const base = n.replace(/[LR]$/, '');
  return { pelvis: null, spine: 'pelvis', chest: 'spine', neck: 'chest', head: 'neck', clav: 'chest', shoulder: 'clav' + s, elbow: 'shoulder' + s, hand: 'elbow' + s, hip: 'pelvis', knee: 'hip' + s, foot: 'knee' + s, toe: 'foot' + s }[base];
}
function tailOf(n, J) {
  const m = /^(thumb|index|middle|ring|pinky)([LR])(\d)$/.exec(n);
  if (m) { const nx = m[1] + m[2] + (+m[3] + 1); if (J[nx]) return J[nx]; const p = J[parentOf(n)]; return [2 * J[n][0] - p[0], 2 * J[n][1] - p[1], 2 * J[n][2] - p[2]]; }
  const s = (/([LR])$/.exec(n) || [, ''])[1], base = n.replace(/[LR]$/, '');
  const t = { pelvis: 'spine', spine: 'chest', chest: 'neck', neck: 'head', clav: 'shoulder' + s, shoulder: 'elbow' + s, elbow: 'hand' + s, hand: 'middle' + s + '1', hip: 'knee' + s, knee: 'foot' + s, foot: 'toe' + s }[base];
  if (t && J[t]) return J[t];
  if (base === 'head') return [J[n][0], J[n][1] + 0.2, J[n][2]];
  const p = J[parentOf(n)] || [J[n][0], J[n][1] - 0.1, J[n][2]];
  return [2 * J[n][0] - p[0], 2 * J[n][1] - p[1], 2 * J[n][2] - p[2]];
}
export function applyParts(P, J, extra, names, si, sw, parts) {
  const scale = {};
  for (const [key, , bones] of BODY_PARTS) {
    const v = parts[key]; if (!v || (v[0] === 1 && v[1] === 1)) continue;
    for (const bn of bones) {
      if (bn === '*fingers') { for (const s of ['L', 'R']) for (const f of FINGERS) for (let k = 1; k <= 3; k++) scale[f + s + k] = [v[0], v[1]]; }
      else scale[bn] = v;
    }
  }
  if (!Object.keys(scale).length) return 0;
  const torso = new Set(['pelvis', 'spine', 'chest']);
  // per-bone affine: p' = J'[b] + S_b (p − J[b])
  const order = Object.keys(J).filter((n) => parentOf(n) !== undefined);
  const depth = (n) => { let d = 0; for (let p = parentOf(n); p; p = parentOf(p)) d++; return d; };
  order.sort((a, b) => depth(a) - depth(b));
  const M = {}, J2 = {};
  const mat = (n) => {
    const v = scale[n]; if (!v) return null;
    const [W, L] = v, a = J[n], t = tailOf(n, J);
    let u = [t[0] - a[0], t[1] - a[1], t[2] - a[2]]; const ul = Math.hypot(...u) || 1; u = u.map((c) => c / ul);
    // across-axes: e1 ≈ sideways (x), e2 = u × e1 (front-back)
    let e1 = [1, 0, 0]; const d = e1[0] * u[0]; e1 = [e1[0] - d * u[0], -d * u[1], -d * u[2]];
    let l1 = Math.hypot(...e1); if (l1 < 0.3) { e1 = [0, 0, 1]; const d2 = u[2]; e1 = [-d2 * u[0], -d2 * u[1], 1 - d2 * u[2]]; l1 = Math.hypot(...e1); }
    e1 = e1.map((c) => c / l1);
    const e2 = [u[1] * e1[2] - u[2] * e1[1], u[2] * e1[0] - u[0] * e1[2], u[0] * e1[1] - u[1] * e1[0]];
    const f1 = W, f2 = torso.has(n) ? 1 + (W - 1) * 0.6 : W;
    // S = L·uuᵀ + f1·e1e1ᵀ + f2·e2e2ᵀ
    const S = []; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) S.push(L * u[i] * u[j] + f1 * e1[i] * e1[j] + f2 * e2[i] * e2[j]);
    return S;
  };
  const app = (S, v) => (S ? [S[0] * v[0] + S[1] * v[1] + S[2] * v[2], S[3] * v[0] + S[4] * v[1] + S[5] * v[2], S[6] * v[0] + S[7] * v[1] + S[8] * v[2]] : v);
  for (const n of order) {
    const p = parentOf(n);
    if (!p || !J2[p]) J2[n] = J[n].slice();
    else { const r = app(M[p], [J[n][0] - J[p][0], J[n][1] - J[p][1], J[n][2] - J[p][2]]); J2[n] = [J2[p][0] + r[0], J2[p][1] + r[1], J2[p][2] + r[2]]; }
    M[n] = mat(n);
  }
  const fb = (n, x, y, z) => { const a = J[n], b = J2[n]; if (!a || !b) return [x, y, z]; const r = app(M[n], [x - a[0], y - a[1], z - a[2]]); return [b[0] + r[0], b[1] + r[1], b[2] + r[2]]; };
  const nv = P.length / 3;
  let min0 = Infinity; for (let i = 0; i < nv; i++) min0 = Math.min(min0, P[i * 3 + 1]);
  for (let i = 0; i < nv; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    let ox = 0, oy = 0, oz = 0, wsum = 0;
    for (let k = 0; k < 4; k++) {
      const w = sw[i * 4 + k]; if (!w) continue;
      const q = fb(names[si[i * 4 + k]], x, y, z); ox += q[0] * w; oy += q[1] * w; oz += q[2] * w; wsum += w;
    }
    if (wsum > 0) { P[i * 3] = ox / wsum; P[i * 3 + 1] = oy / wsum; P[i * 3 + 2] = oz / wsum; }
  }
  for (const pt of extra) { const q = fb('head', ...pt.v); pt.set(q); }
  for (const n of Object.keys(J2)) J[n] = J2[n];
  // keep the feet on the floor (longer / shorter legs move the soles)
  let min1 = Infinity; for (let i = 0; i < nv; i++) min1 = Math.min(min1, P[i * 3 + 1]);
  const dy = min0 - min1;
  if (Math.abs(dy) > 1e-5) {
    for (let i = 0; i < nv; i++) P[i * 3 + 1] += dy;
    for (const n of Object.keys(J)) J[n] = [J[n][0], J[n][1] + dy, J[n][2]];
  }
  return dy;
}

export async function buildHumanGLB(body, color = '#c9c6c1') {
  const b = { sex: 'female', height: 1.62, heads: 7.2, build: 0.4, ...body };
  const D = await loadFigureGLB(b.sex === 'male' ? 'male' : 'female');
  const { x, nv } = D;
  // body shape (Clip Studio's 2D pad): musculature and body fat, 0.5 = the base body
  const { muscle, fat } = bodyShape(b);
  const w = { 'muscle-': Math.max(0, (0.5 - muscle) * 2), 'muscle+': Math.max(0, (muscle - 0.5) * 2), 'fat-': Math.max(0, (0.5 - fat) * 2), 'fat+': Math.max(0, (fat - 0.5) * 2) };
  const P = new Float32Array(D.base);
  for (const [n, k] of Object.entries(w)) if (k && D.morph[n]) { const d = D.morph[n]; for (let i = 0; i < P.length; i++) P[i] += d[i] * k; }
  const mix = (get) => { const a = get(x.variants.base).slice(); for (const [n, k] of Object.entries(w)) if (k) { const v = get(x.variants[n]), b0 = get(x.variants.base); for (let i = 0; i < 3; i++) a[i] += (v[i] - b0[i]) * k; } return a; };
  const J = Object.fromEntries(x.joints.map((n) => [n, mix((v) => v.joints[n])]));
  const eyes = [mix((v) => v.eyes.L), mix((v) => v.eyes.R)];
  if (b.parts) { const dy = applyParts(P, J, eyes.map((e, i) => ({ v: e, set: (q) => { eyes[i] = q; } })), D.names, D.si, D.sw, b.parts); if (dy) for (const e of eyes) e[1] += dy; }
  // head ratio: measure this body's (top of head → chin), then scale the head about the neck
  let top = 0, chin = Infinity;
  for (let i = 0; i < x.eyeStart; i++) {
    const y = P[i * 3 + 1]; top = Math.max(top, y);
    if (Math.abs(P[i * 3]) < 0.012 && y > J.neck[1] && P[i * 3 + 2] > J.head[2] + 0.06) chin = Math.min(chin, y);
  }
  const heads = top / Math.max(0.12, top - chin);
  const kh = heads / b.heads, nk = J.neck, hy0 = nk[1] + 0.01, hy1 = nk[1] + 0.07;
  const headF = (p) => { const t = sstep(hy0, hy1, p[1]), k = 1 + (kh - 1) * t; return [nk[0] + (p[0] - nk[0]) * k, hy0 + (p[1] - hy0) * k, nk[2] + (p[2] - nk[2]) * k]; };
  for (let i = 0; i < nv; i++) { const q = headF([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]); P[i * 3] = q[0]; P[i * 3 + 1] = q[1]; P[i * 3 + 2] = q[2]; }
  for (const k of Object.keys(J)) if (J[k][1] > hy0) J[k] = headF(J[k]);
  for (let e = 0; e < 2; e++) eyes[e] = headF(eyes[e]);
  // overall height (feet stay on the floor)
  top = 0; for (let i = 0; i < nv; i++) top = Math.max(top, P[i * 3 + 1]);
  const ks = b.height / top;
  for (let i = 0; i < P.length; i++) P[i] *= ks;
  for (const k of Object.keys(J)) J[k] = J[k].map((v) => v * ks);
  const eyeY = (eyes[0][1] + eyes[1][1]) / 2 * ks;
  // weights are stored for the glTF joint order: re-index them for ours once the joints exist
  const weights = (joints) => {
    const ours = Object.keys(joints).filter((n) => n !== '_root'), map = D.names.map((n) => Math.max(0, ours.indexOf(n)));
    const si = new Uint16Array(D.si.length);
    for (let i = 0; i < si.length; i++) si[i] = map[D.si[i]];
    return { si, sw: D.sw.slice() };
  };
  const idx = D.idx;
  return rigFigure({ P, idx: idx.constructor === Uint32Array ? idx : Uint32Array.from(idx), AP: J, weights, color, colors: new T.BufferAttribute(D.colors, 3), body, H: b.height, ks,
    guides: { eyeY, neckY: J.neck[1], pelvisY: J.pelvis[1] - 0.06 * ks }, eyeStart: x.eyeStart });
}

// MakeHuman joint helpers → our joint names
const MAP = { pelvis: 'pelvis', spine: 'spine-3', chest: 'spine-2', neck: 'neck', head: 'head' };
const SIDE = (s) => ({ clav: `${s}-clavicle`, shoulder: `${s}-shoulder`, elbow: `${s}-elbow`, hand: `${s}-hand`, hip: `${s}-upper-leg`, knee: `${s}-knee`, foot: `${s}-ankle`, toe: `${s}-foot-1` });
const FING = { thumb: 1, index: 2, middle: 3, ring: 4, pinky: 5 };

const sstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

export async function buildHumanMH(body, color = '#c9c6c1') {
  const b = { sex: 'female', height: 1.62, heads: 7.2, build: 0.4, ...body };
  const F = b.sex === 'female';
  const A = await loadAsset();
  const J0 = A.meta.joints, nv = A.pos.length / 3;
  const P = new Float32Array(A.pos);
  const J = Object.fromEntries(Object.entries(J0).map(([k, v]) => [k, v.slice()]));

  // ── shape: female / male, build (positional fields move joints too; normal fields don't) ──
  const nrm = vertexNormals(P, A.quads);
  const jawY = J.jaw[1] - 0.005;
  const chestY = J['spine-1'][1] - 0.1, hipY = J['l-upper-leg'][1], waistY = J['spine-3'][1] + 0.02, shY = J['l-shoulder'][1];
  const mu = (b.build - 0.4);
  const fieldPos = (p) => {
    let [x, y, z] = p;
    const ax = Math.abs(x);
    // hips wider (female) / narrower (male) around the hip joints; waist in; shoulders in / out
    const hipW = Math.exp(-(((y - hipY + 0.02) / 0.11) ** 2)) * sstep(0.03, 0.12, ax) * (ax < 0.26 ? 1 : 0);
    const waistW = Math.exp(-(((y - waistY) / 0.09) ** 2)) * (ax < 0.2 ? 1 : 0);
    const shW = sstep(shY - 0.2, shY - 0.05, y);
    const kx = 1 + (F ? 0.06 : -0.13) * hipW - (F ? 0.07 : -0.05) * waistW + (F ? -0.04 : 0.12) * shW * sstep(0.05, 0.2, ax);
    const kz = 1 - (F ? 0.04 : -0.03) * waistW + (F ? 0.05 : -0.06) * hipW * (z < 0 ? 1 : 0.3) + (F ? 0 : 0.05) * shW * (ax < 0.16 ? 1 : 0);
    // male: wider, squarer jaw angles (not the lips)
    if (!F) { const jw = Math.exp(-(((y - jawY - 0.02) / 0.035) ** 2)) * sstep(0.02, 0.055, ax) * Math.exp(-(((z - 0.02) / 0.06) ** 2)); return [x * kx * (1 + 0.05 * jw), y, z * kz]; }
    return [x * kx, y, z * kz];
  };
  for (let i = 0; i < nv; i++) { const q = fieldPos([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]); P[i * 3] = q[0]; P[i * 3 + 1] = q[1]; P[i * 3 + 2] = q[2]; }
  for (const k of Object.keys(J)) J[k] = fieldPos(J[k]);
  // bust (female) / pectorals (male), muscle with the build slider: pushes along the surface normal
  // the base mesh has a slight bust: fuller and rounder (female) or flattened into pectorals (male)
  const bust = [[0.088, chestY + 0.045, 0.1], [-0.088, chestY + 0.045, 0.1]];
  for (let i = 0; i < nv; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    let d = 0;
    if (z > 0.02) for (const c of bust) {
      const r = ((x - c[0]) / 0.085) ** 2 + ((y - c[1]) / 0.085) ** 2;
      if (r < 1) d += F ? 0.022 * (1 - r) ** 1.5 : -0.016 * (1 - r) ** 2;
      // male pectorals: a broad, flat shelf above
      if (!F) { const r2 = ((x - c[0] * 0.85) / 0.1) ** 2 + ((y - c[1] - 0.045) / 0.06) ** 2; if (r2 < 1) d += (0.008 + Math.max(0, mu) * 0.012) * (1 - r2) ** 2; }
    }
    // male neck thicker
    if (!F) d += 0.006 * sstep(shY, shY + 0.04, y) * (1 - sstep(J.neck[1] + 0.01, J.neck[1] + 0.05, y)) * (1 - sstep(0.05, 0.09, Math.abs(x)));
    // limbs / shoulders thicker with build
    // every field is smooth (hard cut-offs show up as ridges)
    const limb = 0.5 + 0.5 * Math.max(sstep(0.16, 0.24, Math.abs(x)), 1 - sstep(hipY - 0.1, hipY, y));
    d += mu * 0.012 * limb * sstep(0.05, 0.12, y) * (1 - sstep(J.neck[1], J.neck[1] + 0.04, y));
    if (d) { P[i * 3] += nrm[i * 3] * d; P[i * 3 + 1] += nrm[i * 3 + 1] * d; P[i * 3 + 2] += nrm[i * 3 + 2] * d; }
  }
  // head ratio: scale the head about the neck (smoothly) — base head ≈ 7.3 heads
  const kh = 7.3 / b.heads, nk = J.neck, hy0 = nk[1] + 0.01, hy1 = nk[1] + 0.07;
  const headF = (p) => { const w = sstep(hy0, hy1, p[1]), k = 1 + (kh - 1) * w; return [nk[0] + (p[0] - nk[0]) * k, hy0 + (p[1] - hy0) * k, nk[2] + (p[2] - nk[2]) * k]; };
  for (let i = 0; i < nv; i++) { const q = headF([P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]); P[i * 3] = q[0]; P[i * 3 + 1] = q[1]; P[i * 3 + 2] = q[2]; }
  for (const k of Object.keys(J)) if (J[k][1] > hy0) J[k] = headF(J[k]);
  // overall height (feet stay on the floor)
  let top = 0; for (let i = 0; i < nv; i++) top = Math.max(top, P[i * 3 + 1]);
  const ks = b.height / top;
  for (let i = 0; i < P.length; i++) P[i] *= ks;
  for (const k of Object.keys(J)) J[k] = J[k].map((v) => v * ks);

  const AP = {}; // our joint → A-pose world position
  for (const [ours, mh] of Object.entries(MAP)) AP[ours] = J[mh];
  for (const s of ['L', 'R']) {
    const m = s === 'L' ? 'l' : 'r';
    for (const [ours, mh] of Object.entries(SIDE(m))) AP[ours + s] = J[mh];
    for (const [f, n] of Object.entries(FING)) for (let k = 1; k <= 3; k++) AP[f + s + k] = J[`${m}-finger-${n}-${k}`];
  }
  const idx = new Uint32Array(A.quads.length / 4 * 6);
  for (let q = 0, k = 0; q < A.quads.length; q += 4) { const [a, bb, c, d] = [A.quads[q], A.quads[q + 1], A.quads[q + 2], A.quads[q + 3]]; idx[k++] = a; idx[k++] = bb; idx[k++] = c; idx[k++] = a; idx[k++] = c; idx[k++] = d; }
  // skin weights from distances to bone capsules (in the A-pose)
  const weights = (joints) => {
    const W = (n) => joints[n].getWorldPosition(new T.Vector3()).toArray();
    const u = b.height / 1.7, prims = [];
    const seg = (bone, a, c, r1, r2 = r1) => prims.push(S.cone(bone, a, c, r1, r2));
    seg('pelvis', W('pelvis'), W('spine'), 0.12 * u); prims.push(S.ell('pelvis', [0, W('pelvis')[1] - 0.04 * u, -0.02 * u], [0.15 * u, 0.1 * u, 0.12 * u]));
    seg('spine', W('spine'), W('chest'), 0.12 * u); seg('chest', W('chest'), W('neck'), 0.13 * u, 0.1 * u);
    seg('neck', W('neck'), W('head'), 0.05 * u); prims.push(S.ell('head', add3(W('head'), [0, 0.1 * u, 0.02 * u]), [0.09 * u, 0.12 * u, 0.11 * u]));
    for (const s of ['L', 'R']) {
      seg('clav' + s, W('clav' + s), W('shoulder' + s), 0.05 * u);
      seg('shoulder' + s, W('shoulder' + s), W('elbow' + s), 0.05 * u, 0.04 * u);
      seg('elbow' + s, W('elbow' + s), W('hand' + s), 0.038 * u, 0.028 * u);
      seg('hand' + s, W('hand' + s), W('middle' + s + 1), 0.03 * u);
      seg('hip' + s, W('hip' + s), W('knee' + s), 0.08 * u, 0.055 * u);
      seg('knee' + s, W('knee' + s), W('foot' + s), 0.05 * u, 0.035 * u);
      seg('foot' + s, W('foot' + s), W('toe' + s), 0.04 * u, 0.035 * u);
      const m = s === 'L' ? 'l' : 'r';
      seg('toe' + s, W('toe' + s), J[`${m}-foot-2`], 0.03 * u);
      for (const fn of Object.keys(FING)) {
        const r = (fn === 'thumb' ? 0.011 : 0.0085) * u, n = FING[fn];
        seg(fn + s + 1, W(fn + s + 1), W(fn + s + 2), r * 1.1); seg(fn + s + 2, W(fn + s + 2), W(fn + s + 3), r);
        seg(fn + s + 3, W(fn + s + 3), J[`${m}-finger-${n}-4`], r * 0.9);
      }
    }
    const leaves = [];
    S._test.compile(S.union(prims), null, leaves, 1e9);
    const boneNames = Object.keys(joints).filter((n) => n !== '_root'), boneIndex = Object.fromEntries(boneNames.map((n, i) => [n, i]));
    const { si, sw } = S.skinWeights(P, leaves, boneIndex, { falloff: 0.45, maxDist: 0.35, maxS: 0.03 });
    S.smoothWeights(idx, nv, si, sw, 3);
    // eyes follow the head only
    for (const g of ['helper-l-eye', 'helper-r-eye']) {
      const [start, count] = A.meta.parts[g];
      for (let q = start * 4; q < (start + count) * 4; q++) { const vi = A.quads[q]; si[vi * 4] = boneIndex.head; sw[vi * 4] = 1; for (let k = 1; k < 4; k++) { si[vi * 4 + k] = 0; sw[vi * 4 + k] = 0; } }
    }
    return { si, sw };
  };
  const eyeY = (J['l-eye'][1] + J['r-eye'][1]) / 2;
  return rigFigure({ P, idx, AP, weights, color, body, H: b.height, ks, guides: { eyeY, neckY: J.neck[1], pelvisY: J.pelvis[1] - 0.06 * ks } });
}

// Shared by both bodies: T-pose skeleton with the app's joint names, the mesh bound in its own
// A-pose, skin weights, material with the drawing guide lines, armour.
function rigFigure({ P, idx, AP, weights, color, colors, body, H, ks, guides, eyeStart = 0 }) {
  const { spec, bindQ } = humanSkeleton(AP);
  const root = new T.Group();
  const { joints, world } = makeJoints(spec, root);
  // bind pose = the mesh's own A-pose
  for (const [n, qq] of Object.entries(bindQ)) joints[n].quaternion.copy(qq);
  root.updateMatrixWorld(true);
  return bindFigure({ P, idx, weights, color, colors, body, H, ks, guides, eyeStart, root, joints, world, bindQ });
}

// The app's T-pose skeleton (identity joint rotations, arms along ±X, facing +Z) from joint
// positions in any rest pose (AP), and each arm joint's rotation from that T-pose to the rest pose.
// Fingers, toes, clavicles and spine joints are optional (imported rigs may not have them).
export function humanSkeleton(AP) {
  const v = (a) => new T.Vector3(...a);
  const bindQ = {}, TP = {};
  for (const k of ['pelvis', 'spine', 'chest', 'neck', 'head']) TP[k] = AP[k];
  for (const s of ['L', 'R']) for (const k of ['hip', 'knee', 'foot', 'toe', 'clav', 'shoulder']) TP[k + s] = AP[k + s];
  const frame = (X, Y) => { const x = X.clone().normalize(), z = new T.Vector3().crossVectors(x, Y).normalize(), y = new T.Vector3().crossVectors(z, x); return new T.Matrix4().makeBasis(x, y, z); };
  for (const [s, sx] of [['L', 1], ['R', -1]]) {
    const Sh = v(AP['shoulder' + s]), El = v(AP['elbow' + s]), Wr = v(AP['hand' + s]);
    const u = El.clone().sub(Sh).normalize(), f = Wr.clone().sub(El).normalize();
    // no finger joints: the hand continues the forearm, palm facing down in the T-pose
    const fakeUp = new T.Vector3(0, 1, 0).sub(f.clone().multiplyScalar(f.y)).normalize();
    const Ib = AP['index' + s + 1] ? v(AP['index' + s + 1]) : Wr.clone().add(f).add(new T.Vector3().crossVectors(f, fakeUp).multiplyScalar(-0.3 * sx));
    const Mb = AP['middle' + s + 1] ? v(AP['middle' + s + 1]) : Wr.clone().add(f);
    const Pb = AP['pinky' + s + 1] ? v(AP['pinky' + s + 1]) : Wr.clone().add(f).add(new T.Vector3().crossVectors(f, fakeUp).multiplyScalar(0.3 * sx));
    let bend = f.clone().sub(u.clone().multiplyScalar(f.dot(u)));
    if (bend.lengthSq() < 1e-4) bend = new T.Vector3(0, 0, 1).sub(u.clone().multiplyScalar(u.z));
    bend.normalize();
    // upper arm: X along the bone (outwards), Z towards the elbow bend (forward)
    const Ru = new T.Matrix4().makeBasis(u.clone().multiplyScalar(sx), new T.Vector3().crossVectors(bend, u.clone().multiplyScalar(sx)), bend);
    // forearm / hand: back of the hand is +Y (palm down in the T-pose reference)
    let back = new T.Vector3().crossVectors(Ib.clone().sub(Wr), Pb.clone().sub(Wr)).normalize().multiplyScalar(sx);
    // no fingers to read the hand's turn from: the forearm keeps the upper arm's turn (no twist
    // hidden at the elbow, which a pose's elbow bend would undo and wring the forearm round)
    if (!AP['index' + s + 1] || !AP['pinky' + s + 1]) back = new T.Vector3().setFromMatrixColumn(Ru, 1);
    const Rf = frame(f.clone().multiplyScalar(sx), back);
    const Rh = frame(Mb.clone().sub(Wr).multiplyScalar(sx), back);
    const q = (M4) => new T.Quaternion().setFromRotationMatrix(M4);
    const qu = q(Ru), qf = q(Rf), qh = q(Rh);
    bindQ['shoulder' + s] = qu;
    bindQ['elbow' + s] = qu.clone().invert().multiply(qf);
    bindQ['hand' + s] = qf.clone().invert().multiply(qh);
    const lu = El.distanceTo(Sh), lf = Wr.distanceTo(El);
    TP['elbow' + s] = [Sh.x + sx * lu, Sh.y, Sh.z];
    TP['hand' + s] = [Sh.x + sx * (lu + lf), Sh.y, Sh.z];
    // fingers keep their layout relative to the hand frame
    const inv = qh.clone().invert(), hT = v(TP['hand' + s]);
    for (const fn of Object.keys(FING)) for (let k = 1; k <= 3; k++) {
      if (!AP[fn + s + k]) continue;
      const rel = v(AP[fn + s + k]).sub(Wr).applyQuaternion(inv);
      TP[fn + s + k] = hT.clone().add(rel).toArray();
    }
  }
  const order = ['pelvis', 'spine', 'chest', 'neck', 'head'];
  const spec = order.map((n, i) => [n, i ? order[i - 1] : null, TP[n]]);
  for (const s of ['L', 'R']) {
    spec.push(['clav' + s, 'chest', TP['clav' + s]], ['shoulder' + s, 'clav' + s, TP['shoulder' + s]], ['elbow' + s, 'shoulder' + s, TP['elbow' + s]], ['hand' + s, 'elbow' + s, TP['hand' + s]],
      ['hip' + s, 'pelvis', TP['hip' + s]], ['knee' + s, 'hip' + s, TP['knee' + s]], ['foot' + s, 'knee' + s, TP['foot' + s]], ['toe' + s, 'foot' + s, TP['toe' + s]]);
    for (const fn of Object.keys(FING)) for (let k = 1; k <= 3; k++) if (TP[fn + s + k]) spec.push([fn + s + k, k === 1 ? 'hand' + s : fn + s + (k - 1), TP[fn + s + k]]);
  }
  return { spec, bindQ };
}

function bindFigure({ P, idx, weights, color, colors, body, H, ks, guides, eyeStart, root, joints, world, bindQ }) {
  const { si, sw } = weights(joints);
  const nv = P.length / 3;
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.BufferAttribute(P, 3));
  geo.setIndex(new T.BufferAttribute(nv > 65535 ? idx : new Uint16Array(idx), 1));
  geo.computeVertexNormals();
  geo.setAttribute('skinIndex', new T.BufferAttribute(si, 4));
  geo.setAttribute('skinWeight', new T.BufferAttribute(sw, 4));
  if (colors) geo.setAttribute('color', colors);
  geo.computeBoundingSphere();
  const mat = stdMat(color, { roughness: colors ? 0.62 : 0.7, vertexColors: !!colors });
  // drawing guide lines (like Clip Studio's figures): centre line of the face and torso and the eye
  // line around the head. Drawn from the bind-pose position, so they stay on the body in any pose.
  const guide = { value: body.guides === false ? 0 : 1 };
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, { guideOn: guide, gEyeY: { value: guides.eyeY }, gNeckY: { value: guides.neckY }, gPelvisY: { value: guides.pelvisY }, gW: { value: 0.0016 * ks } });
    sh.vertexShader = 'varying vec3 vBind;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvBind = position;');
    sh.fragmentShader = 'varying vec3 vBind;\nuniform float guideOn, gEyeY, gNeckY, gPelvisY, gW;\n' + sh.fragmentShader.replace('#include <dithering_fragment>', `#include <dithering_fragment>
      if (guideOn > 0.5) {
        float aw = fwidth(vBind.x) * 1.2 + 1e-5, ah = fwidth(vBind.y) * 1.2 + 1e-5;
        float centre = (1.0 - smoothstep(gW, gW + aw, abs(vBind.x))) * step(gPelvisY, vBind.y);
        float eye = (1.0 - smoothstep(gW, gW + ah, abs(vBind.y - gEyeY))) * step(gNeckY, vBind.y);
        float g = max(centre, eye);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(0.16, 0.36, 0.78), g * 0.85);
      }`);
  };
  const mesh = S.bindSkinned(geo, joints, mat, root);
  mesh.userData.setGuides = (on) => { guide.value = on ? 1 : 0; };
  if (eyeStart) mesh.userData.eyeStart = eyeStart;
  mesh.name = 'body';
  for (const n of Object.keys(bindQ)) joints[n].quaternion.identity();
  root.updateMatrixWorld(true);
  return { root, joints, mat, world, H, mesh, rest: MH_REST, armor: (style) => armorMH({ root, joints, mesh, mat, bindQ }, style) };
}
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

// ───────── imported human models (Blender / Mixamo / Rigify / VRM / Unreal rigs) ─────────
// The model's bones are matched to our joints by name. Our own T-pose skeleton is built at
// those joint positions (invisible), so poses, IK, hand shapes, Mirror and BVH work on it
// exactly as on the drawing figures; drive() then turns every matched bone by the same amount
// its joint has turned since the bind pose. Unmatched bones (twists, extra spine) follow along.
export function rigImported(node, mapNames) {
  node.updateMatrixWorld(true);
  const skinned = [], bones = new Set(), rigid = [], carrying = new Set();
  node.traverse((o) => { if (o.isSkinnedMesh) { skinned.push(o); for (const b of o.skeleton.bones) bones.add(b); } });
  // segmented mannequins: rigid pieces hanging off bones (Blender bone parenting)
  node.traverse((o) => { if (o.isMesh && !o.isSkinnedMesh) { let p = o.parent; while (p && !p.isBone) p = p.parent; if (p) { rigid.push([o, p]); carrying.add(p); } } });
  if (!skinned.length && !rigid.length) return null;
  node.traverse((o) => { if (o.isBone) bones.add(o); });
  // bones that really move geometry (deform bones) win over helper / control bones of the same name
  for (const m of skinned) {
    const si = m.geometry.attributes.skinIndex, sw = m.geometry.attributes.skinWeight; if (!si || !sw) continue;
    for (let v = 0; v < si.count; v++) for (let k = 0; k < 4; k++) if (sw.getComponent(v, k) > 0.05) carrying.add(m.skeleton.bones[si.getComponent(v, k)]);
  }
  const blist = [...bones].sort((a, b) => (carrying.has(b) ? 1 : 0) - (carrying.has(a) ? 1 : 0));
  // Sketchfab's converter numbers every node (head_0169, upperarm_l_015): that number goes first
  const numbered = blist.filter((b) => /_\d+$/.test(b.userData.name || b.name)).length > blist.length * 0.9;
  const clean = (n) => (numbered ? n.replace(/_\d+$/, '') : n).replace(/^(ORG|DEF|MCH|CTRL|CTL|ctrl)[-_.]/, '');
  const map = mapNames(blist.map((b) => ({ name: clean(b.userData.name || b.name), bone: b, rawName: clean(b.userData.name || b.name) })).filter((x) => !/^(MCH|VIS|WGT|IK|FK|tweak|root)$/i.test(x.rawName.split(/[-_.]/)[0]) || carrying.has(x.bone)));
  const need = ['pelvis', 'head', 'shoulderL', 'elbowL', 'handL', 'shoulderR', 'elbowR', 'handR', 'hipL', 'kneeL', 'footL', 'hipR', 'kneeR', 'footR'];
  if (!need.every((n) => map[n])) return null;
  const inv = new T.Matrix4().copy(node.matrixWorld).invert();
  const at = (b) => b.getWorldPosition(new T.Vector3()).applyMatrix4(inv);
  // face +Z with the left side on +X, like our figures
  const lr = at(map.hipL.bone).sub(at(map.hipR.bone));
  const turn = Math.atan2(-lr.z, lr.x);
  if (Math.abs(turn) > 0.3) {
    const inner = node.children[0] || node;
    inner.quaternion.premultiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), turn));
    inner.position.applyAxisAngle(new T.Vector3(0, 1, 0), turn);
    node.updateMatrixWorld(true);
  }
  const AP = {};
  for (const [n, m] of Object.entries(map)) AP[n] = at(m.bone).toArray();
  // joints the rig doesn't have get sensible places (they just have no bone to turn)
  const lerp = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
  const neck = AP.neck || lerp(AP.head, lerp(AP.shoulderL, AP.shoulderR, 0.5), 0.5);
  AP.neck ||= neck;
  AP.spine ||= lerp(AP.pelvis, neck, 0.3);
  AP.chest ||= lerp(AP.pelvis, neck, 0.65);
  for (const s of ['L', 'R']) {
    AP['clav' + s] ||= lerp(AP.chest, AP['shoulder' + s], 0.25);
    AP['toe' + s] ||= add3(AP['foot' + s], [0, -0.05, 0.12]);
  }
  let H = 0; node.traverse((o) => { if (o.isMesh) { const b = new T.Box3().setFromObject(o); H = Math.max(H, b.max.applyMatrix4(inv).y); } });
  const { spec, bindQ } = humanSkeleton(AP);
  const jroot = new T.Group();
  const { joints, world } = makeJoints(spec, jroot);
  node.add(jroot);
  // bind: our joints in the model's rest pose; remember both sides' rest rotations
  for (const [n, q] of Object.entries(bindQ)) joints[n].quaternion.copy(q);
  node.updateMatrixWorld(true);
  const nodeQ = node.getWorldQuaternion(new T.Quaternion()), nodeQi = nodeQ.clone().invert();
  const local = (o) => nodeQi.clone().multiply(o.getWorldQuaternion(new T.Quaternion()));
  const driven = Object.entries(map).filter(([n]) => joints[n]).map(([n, m]) => ({ joint: joints[n], bone: m.bone, jBindInv: local(joints[n]).invert(), boneRest: local(m.bone) }));
  const boneRestLocal = new Map([...bones].map((b) => [b, b.quaternion.clone()]));
  const pelvisBone = map.pelvis.bone, pelvisRest = pelvisBone.position.clone(), pelvisBind = joints.pelvis.position.clone();
  for (const n of Object.keys(bindQ)) joints[n].quaternion.identity();
  node.updateMatrixWorld(true);
  const byBone = new Map(driven.map((d) => [d.bone, d]));
  // vertex → our joint: the matched joint of the bone it follows most (or its nearest matched parent)
  const jointOfBone = new Map();
  for (const b of bones) { let p = b; while (p && !byBone.has(p)) p = p.parent; jointOfBone.set(b, p ? byBone.get(p).joint.name : 'pelvis'); }
  for (const [o, b] of rigid) { o.userData.joint = jointOfBone.get(b); o.frustumCulled = false; }
  for (const m of skinned) {
    const si = m.geometry.attributes.skinIndex, sw = m.geometry.attributes.skinWeight;
    m.userData.boneOf = (v) => { let b = 0, w = -1; for (let k = 0; k < 4; k++) { const x = sw.getComponent(v, k); if (x > w) { w = x; b = si.getComponent(v, k); } } return jointOfBone.get(m.skeleton.bones[b]); };
    m.frustumCulled = false;
  }
  // auto-rigged models: a raised arm lifts its collarbone (like a real shoulder), so the shoulder
  // cap rides up with the arm instead of staying behind as a lump under the armpit. The arm's
  // own direction is kept; the joints are put back afterwards (only the mesh shows the lift)
  const autoShrug = !!node.getObjectByName('autorig') && joints.clavL && joints.clavR && joints.chest;
  const shrug = () => {
    const saved = [];
    node.updateMatrixWorld(true);
    const up = new T.Vector3(0, 1, 0).applyQuaternion(joints.chest.getWorldQuaternion(new T.Quaternion()));
    for (const S of ['L', 'R']) {
      const cj = joints['clav' + S], sj = joints['shoulder' + S], ej = joints['elbow' + S]; if (!cj || !sj || !ej) continue;
      const ps = sj.getWorldPosition(new T.Vector3()), arm = ej.getWorldPosition(new T.Vector3()).sub(ps).normalize();
      const el = arm.dot(up), amt = sstep(-0.15, 0.95, el) * 0.42; // up to ~24°
      if (amt < 0.01) continue;
      const c = ps.clone().sub(cj.getWorldPosition(new T.Vector3())), ax = c.clone().cross(up);
      if (ax.lengthSq() < 1e-10) continue; ax.normalize();
      const qw = new T.Quaternion().setFromAxisAngle(ax, amt);
      const cW = cj.getWorldQuaternion(new T.Quaternion()), sW = sj.getWorldQuaternion(new T.Quaternion()), pW = cj.parent.getWorldQuaternion(new T.Quaternion());
      saved.push([cj, cj.quaternion.clone()], [sj, sj.quaternion.clone()]);
      const cW2 = qw.multiply(cW);
      cj.quaternion.copy(pW.invert().multiply(cW2));
      sj.quaternion.copy(cW2.clone().invert().multiply(sW)); // the arm keeps its direction
    }
    if (saved.length) node.updateMatrixWorld(true);
    return saved;
  };
  const drive = () => {
    const saved = autoShrug ? shrug() : [];
    try { driveBones(); driveCaps(); } finally { for (const [j, q] of saved) j.quaternion.copy(q); if (saved.length) node.updateMatrixWorld(true); }
  };
  // shoulder-cap helpers (auto-rigged jointed models): 85% of the arm's turn from its collarbone;
  // buttock helpers: half of the thigh's
  const caps = ['L', 'R'].flatMap((S) => [['xcap', 0.85, /./], ['xbutt', GLUTE.turn, S === 'L' ? /^LeftUpLeg/ : /^RightUpLeg/]].map(([n, by, re]) => {
    const c = node.getObjectByName(n + S), arm = c && c.parent && c.parent.children.find((x) => x !== c && x.isBone && !/^x(cap|butt)/.test(x.name) && re.test(x.name));
    return c && arm ? { c, arm, by, tuck: n === 'xbutt' ? GLUTE.tuck : 0, armRest: arm.quaternion.clone(), capRest: c.quaternion.clone() } : null;
  })).filter(Boolean);
  for (const k of caps) { k.armRest = boneRestLocal.get(k.arm) || k.armRest; k.capRest = boneRestLocal.get(k.c) || k.capRest; }
  const driveCaps = () => {
    if (!caps.length) return;
    for (const k of caps) {
      const d = k.arm.quaternion.clone().multiply(k.armRest.clone().invert());
      k.c.quaternion.copy(new T.Quaternion().slerp(d, k.by).multiply(k.capRest));
      if (k.tuck) { const t = Math.min(1, Math.abs(new T.Vector3(0, -1, 0).applyQuaternion(d).x) / 0.8); k.c.scale.setScalar(1 - k.tuck * t * t * (3 - 2 * t)); } // under a leg raised sideways it flattens
    }
    node.updateMatrixWorld(true);
  };
  // bones between two matched ones of the spine (Spine1, a second neck bone…) turn part of the way:
  // the back curves instead of folding at one joint
  const between = new Map(), chainEnds = [];
  {
    const CH = ['pelvis', 'spine', 'chest', 'neck', 'head'].filter((n) => map[n] && joints[n]);
    for (let i = 0; i + 1 < CH.length; i++) {
      const lo = byBone.get(map[CH[i]].bone), hi = byBone.get(map[CH[i + 1]].bone), path = []; if (!lo || !hi) continue;
      let p = hi.bone.parent; while (p && p !== lo.bone && bones.has(p)) { path.unshift(p); p = p.parent; }
      if (p !== lo.bone || !path.length || path.some((b) => byBone.has(b))) continue;
      path.forEach((b, k) => between.set(b, { lo, hi, t: (k + 1) / (path.length + 1), rest: local(b) }));
      chainEnds.push(hi);
    }
  }
  const driveBones = () => {
    node.updateMatrixWorld(true);
    const cur = node.getWorldQuaternion(new T.Quaternion()).invert();
    // in hierarchy order: a bone's parent is final before the bone itself
    const walk = (b, parentQ) => {
      const d = byBone.get(b);
      let q;
      if (d) {
        const jq = cur.clone().multiply(d.joint.getWorldQuaternion(new T.Quaternion()));
        q = jq.multiply(d.jBindInv).multiply(d.boneRest); // node-space world rotation
        b.quaternion.copy(parentQ.clone().invert().multiply(q));
      } else if (between.has(b)) {
        const m = between.get(b), turn = (x) => cur.clone().multiply(x.joint.getWorldQuaternion(new T.Quaternion())).multiply(x.jBindInv);
        q = turn(m.lo).slerp(turn(m.hi), m.t).multiply(m.rest);
        b.quaternion.copy(parentQ.clone().invert().multiply(q));
      } else {
        b.quaternion.copy(boneRestLocal.get(b));
        q = parentQ.clone().multiply(b.quaternion);
      }
      for (const c of b.children) if (bones.has(c)) walk(c, q);
    };
    for (const b of bones) if (!bones.has(b.parent)) walk(b, cur.clone().multiply(b.parent.getWorldQuaternion(new T.Quaternion())));
    // the hips carry the figure's height changes (crouch, jump, sit)
    const dp = joints.pelvis.position.clone().sub(pelvisBind);
    const parentScale = pelvisBone.parent.getWorldScale(new T.Vector3()).x / node.getWorldScale(new T.Vector3()).x;
    pelvisBone.position.copy(pelvisRest).add(dp.applyQuaternion(pelvisBone.parent.getWorldQuaternion(new T.Quaternion()).invert().multiply(node.getWorldQuaternion(new T.Quaternion()))).divideScalar(parentScale || 1));
    node.updateMatrixWorld(true);
    // …and the bone after them stays on its joint, so the arms and hands are where the pose puts them
    for (const d of chainEnds) { d.bone.position.copy(d.bone.parent.worldToLocal(d.joint.getWorldPosition(new T.Vector3()))); d.bone.updateMatrixWorld(true); }
  };
  // a skeleton fitted by autoRigHumanoid: at rest it stands exactly as it was sculpted (the generic
  // arm angle would swing arms modelled close to the body out through it). Rigs from a file keep
  // the relaxed rest pose (theirs is often a T-pose)
  const R2D = 180 / Math.PI, rest = { ...MH_REST };
  if (node.getObjectByName('autorig')) for (const [n, q] of Object.entries(bindQ)) { const e = new T.Euler().setFromQuaternion(q); rest[n] = [e.x * R2D, e.y * R2D, e.z * R2D]; }
  // the head bone and its own scale (the Head size slider scales it from the neck)
  const headBone = map.head.bone, headScale0 = headBone.scale.clone();
  return { root: node, joints, world, H: H || 1.7, rest, drive, imported: true, mapped: Object.keys(map).length, bindQ, jointOfBone, headBone, headScale0 };
}

// rest pose: arms relaxed down, fingers as sculpted (no extra curl)
// the new hands at rest: relaxed, as copied from a rigged hand (models3d PLANAR_HAND_REST)
export const PLANAR_REST = { ...PLANAR_HAND_REST, ...mirrorPose(PLANAR_HAND_REST) };
export const MH_REST = { ...Object.fromEntries(Object.entries(HUMAN_REST).filter(([k]) => !/^(thumb|index|middle|ring|pinky)/.test(k))), hipL: [0, 0, -4], hipR: [0, 0, 4], footL: [0, 0, 4], footR: [0, 0, -4] };

function vertexNormals(P, quads) {
  const n = new Float32Array(P.length);
  for (let q = 0; q < quads.length; q += 4) {
    const a = quads[q] * 3, b = quads[q + 1] * 3, c = quads[q + 2] * 3, d = quads[q + 3] * 3;
    const ux = P[c] - P[a], uy = P[c + 1] - P[a + 1], uz = P[c + 2] - P[a + 2], vx = P[d] - P[b], vy = P[d + 1] - P[b + 1], vz = P[d + 2] - P[b + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const i of [a, b, c, d]) { n[i] += nx; n[i + 1] += ny; n[i + 2] += nz; }
  }
  for (let i = 0; i < n.length; i += 3) { const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1; n[i] /= l; n[i + 1] /= l; n[i + 2] /= l; }
  return n;
}

// Armour for the MakeHuman body: plates are offset copies of the body surface, cut by the joint
// they follow (gaps at the joints), so they fit and bend with the figure.
function armorMH(fig, style) {
  const { root, joints, mesh, mat, bindQ } = fig;
  const med = style !== 'scifi';
  const g = mesh.geometry, P = g.attributes.position.array, N = g.attributes.normal.array, si = g.attributes.skinIndex.array, sw = g.attributes.skinWeight.array, idx = g.index.array;
  const names = mesh.userData.boneNames, nv = P.length / 3;
  const dom = (vi) => { let b = 0, w = -1; for (let k = 0; k < 4; k++) if (sw[vi * 4 + k] > w) { w = sw[vi * 4 + k]; b = si[vi * 4 + k]; } return names[b]; };
  const domW = (vi) => { let w = 0; for (let k = 0; k < 4; k++) w = Math.max(w, sw[vi * 4 + k]); return w; };
  // which joints get plates, and how thick (metres)
  const plate = (n) => {
    if (/^(chest|spine)$/.test(n)) return 0.016;
    if (n === 'pelvis') return 0.02;
    if (/^(shoulder|elbow|hip|knee)[LR]$/.test(n)) return 0.011;
    if (/^(foot|toe)[LR]$/.test(n)) return 0.008;
    if (/^hand[LR]$|^(thumb|index|middle|ring|pinky)/.test(n)) return med ? 0.004 : 0.003;
    if (n === 'head') return 0.03;
    if (/^clav/.test(n)) return 0.02;
    return 0;
  };
  const keep = new Uint8Array(nv), off = new Float32Array(nv), body = mesh.userData.eyeStart || nv; // no plates on the eyeballs
  for (let i = 0; i < body; i++) { const n = dom(i), t = plate(n); if (t && domW(i) > (n === 'head' ? 0.55 : 0.62)) { keep[i] = 1; off[i] = t; } }
  const Q = new Float32Array(P);
  for (let i = 0; i < nv; i++) if (keep[i]) { Q[i * 3] += N[i * 3] * off[i]; Q[i * 3 + 1] += N[i * 3 + 1] * off[i]; Q[i * 3 + 2] += N[i * 3 + 2] * off[i]; }
  // helmet: a smooth egg around the head (no nose, lips or ears showing through)
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const helm = (i) => keep[i] && dom(i) === 'head';
  for (let i = 0; i < nv; i++) if (helm(i)) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], P[i * 3 + k]); hi[k] = Math.max(hi[k], P[i * 3 + k]); }
  const hc = lo.map((v, k) => (v + hi[k]) / 2), hr = lo.map((v, k) => (hi[k] - v) / 2 + 0.012);
  for (let i = 0; i < nv; i++) if (helm(i)) {
    const d = [0, 1, 2].map((k) => (P[i * 3 + k] - hc[k]) / hr[k]), l = Math.hypot(...d) || 1;
    for (let k = 0; k < 3; k++) Q[i * 3 + k] = hc[k] + d[k] / l * hr[k];
  }
  const tri = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    if (!(keep[a] && keep[b] && keep[c])) continue;
    if (dom(a) !== dom(b) || dom(b) !== dom(c)) continue; // gaps between plates at the joints
    tri.push(a, b, c);
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.BufferAttribute(Q, 3));
  geo.setAttribute('skinIndex', g.attributes.skinIndex);
  geo.setAttribute('skinWeight', g.attributes.skinWeight);
  geo.setIndex(new T.BufferAttribute(new Uint32Array(tri), 1));
  geo.computeVertexNormals();
  const am = med ? stdMat('#9ea4ab', { metalness: 0.55, roughness: 0.32, side: T.DoubleSide }) : stdMat('#e9ebef', { metalness: 0.08, roughness: 0.38, side: T.DoubleSide });
  for (const [n, q] of Object.entries(bindQ)) joints[n].quaternion.copy(q);
  root.updateMatrixWorld(true);
  const m = new T.SkinnedMesh(geo, am); root.add(m); root.updateMatrixWorld(true); m.bind(mesh.skeleton, mesh.bindMatrix); m.frustumCulled = false; m.name = 'armor'; m.raycast = () => {}; // taps go to the body underneath
  for (const n of Object.keys(bindQ)) joints[n].quaternion.identity();
  root.updateMatrixWorld(true);
  mat.color.set(med ? '#5d5953' : '#2b2e35');
  return m;
}

// ───────── auto-rig: make an unrigged human model posable ─────────
// For a standing figure (T- or A-pose, facing +Z or -Z): landmarks come from the mesh itself
// (height, where the hands and feet are, the body's centre line), a Mixamo-named skeleton is
// placed on them, and every vertex is skinned to its nearest bones (arms never mix with legs,
// left never with right). rigImported then poses it like any rigged model.
const GLUTE = { w: 1, x: 0.025, up: 0.11, dn: 0.02, turn: 0.55, tuck: 0.2, tw: 0.35, t0: 0, t1: 0.09 };
export function autoRigHumanoid(node, opt = {}) {
  node.updateMatrixWorld(true);
  const inv = new T.Matrix4().copy(node.matrixWorld).invert();
  const meshes = [];
  node.traverse((o) => { if (o.isMesh && (opt.landmarksOnly || !o.isSkinnedMesh) && o.geometry && o.geometry.attributes.position) meshes.push(o); });
  if (!meshes.length) return false;
  // all vertices in the node's space
  const parts = meshes.map((m) => { const g = m.geometry.index ? m.geometry : m.geometry; const mw = new T.Matrix4().multiplyMatrices(inv, m.matrixWorld); const p = g.attributes.position; const a = new Float32Array(p.count * 3); const v = new T.Vector3(); for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(mw); a[i * 3] = v.x; a[i * 3 + 1] = v.y; a[i * 3 + 2] = v.z; } return { m, mw, a }; });
  let minY = Infinity, maxY = -Infinity, sx = 0, sz = 0, n = 0;
  for (const { a } of parts) for (let i = 0; i < a.length; i += 3) { minY = Math.min(minY, a[i + 1]); maxY = Math.max(maxY, a[i + 1]); sx += a[i]; sz += a[i + 2]; n++; }
  const H0 = maxY - minY; if (!(H0 > 0)) return false;
  const cx = sx / n;
  // a person modelled facing sideways or away is turned to face +Z first (the rig assumes it):
  // across the hips a body is wider than it is deep, and the toes point the way it faces
  if (!opt.landmarksOnly && !opt.faced) {
    const band = (lo, hi) => { const xs = [], zs = []; for (const { a } of parts) for (let i = 0; i < a.length; i += 3) { const f = (a[i + 1] - minY) / H0; if (f >= lo && f <= hi) { xs.push(a[i]); zs.push(a[i + 2]); } } return { xs, zs }; };
    const pct = (arr, c, q) => { const d = arr.map((v) => Math.abs(v - c)).sort((x, y) => x - y); return d[Math.floor(d.length * q)] || 0; };
    const mean = (arr) => arr.reduce((t, v) => t + v, 0) / (arr.length || 1);
    const hb = band(0.38, 0.58);
    let ang = 0;
    if (hb.xs.length > 50) { const ex = pct(hb.xs, mean(hb.xs), 0.9), ez = pct(hb.zs, mean(hb.zs), 0.9); if (ez > ex * 1.25) ang = Math.PI / 2; }
    const turnZ = (x, z) => -x * Math.sin(ang) + z * Math.cos(ang);
    // the foot reaches much further in front of the ankle (toes) than behind it (heel)
    const soles = band(0, 0.04), ankles = band(0.08, 0.12);
    if (soles.xs.length > 10 && ankles.xs.length > 10) {
      const az = mean(ankles.xs.map((x, i) => turnZ(x, ankles.zs[i]))), dz = soles.xs.map((x, i) => turnZ(x, soles.zs[i]) - az).sort((p2, q2) => p2 - q2);
      const ahead = dz[Math.floor(dz.length * 0.97)], behind = -dz[Math.floor(dz.length * 0.03)];
      if (behind > ahead * 1.1) ang += Math.PI;
    }
    if (ang) {
      const inner = node.children[0] || node, Yax = new T.Vector3(0, 1, 0);
      inner.quaternion.premultiply(new T.Quaternion().setFromAxisAngle(Yax, ang)); inner.position.applyAxisAngle(Yax, ang); node.updateMatrixWorld(true);
      return autoRigHumanoid(node, { ...opt, faced: true });
    }
  }
  // shoulders: scanning down from the top, where the body suddenly gets wide (head / neck →
  // shoulders or outstretched arms). Proportions are measured from there, so a model without
  // a head (or with a hat) still gets its joints in the right places
  const SL = 120, wid = new Float32Array(SL);
  for (const { a } of parts) for (let i = 0; i < a.length; i += 3) { const k = Math.min(SL - 1, Math.floor((a[i + 1] - minY) / H0 * SL)); wid[k] = Math.max(wid[k], Math.abs(a[i] - cx)); }
  let topW = 0; for (let k = SL - 1; k >= SL - 4; k--) topW = Math.max(topW, wid[k]);
  let shK = -1;
  for (let k = SL - 2; k > SL * 0.55; k--) if (wid[k] > Math.max(topW * 1.7, H0 * 0.07)) { shK = k; break; }
  const shoulderY = shK > 0 ? minY + (shK + 0.5) / SL * H0 : minY + 0.81 * H0;
  const H = Math.max(H0 * 0.85, (shoulderY - minY) / 0.81);
  const Y = (f) => minY + f * H;
  // facing: the toes stick out in front of the heels (more vertices ahead of the ankle centre)
  let zFront = 0, zBack = 0, zc = 0, nz = 0;
  for (const { a } of parts) for (let i = 0; i < a.length; i += 3) if (a[i + 1] < Y(0.04)) { zc += a[i + 2]; nz++; }
  zc = nz ? zc / nz : sz / n;
  for (const { a } of parts) for (let i = 0; i < a.length; i += 3) if (a[i + 1] < Y(0.04)) { if (a[i + 2] > zc) zFront += a[i + 2] - zc; else zBack += zc - a[i + 2]; }
  const flip = zBack > zFront * 1.15; // facing -Z: mirror the landmark z / left-right
  const L = flip ? -1 : 1; // the figure's left is +X when it faces +Z
  // body centre (x, z) in a height band, from vertices near the middle
  const centre = (y0, y1, wx) => { let x = 0, z = 0, k = 0; for (const { a } of parts) for (let i = 0; i < a.length; i += 3) { const y = a[i + 1]; if (y >= y0 && y <= y1 && Math.abs(a[i] - cx) < wx) { x += a[i]; z += a[i + 2]; k++; } } return k ? [x / k, z / k] : [cx, zc]; };
  const torso = (f) => { const [x, z] = centre(Y(f - 0.03), Y(f + 0.03), H * 0.09); return [x, Y(f), z]; };
  // hair (and anything else hanging from the head): the surface has to be followed up over the
  // head to reach it from the chest, so it is much farther away along the skin than in a straight
  // line. Arms (even resting on the hips) are not. Hair is kept out of finding the arms, and goes
  // with the head
  const detached = parts.map(({ a }) => new Uint8Array(a.length / 3));
  try {
    const key = new Map(), gid = parts.map(({ a }) => { const out = new Int32Array(a.length / 3); for (let i = 0; i < out.length; i++) { const k = Math.round(a[i * 3] / H * 3000) + ',' + Math.round(a[i * 3 + 1] / H * 3000) + ',' + Math.round(a[i * 3 + 2] / H * 3000); let v = key.get(k); if (v === undefined) { v = key.size; key.set(k, v); } out[i] = v; } return out; });
    const NG = key.size, px = new Float64Array(NG * 3);
    parts.forEach(({ a }, pi) => { const g = gid[pi]; for (let i = 0; i < g.length; i++) { px[g[i] * 3] = a[i * 3]; px[g[i] * 3 + 1] = a[i * 3 + 1]; px[g[i] * 3 + 2] = a[i * 3 + 2]; } });
    const nb = Array.from({ length: NG }, () => []);
    parts.forEach(({ m }, pi) => { const g = gid[pi], ix = m.geometry.index ? m.geometry.index.array : null, T3 = ix ? ix.length : g.length; for (let t = 0; t + 2 < T3; t += 3) { const p0 = g[ix ? ix[t] : t], p1 = g[ix ? ix[t + 1] : t + 1], p2 = g[ix ? ix[t + 2] : t + 2]; nb[p0].push(p1, p2); nb[p1].push(p0, p2); nb[p2].push(p0, p1); } });
    // from the middle of the chest, front and back
    const zc0 = centre(Y(0.6), Y(0.75), H * 0.05)[1];
    const dist = new Float64Array(NG).fill(Infinity), heap = [];
    const push = (d0, v) => { heap.push([d0, v]); let i = heap.length - 1; while (i > 0) { const pa = (i - 1) >> 1; if (heap[pa][0] <= heap[i][0]) break; [heap[pa], heap[i]] = [heap[i], heap[pa]]; i = pa; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let m2 = i; if (l < heap.length && heap[l][0] < heap[m2][0]) m2 = l; if (r < heap.length && heap[r][0] < heap[m2][0]) m2 = r; if (m2 === i) break; [heap[m2], heap[i]] = [heap[i], heap[m2]]; i = m2; } } return top; };
    for (let v = 0; v < NG; v++) { const y = px[v * 3 + 1]; if (y > Y(0.6) && y < Y(0.75) && Math.abs(px[v * 3] - cx) < H * 0.05) { dist[v] = 0; push(0, v); } }
    while (heap.length) {
      const [d0, v] = pop(); if (d0 > dist[v]) continue;
      for (const n2 of nb[v]) { const dd = d0 + Math.hypot(px[n2 * 3] - px[v * 3], px[n2 * 3 + 1] - px[v * 3 + 1], px[n2 * 3 + 2] - px[v * 3 + 2]); if (dd < dist[n2]) { dist[n2] = dd; push(dd, n2); } }
    }
    let nDet = 0;
    parts.forEach(({ a }, pi) => { const g = gid[pi]; for (let i = 0; i < g.length; i++) {
      const x = a[i * 3], y = a[i * 3 + 1], z = a[i * 3 + 2]; if (y < Y(0.35)) continue;
      const dy = y > Y(0.75) ? y - Y(0.75) : y < Y(0.6) ? Y(0.6) - y : 0, straight = Math.hypot(x - cx, dy, z - zc0);
      const along = dist[g[i]];
      if (along > H * 0.15 && (along === Infinity || along > straight * 2.2 + H * 0.05)) { detached[pi][i] = 1; nDet++; }
    } });
    if (nDet > n * 0.4) for (const dm of detached) dm.fill(0); // something odd (a model in pieces): don't trust it
  } catch (e) { console.warn('auto-rig hair', e); }
  // hands: the vertex farthest out on each side above the hips
  const tip = (s) => { let best = null, bx = -Infinity; for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) { if (a[i + 1] < Y(0.3) || detached[pi][i / 3]) continue; const d = s * L * (a[i] - cx); if (d > bx) { bx = d; best = [a[i], a[i + 1], a[i + 2]]; } } return best; };
  const foot = (s) => { let x = 0, z = 0, k = 0; for (const { a } of parts) for (let i = 0; i < a.length; i += 3) if (a[i + 1] < Y(0.06) && s * L * (a[i] - cx) > 0) { x += a[i]; z += a[i + 2]; k++; } return k ? [x / k, z / k] : [cx + s * L * H * 0.06, zc]; };
  const J = {};
  J.pelvis = torso(0.53); J.spine = torso(0.6); J.chest = torso(0.7); J.neck = torso(0.84); J.head = torso(0.875);
  J.headTop = [J.head[0], Math.max(maxY, Y(1)), J.head[2]];
  const lerp = (p, q, t) => p.map((x, i) => x + (q[i] - x) * t);
  const torsoGuess = H * 0.06;
  for (const [s, S] of [[1, 'L'], [-1, 'R']]) {
    const sh = [J.chest[0] + s * L * H * 0.1, Y(0.81), J.chest[2]];
    const t = tip(s);
    J['clav' + S] = [J.chest[0] + s * L * H * 0.025, Y(0.8), J.chest[2]];
    J['shoulder' + S] = sh;
    let reach = t && Math.abs(t[0] - sh[0]) > H * 0.12 ? t : [sh[0] + s * L * H * 0.08, Y(0.42), sh[2]];
    // arms hanging down beside wide hips: the farthest point out can be a hip, not a hand. The
    // upper arm (outermost between armpit and waist) shows the arm's real direction; when the
    // farthest point is off that line, the hand goes where that line leads, one arm's length on
    if (reach[1] < sh[1] - H * 0.2) {
      const upper = (f) => {
        let ox = -Infinity; for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) { if (Math.abs(a[i + 1] - Y(f)) > H * 0.012 || detached[pi][i / 3]) continue; ox = Math.max(ox, s * L * (a[i] - cx)); }
        if (!isFinite(ox)) return null;
        // the arm's middle: a little in from its outer edge (its inner side may touch the body)
        let z = 0, k = 0; for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) { if (Math.abs(a[i + 1] - Y(f)) > H * 0.012 || s * L * (a[i] - cx) < ox - H * 0.02 || detached[pi][i / 3]) continue; z += a[i + 2]; k++; }
        return k ? [cx + s * L * (ox - H * 0.028), Y(f), z / k] : null;
      };
      const u1 = upper(0.72), u2 = upper(0.62);
      if (u1 && u2) {
        // front-to-back the arm stays in line with the shoulder (a bust or a belly beside it would pull it forward)
        const d = new T.Vector3(u2[0] - u1[0], u2[1] - u1[1], 0).normalize(), r = new T.Vector3(reach[0] - sh[0], reach[1] - sh[1], reach[2] - sh[2]);
        if (d.y < -0.6 && r.clone().normalize().dot(d) < Math.cos(12 * Math.PI / 180)) {
          const start = new T.Vector3(u1[0], u1[1], sh[2]).addScaledVector(d, -(u1[1] - sh[1]) / d.y);
          reach = start.addScaledVector(d, H * 0.44).toArray();
          J['shoulder' + S] = [sh[0], sh[1], sh[2]];
        }
      }
    }
    // arms held out (T- / A-pose): the shoulder pivot goes in the middle of the top of the arm,
    // right above the armpit, so the shoulder cap goes with the arm instead of staying on the chest
    const hz = Math.abs(reach[0] - sh[0]);
    if (!(opt.armHints && opt.armHints['elbow' + S]) && hz > H * 0.12 && Math.abs(reach[1] - sh[1]) < hz * 0.6) {
      const inWin = (x0, w, fn) => { for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) if (Math.abs(a[i] - x0) < w && !detached[pi][i / 3]) fn(a, i); };
      const probe = (x0) => { let lo = Infinity, hi = -Infinity, z = 0, k = 0; const yc = sh[1] + (reach[1] - sh[1]) * ((x0 - sh[0]) / (reach[0] - sh[0])); inWin(x0, H * 0.006, (a, i) => { if (Math.abs(a[i + 1] - yc) > H * 0.08) return; lo = Math.min(lo, a[i + 1]); hi = Math.max(hi, a[i + 1]); z += a[i + 2]; k++; }); return k > 4 ? { lo, hi, z: z / k } : null; };
      const out = probe(sh[0] + s * L * H * 0.1);
      if (out) {
        // the torso's side just under the arm
        const yb = out.lo - H * 0.03; let xe = 0;
        for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) { if (Math.abs(a[i + 1] - yb) > H * 0.006 || detached[pi][i / 3]) continue; const d = s * L * (a[i] - cx); if (d > 0 && d < H * 0.16) xe = Math.max(xe, d); }
        if (xe > H * 0.05) {
          const x0 = cx + s * L * (xe + H * 0.01), pr = probe(x0);
          if (pr && pr.hi - pr.lo < H * 0.12) { const P = [x0, (pr.lo + pr.hi) / 2, pr.z]; if (Math.hypot(P[0] - sh[0], P[1] - sh[1]) < H * 0.08) { J['shoulder' + S] = P; sh[0] = P[0]; sh[1] = P[1]; sh[2] = P[2]; } }
        }
      }
    }
    J['elbow' + S] = lerp(sh, reach, 0.44);
    J['hand' + S] = lerp(sh, reach, 0.83);
    J['handTip' + S] = reach;
    // where the user tapped the elbow and wrist (Fix the arms)
    const hE = opt.armHints && opt.armHints['elbow' + S], hW = opt.armHints && opt.armHints['hand' + S];
    if (hE) J['elbow' + S] = hE.slice();
    if (hW) { J['hand' + S] = hW.slice(); const from = J['elbow' + S]; J['handTip' + S] = hW.map((v, i) => v + (v - from[i]) * 0.35); }
    // front to back the bones go through the middle of the arm itself (arms that hang a little
    // behind or in front of the body would otherwise give their skin to the hips and thighs)
    if (!hE && !hW) {
      const across = (p) => { let z = 0, k = 0; for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) { if (Math.abs(a[i + 1] - p[1]) > H * 0.012 || Math.abs(a[i] - p[0]) > H * 0.03 || detached[pi][i / 3]) continue; z += a[i + 2]; k++; } return k >= 6 ? z / k : null; };
      const ze = across(J['elbow' + S]), zh = across(J['hand' + S]);
      if (ze != null) {
        const dz = ze - J['elbow' + S][2]; J['elbow' + S] = [J['elbow' + S][0], J['elbow' + S][1], ze];
        J['shoulder' + S] = [J['shoulder' + S][0], J['shoulder' + S][1], J['shoulder' + S][2] + dz * 0.6];
      }
      // a hanging arm: the shoulder pivot sits on the arm's own line (through the middle of the
      // upper arm and the elbow), up at shoulder height — inside the top of the arm, so raising
      // it lifts the whole shoulder cap instead of leaving it behind on the chest
      const e0 = J['elbow' + S], s0 = J['shoulder' + S];
      if (e0[1] < s0[1] - H * 0.1) {
        const m0 = lerp(s0, e0, 0.45);
        let x = 0, z = 0, k = 0;
        for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) { if (Math.abs(a[i + 1] - m0[1]) > H * 0.01 || Math.abs(a[i] - m0[0]) > H * 0.035 || s * L * (a[i] - cx) < torsoGuess || detached[pi][i / 3]) continue; x += a[i]; z += a[i + 2]; k++; }
        if (k >= 6) {
          const M = [x / k, m0[1], z / k], d = [M[0] - e0[0], M[1] - e0[1], M[2] - e0[2]];
          const ty = s0[1] - H * 0.015, t = (ty - e0[1]) / (d[1] || 1e-9);
          const P = [e0[0] + d[0] * t, ty, e0[2] + d[2] * t];
          // only a modest move (a bad reading must not throw the shoulder off the body)
          if (Math.hypot(P[0] - s0[0], P[2] - s0[2]) < H * 0.06) J['shoulder' + S] = P;
        }
      }
      if (zh != null) { const dz = zh - J['hand' + S][2]; J['hand' + S] = [J['hand' + S][0], J['hand' + S][1], zh]; J['handTip' + S] = [J['handTip' + S][0], J['handTip' + S][1], J['handTip' + S][2] + dz]; }
    }
    const [fx, fz] = foot(s);
    J['hip' + S] = [J.pelvis[0] + s * L * H * 0.055, Y(0.5), J.pelvis[2]];
    J['foot' + S] = [fx, Y(0.045), fz - L * 0 ];
    J['knee' + S] = lerp(J['hip' + S], J['foot' + S], 0.5);
    J['toe' + S] = [fx, Y(0.012), fz + (flip ? -1 : 1) * H * 0.06];
    J['toeTip' + S] = [fx, Y(0.01), fz + (flip ? -1 : 1) * H * 0.1];
  }
  // a model made of separate, named body parts (a jointed mannequin, a base mesh split into
  // "forearm", "shin", "hand" …): the joints are where those parts meet, and each part moves with
  // its own bone as one solid piece — far better than guessing from the body's proportions
  const fixedBone = parts.map(() => null);
  // shoulder-cap pieces (deltoids, ball caps) of jointed models: per vertex its side ('L' / 'R')
  const capV = parts.map(() => null);
  // the neck piece of jointed models often carries the trapezius too: per vertex 1 = neck piece
  const neckV = parts.map(() => null);
  // torso pieces (chest, abs, hips): per vertex 1
  const torsoV = parts.map(() => null);
  const buttV = parts.map(() => null), pelvC = []; // buttock pieces
  // finger pieces: per vertex its finger ('indexL'…), and each finger's axis (joints fitted along it)
  const fingV = parts.map(() => null), fingInfo = {};
  try {
    const PIECE = { head: 'head', jaw: 'head', eye: 'head', eyes: 'head', ear: 'head', ears: 'head', skull: 'head', face: 'head', neck: 'neck', chest: 'chest', breasts: 'chest', breast: 'chest', torso: 'chest', ribs: 'chest', clavicle: 'clav', clavicles: 'clav', abs: 'spine', belly: 'spine', stomach: 'spine', waist: 'spine', hips: 'pelvis', pelvis: 'pelvis', glutes: 'pelvis', butt: 'pelvis', thigh: 'hip', thighs: 'hip', upperleg: 'hip', shin: 'knee', shins: 'knee', calf: 'knee', lowerleg: 'knee', ankle: 'foot', heel: 'foot', foot: 'foot', feet: 'foot', toes: 'foot', shoulder: 'shoulder', deltoid: 'shoulder', arm: 'shoulder', upperarm: 'shoulder', forearm: 'elbow', lowerarm: 'elbow', hand: 'hand', hands: 'hand', palm: 'hand', thumb: 'hand', index: 'hand', middle: 'hand', ring: 'hand', pinky: 'hand', finger: 'hand', fingers: 'hand' };
    const clean = (t) => t.toLowerCase().replace(/[_.\- ]?\d+$/, '').replace(/^(left|right|l|r)[_.\- ]|[_.\- ](left|right|l|r)$/, '').replace(/[_.\- ]/g, '');
    // a model whose parts have no names: the manifest names them ("a/b": its pieces from the top down)
    const nameOf = (o) => { if (opt.parts) { for (let x = o; x && x !== node; x = x.parent) if (opt.parts[x.name]) return opt.parts[x.name].split('/').map(clean); return null; } for (let x = o; x && x !== node; x = x.parent) { const k = (x.name || '').toLowerCase().replace(/[_.\- ]?\d+$/, '').replace(/^(left|right|l|r)[_.\- ]|[_.\- ](left|right|l|r)$/, '').replace(/[_.\- ]/g, ''); if (PIECE[k]) return [k]; } return null; };
    const SIDED = /^(clav|shoulder|elbow|hand|hip|knee|foot)$/;
    const groups = new Map(); let named = 0;
    for (const [pi, { m, a }] of parts.entries()) {
      const nms = nameOf(m); if (!nms || !nms.every((k) => PIECE[k])) continue;
      const cnt = a.length / 3, key = new Map(), gid = new Int32Array(cnt);
      for (let i = 0; i < cnt; i++) { const k = Math.round(a[i * 3] / H * 3000) + ',' + Math.round(a[i * 3 + 1] / H * 3000) + ',' + Math.round(a[i * 3 + 2] / H * 3000); let v = key.get(k); if (v === undefined) { v = key.size; key.set(k, v); } gid[i] = v; }
      const up = new Int32Array(key.size).map((_, i) => i), find = (x) => { while (up[x] !== x) x = up[x] = up[up[x]]; return x; };
      const ix = m.geometry.index ? m.geometry.index.array : null, nT = ix ? ix.length : cnt;
      for (let t = 0; t + 2 < nT; t += 3) { const p0 = find(gid[ix ? ix[t] : t]), p1 = find(gid[ix ? ix[t + 1] : t + 1]), p2 = find(gid[ix ? ix[t + 2] : t + 2]); up[p1] = p0; up[find(p2)] = p0; }
      const comps = new Map();
      for (let i = 0; i < cnt; i++) { const r = find(gid[i]); let c = comps.get(r); if (!c) comps.set(r, c = { vs: [], x: 0, y: 0 }); c.vs.push(i); c.x += a[i * 3]; c.y += a[i * 3 + 1]; }
      const fb = fixedBone[pi] = new Array(cnt).fill(null);
      const order = [...comps.values()].sort((p, q) => q.y / q.vs.length - p.y / p.vs.length);
      for (const [ci, c] of order.entries()) {
        const nm = nms[Math.min(ci, nms.length - 1)], base = PIECE[nm], off = L * (c.x / c.vs.length - cx);
        const side = off > H * 0.015 ? 'L' : off < -H * 0.015 ? 'R' : '';
        if (SIDED.test(base) && !side) continue;
        const bone = SIDED.test(base) ? base + side : base, gk = nm + (SIDED.test(base) ? side : '');
        let g = groups.get(gk); if (!g) groups.set(gk, g = []);
        for (const i of c.vs) { fb[i] = bone; g.push(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]); named++; }
        if (/^(thumb|index|middle|ring|pinky)$/.test(nm) && side) { const fv = fingV[pi] ||= new Array(cnt).fill(''); for (const i of c.vs) fv[i] = nm + side; }
        if (bone === 'neck') { const nv = neckV[pi] ||= new Uint8Array(cnt); for (const i of c.vs) nv[i] = 1; }
        if (bone === 'chest' || bone === 'spine' || bone === 'pelvis') { const tv = torsoV[pi] ||= new Uint8Array(cnt); for (const i of c.vs) tv[i] = 1; }
        if (bone === 'pelvis') pelvC.push([pi, cnt, c.vs, c.vs.reduce((t, i) => t + a[i * 3 + 2], 0) / c.vs.length]);
        if (/^(shoulder|deltoid|clavicle|clavicles)$/.test(nm) && side) { const cv = capV[pi] ||= new Array(cnt).fill(''); for (const i of c.vs) cv[i] = (/^clav/.test(nm) ? 'c' : '') + side; }
      }
    }
    const has = (k) => groups.has(k) && groups.get(k).length >= 9;
    const ok = ['L', 'R'].every((S) => has('forearm' + S) && has('hand' + S) && has('thigh' + S) && has('shin' + S)) && named > n * 0.7;
    if (!ok) { fixedBone.fill(null); capV.fill(null); neckV.fill(null); torsoV.fill(null); }
    else {
      const merged = (...ks) => { const out = []; for (const k of ks) if (groups.has(k)) out.push(...groups.get(k)); return out; };
      const sample = (arr, mx) => { const k = arr.length / 3, st = Math.max(1, Math.floor(k / mx)), o = []; for (let i = 0; i < k; i += st) o.push([arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]]); return o; };
      const mid = (arr) => { const o = [0, 0, 0], k = arr.length / 3; for (let i = 0; i < arr.length; i++) o[i % 3] += arr[i] / k; return o; };
      // where two parts meet: the middle of the band where they are closest
      const meet = (A, B) => {
        if (!A.length || !B.length) return null;
        const a2 = sample(A, 700), b2 = sample(B, 700), dA = a2.map((p) => { let d = Infinity; for (const q of b2) d = Math.min(d, (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2); return Math.sqrt(d); });
        const dmin = Math.min(...dA), lim = dmin + H * 0.012, o = [0, 0, 0]; let k = 0;
        a2.forEach((p, i) => { if (dA[i] <= lim) { o[0] += p[0]; o[1] += p[1]; o[2] += p[2]; k++; } });
        return dmin < H * 0.06 && k ? o.map((v) => v / k) : null;
      };
      const set = (j, p) => { if (p) J[j] = p; };
      set('spine', meet(merged('abs'), merged('hips', 'glutes')));
      set('chest', meet(merged('chest', 'breasts'), merged('abs')));
      set('neck', meet(merged('neck'), merged('chest', 'clavicle')));
      set('head', meet(merged('head', 'jaw'), merged('neck')));
      if (has('hips')) { const c = mid(merged('hips')); J.pelvis = [c[0], c[1], c[2]]; }
      for (const S of ['L', 'R']) {
        const hint = (k) => opt.armHints && opt.armHints[k + S];
        if (has('shoulder' + S)) J['shoulder' + S] = mid(groups.get('shoulder' + S));
        else set('shoulder' + S, meet(merged('arm' + S), merged('chest', 'clavicle' + S)));
        if (!hint('elbow')) set('elbow' + S, meet(merged('arm' + S, 'upperarm' + S), merged('forearm' + S, 'lowerarm' + S)));
        if (!hint('hand')) set('hand' + S, meet(merged('forearm' + S, 'lowerarm' + S), merged('hand' + S, 'palm' + S)));
        { const w = J['hand' + S], hs = merged('hand' + S, 'middle' + S, 'index' + S, 'ring' + S, 'pinky' + S); let far = null, fd = -1; for (let i = 0; i < hs.length; i += 3) { const d = (hs[i] - w[0]) ** 2 + (hs[i + 1] - w[1]) ** 2 + (hs[i + 2] - w[2]) ** 2; if (d > fd) { fd = d; far = [hs[i], hs[i + 1], hs[i + 2]]; } } if (far) J['handTip' + S] = far; }
        // fingers modelled as their own pieces (thumb / index / middle / ring / pinky): three joints
        // each along the piece, so hand poses (Clip Studio's included) bend them
        if (['thumb', 'index', 'middle', 'ring', 'pinky'].every((f) => has(f + S)) && J['hand' + S]) {
          // some models name their fingers in the wrong order: the index is the one next to the thumb,
          // the others follow across the hand (wrong names twisted the whole palm round)
          const four = ['index', 'middle', 'ring', 'pinky'], mids = Object.fromEntries(['thumb', ...four].map((f) => [f, new T.Vector3(...mid(groups.get(f + S)))]));
          let across = null; for (const a of four) for (const b of four) { const d = mids[b].clone().sub(mids[a]); if (!across || d.length() > across.length()) across = d; }
          const c0 = four.reduce((v, f) => v.add(mids[f]), new T.Vector3()).multiplyScalar(0.25); across.normalize(); if (mids.thumb.clone().sub(c0).dot(across) > 0) across.negate();
          const order = [...four].sort((a, b) => mids[a].dot(across) - mids[b].dot(across));
          if (order.some((f, i) => f !== four[i])) {
            const old = order.map((f) => groups.get(f + S)), ren = Object.fromEntries(order.map((f, i) => [f + S, four[i] + S]));
            four.forEach((f, i) => groups.set(f + S, old[i])); for (const fv of fingV) if (fv) for (let i = 0; i < fv.length; i++) if (ren[fv[i]]) fv[i] = ren[fv[i]];
          }
          const W0 = new T.Vector3(...J['hand' + S]);
          for (const fn of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
            const arr = groups.get(fn + S), k = arr.length / 3, mu = mid(arr), C = [0, 0, 0, 0, 0, 0, 0, 0, 0];
            for (let i = 0; i < arr.length; i += 3) { const d = [arr[i] - mu[0], arr[i + 1] - mu[1], arr[i + 2] - mu[2]]; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r * 3 + c] += d[r] * d[c] / k; }
            let ax = new T.Vector3(1, 1, 1).normalize();
            for (let it = 0; it < 40; it++) ax = new T.Vector3(C[0] * ax.x + C[1] * ax.y + C[2] * ax.z, C[3] * ax.x + C[4] * ax.y + C[5] * ax.z, C[6] * ax.x + C[7] * ax.y + C[8] * ax.z).normalize();
            const M0 = new T.Vector3(...mu); let lo = Infinity, hi = -Infinity;
            for (let i = 0; i < arr.length; i += 3) { const t = (arr[i] - mu[0]) * ax.x + (arr[i + 1] - mu[1]) * ax.y + (arr[i + 2] - mu[2]) * ax.z; lo = Math.min(lo, t); hi = Math.max(hi, t); }
            // the end nearer the wrist is the knuckle
            if (M0.clone().addScaledVector(ax, hi).distanceTo(W0) < M0.clone().addScaledVector(ax, lo).distanceTo(W0)) { ax.negate(); [lo, hi] = [-hi, -lo]; }
            const len = hi - lo; if (!(len > H * 0.004)) continue;
            // a joint sits in the middle of the finger's cross-section at that point along it
            const at = (f) => { const t0 = lo + len * f, band = len * 0.07, o = [0, 0, 0]; let n = 0; for (let i = 0; i < arr.length; i += 3) { const t = (arr[i] - mu[0]) * ax.x + (arr[i + 1] - mu[1]) * ax.y + (arr[i + 2] - mu[2]) * ax.z; if (Math.abs(t - t0) <= band) { o[0] += arr[i]; o[1] += arr[i + 1]; o[2] += arr[i + 2]; n++; } } return n ? o.map((v) => v / n) : M0.clone().addScaledVector(ax, t0).toArray(); };
            const fr = fn === 'thumb' ? [0.08, 0.45, 0.74] : [0.06, 0.47, 0.75];
            fr.forEach((f, i) => { J[fn + S + (i + 1)] = at(f); });
            J[fn + S + 'Tip'] = M0.clone().addScaledVector(ax, hi).toArray();
            fingInfo[fn + S] = { o: new T.Vector3(...J[fn + S + '1']), ax, s2: new T.Vector3(...J[fn + S + '2']).sub(new T.Vector3(...J[fn + S + '1'])).dot(ax), s3: new T.Vector3(...J[fn + S + '3']).sub(new T.Vector3(...J[fn + S + '1'])).dot(ax), len };
          }
        }
        set('hip' + S, meet(merged('thigh' + S), merged('hips', 'glutes')));
        set('knee' + S, meet(merged('thigh' + S), merged('shin' + S)));
        if (has('ankle' + S)) J['foot' + S] = mid(groups.get('ankle' + S)); else set('foot' + S, meet(merged('shin' + S), merged('foot' + S)));
        const ft = merged('foot' + S, 'toes' + S);
        if (ft.length) { const f = J['foot' + S]; let far = null, fd = -1; for (let i = 0; i < ft.length; i += 3) { const d = (ft[i] - f[0]) ** 2 + (ft[i + 2] - f[2]) ** 2; if (d > fd) { fd = d; far = [ft[i], ft[i + 1], ft[i + 2]]; } } if (far) { J['toeTip' + S] = far; J['toe' + S] = lerp(f, far, 0.6).map((v, i) => i === 1 ? Math.min(v, f[1] - (f[1] - far[1]) * 0.6) : v); } }
      }
    }
    // the pieces of the pelvis that lie behind the hip joints and hang well below the hips' own piece:
    // full buttocks (flatter ones, laid on the hips, look right staying with them)
    if (ok && J.hipL && J.hipR && pelvC.length > 1) {
      const low = ([pi, , vs]) => vs.reduce((m, i) => Math.min(m, parts[pi].a[i * 3 + 1]), Infinity), zh = (J.hipL[2] + J.hipR[2]) / 2, back = pelvC.filter((c) => (zh - c[3]) * L > H * 0.004), rest = pelvC.filter((c) => !back.includes(c));
      const y0 = Math.min(...(rest.length ? rest : pelvC).map(low));
      for (const c of back) if (y0 - low(c) > H * 0.018) { const bv = buttV[c[0]] ||= new Uint8Array(c[1]); for (const i of c[2]) bv[i] = 1; }
    }
  } catch (e) { console.warn('auto-rig parts', e); fixedBone.fill(null); capV.fill(null); neckV.fill(null); torsoV.fill(null); }
  if (opt.landmarksOnly) return { J, L, H, cx, minY };
  // the jointed mannequin's spine: waist, mid-back and chest bend a third each. On models made of
  // body parts the three sit where the mannequin has them between the hips and the neck
  if (fixedBone.some(Boolean) && J.hipL && J.hipR) {
    const h0 = lerp(J.hipL, J.hipR, 0.5), up = J.neck[1] - h0[1], ys = [0.2, 0.47, 0.74].map((f) => h0[1] + up * f);
    // front to back: through the middle of the torso at that height
    const zAt = (y, z0) => { let lo = Infinity, hi = -Infinity; for (const [pi, { a }] of parts.entries()) { const tv = torsoV[pi]; if (!tv) continue; for (let i = 0; i < tv.length; i++) if (tv[i] && Math.abs(a[i * 3 + 1] - y) < H * 0.012 && Math.abs(a[i * 3] - cx) < H * 0.05) { lo = Math.min(lo, a[i * 3 + 2]); hi = Math.max(hi, a[i * 3 + 2]); } } return hi > lo ? lo + (hi - lo) * (L > 0 ? 0.42 : 0.58) : z0; };
    const x0 = h0[0]; J.spine = [x0, ys[0], zAt(ys[0], J.spine[2])]; J.mid = [x0, ys[1], zAt(ys[1], J.spine[2])]; J.chest = [x0, ys[2], zAt(ys[2], J.chest[2])];
  } else J.mid = lerp(J.spine, J.chest, 0.5);
  // skeleton (Mixamo names, so rigImported maps it)
  const SPEC = [['pelvis', 'Hips', null], ['spine', 'Spine', 'pelvis'], ['mid', 'TorsoMid', 'spine'], ['chest', 'Spine2', 'mid'], ['neck', 'Neck', 'chest'], ['head', 'Head', 'neck']];
  for (const [S, side] of [['L', 'Left'], ['R', 'Right']]) SPEC.push(['clav' + S, side + 'Shoulder', 'chest'], ['shoulder' + S, side + 'Arm', 'clav' + S], ['elbow' + S, side + 'ForeArm', 'shoulder' + S], ['hand' + S, side + 'Hand', 'elbow' + S],
    ['hip' + S, side + 'UpLeg', 'pelvis'], ['knee' + S, side + 'Leg', 'hip' + S], ['foot' + S, side + 'Foot', 'knee' + S], ['toe' + S, side + 'ToeBase', 'foot' + S]);
  for (const [S, side] of [['L', 'Left'], ['R', 'Right']]) for (const fn of ['thumb', 'index', 'middle', 'ring', 'pinky']) {
    if (!fingInfo[fn + S]) continue;
    for (let k = 1; k <= 3; k++) SPEC.push([fn + S + k, side + 'Hand' + fn[0].toUpperCase() + fn.slice(1) + k, k === 1 ? 'hand' + S : fn + S + (k - 1)]);
  }
  const bones = [], bi = {};
  for (const [k, name, par] of SPEC) {
    const b = new T.Bone(); b.name = name;
    const p = J[k], pp = par ? J[par] : [0, 0, 0];
    b.position.set(p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]);
    if (par) bones[bi[par]].add(b);
    bi[k] = bones.length; bones.push(b);
  }
  const TAIL = { pelvis: 'spine', spine: 'mid', mid: 'chest', chest: 'neck', neck: 'head', head: 'headTop' };
  for (const S of ['L', 'R']) Object.assign(TAIL, { ['clav' + S]: 'shoulder' + S, ['shoulder' + S]: 'elbow' + S, ['elbow' + S]: 'hand' + S, ['hand' + S]: 'handTip' + S, ['hip' + S]: 'knee' + S, ['knee' + S]: 'foot' + S, ['foot' + S]: 'toe' + S, ['toe' + S]: 'toeTip' + S });
  for (const fk of Object.keys(fingInfo)) for (let k = 1; k <= 3; k++) TAIL[fk + k] = k < 3 ? fk + (k + 1) : fk + 'Tip';
  const segs = SPEC.map(([k]) => ({ k, a: new T.Vector3(...J[k]), b: new T.Vector3(...J[TAIL[k]]), side: /L\d?$/.test(k) ? 'L' : /R\d?$/.test(k) ? 'R' : '', limb: /^(clav|shoulder|elbow|hand|thumb|index|middle|ring|pinky)/.test(k) ? 'arm' : /^(hip|knee|foot|toe)/.test(k) ? 'leg' : 'body' }));
  const parentOf = Object.fromEntries(SPEC.map(([k, , p]) => [k, p]));
  const near = (i, j) => { const a = segs[i].k, b = segs[j].k; return parentOf[a] === b || parentOf[b] === a || parentOf[a] === parentOf[b]; };
  const P = new T.Vector3(), ab = new T.Vector3(), ap = new T.Vector3();
  const dist = (s) => { ab.subVectors(s.b, s.a); ap.subVectors(P, s.a); const t = Math.max(0, Math.min(1, ap.dot(ab) / (ab.lengthSq() || 1))); return P.distanceTo(ab.multiplyScalar(t).add(s.a)); };
  // torso half-width: the median |x| of the vertices at chest and waist height that are within
  // the shoulders (arms hanging at the sides are farther out)
  const xs = [], R0arm = 0.04;
  const hinted = (k) => !!(opt.armHints && /^(shoulder|elbow|hand)[LR]$/.test(k) && opt.armHints['elbow' + k.slice(-1)]);
  for (const { a } of parts) for (let i = 0; i < a.length; i += 3) { const y = a[i + 1]; if (y > Y(0.6) && y < Y(0.72)) { const dx = Math.abs(a[i] - cx); if (dx < H * 0.14) xs.push(dx); } }
  xs.sort((p, q) => p - q);
  let torsoHalf = xs.length ? Math.min(H * 0.11, xs[Math.floor(xs.length * 0.9)] * 1.02) : H * 0.085;
  // arms hanging close beside the body: the torso ends at the gap between it and the arm (in a
  // slice across the chest / waist the points run out, then start again on the arm)
  {
    const edges = [];
    for (let k = 0; k < 6; k++) {
      const y0 = Y(0.6 + k * 0.02), BW = H * 0.004, NBk = Math.ceil(H * 0.16 / BW), hit = [new Uint8Array(NBk), new Uint8Array(NBk)];
      for (const [pi, { a }] of parts.entries()) for (let i = 0; i < a.length; i += 3) { if (Math.abs(a[i + 1] - y0) > H * 0.008 || detached[pi][i / 3]) continue; const d = a[i] - cx, b = Math.floor(Math.abs(d) / BW); if (b < NBk) hit[d > 0 ? 0 : 1][b] = 1; }
      for (const hs of hit) {
        let b = 0; while (b < NBk && !hs[b]) b++; // (a hollow middle)
        while (b < NBk && hs[b]) b++;
        const edge = b; let gap = 0; while (b < NBk && !hs[b]) { b++; gap++; }
        if (gap >= 2 && b < NBk && edge * BW > H * 0.04) edges.push(edge * BW);
      }
    }
    if (edges.length >= 4) { edges.sort((p, q) => p - q); torsoHalf = Math.min(torsoHalf, edges[Math.floor(edges.length / 2)] * 1.05); }
  }
  // arms tapped in by hand (Fix the arms): the torso stops short of them, so a hanging arm close
  // to the body (or behind hair) is the arm's, not the chest's
  if (opt.armHints) for (const S of ['L', 'R']) if (opt.armHints['elbow' + S]) {
    const e = J['elbow' + S], s0 = J['shoulder' + S];
    const inner = Math.min(Math.abs(e[0] - cx), Math.abs((e[0] + s0[0]) / 2 - cx)) - R0arm * H * 0.9;
    if (inner > H * 0.04) torsoHalf = Math.min(torsoHalf, inner);
  }
  // every bone is a capsule with its own thickness (the torso an ellipse: wide, less deep), and a
  // vertex belongs to the bone it is nearest to *in units of that thickness* — so the side of the
  // chest stays with the chest even when an arm hangs right next to it
  const zs = [];
  for (const { a } of parts) for (let i = 0; i < a.length; i += 3) { const y = a[i + 1]; if (y > Y(0.6) && y < Y(0.72) && Math.abs(a[i] - cx) < torsoHalf * 0.6) zs.push(Math.abs(a[i + 2] - J.chest[2])); }
  zs.sort((p, q) => p - q);
  const torsoDepth = zs.length ? Math.max(H * 0.045, Math.min(H * 0.11, zs[Math.floor(zs.length * 0.9)] * 1.02)) : H * 0.065;
  const R0 = { pelvis: 0, spine: 0, mid: 0, chest: 0, neck: 0.035, head: 0.075, clav: 0.04, shoulder: 0.04, elbow: 0.035, hand: 0.03, hip: 0.065, knee: 0.05, foot: 0.04, toe: 0.03 };
  const sst = (e0, e1, x) => { const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
  segs.forEach((sg, i) => {
    const base = sg.k.replace(/[LR]$/, '');
    sg.torso = ['pelvis', 'spine', 'mid', 'chest'].includes(base);
    sg.r = sg.torso ? torsoHalf : R0[base] * H; sg.rz = sg.torso ? torsoDepth : sg.r;
    sg.dir = sg.b.clone().sub(sg.a); sg.len = sg.dir.length() || 1e-6; sg.dir.divideScalar(sg.len);
    sg.par = parentOf[sg.k] ? segs.findIndex((x) => x.k === parentOf[sg.k]) : -1;
    sg.hinted = hinted(sg.k);
  });
  const cp = new T.Vector3();
  const ndist = (sg) => {
    ap.subVectors(P, sg.a); const t = Math.max(0, Math.min(sg.len, ap.dot(sg.dir)));
    cp.copy(sg.dir).multiplyScalar(t).add(sg.a);
    const dx = P.x - cp.x, dy = P.y - cp.y, dz = P.z - cp.z;
    return sg.torso ? Math.sqrt((dx / sg.r) ** 2 + (dy / sg.r) ** 2 + (dz / sg.rz) ** 2) : Math.sqrt(dx * dx + dy * dy + dz * dz) / sg.r;
  };
  let armCap = 0; // once the arms' real thickness is known: skin well away from an arm (a cape or a skirt beside it) isn't the arm's
  const nearest = (out) => {
    const side = L * (P.x - cx) > H * 0.02 ? 'L' : L * (P.x - cx) < -H * 0.02 ? 'R' : '';
    let best = 0, bd = Infinity;
    for (let i = 0; i < segs.length; i++) { let x = ndist(segs[i]); if (segs[i].side && side && segs[i].side !== side) x *= 4; if (segs[i].hinted && x > 2) x = 50 + x; if (segs[i].limb === 'arm' && armCap && x > armCap && !/^hand/.test(segs[i].k)) x = 20 + x; if (out) out[i] = x; if (x < bd) { bd = x; best = i; } }
    return best;
  };
  // the limbs' real thickness (armour, sleeves, a thin or heavy build): the usual distance of
  // the vertices each bone got on a first pass
  {
    const acc = segs.map(() => []);
    for (const { a } of parts) { const step = Math.max(1, Math.floor(a.length / 3 / 60000)); for (let i = 0; i < a.length; i += 3 * step) { P.set(a[i], a[i + 1], a[i + 2]); const bst = nearest(null); if (!segs[bst].torso) acc[bst].push(ndist(segs[bst]) * segs[bst].r); } }
    segs.forEach((sg, i) => { if (sg.torso || sg.hinted || acc[i].length < 12) return; acc[i].sort((p, q) => p - q); const med = acc[i][Math.floor(acc[i].length * 0.75)]; sg.r = sg.rz = Math.max(sg.r * 0.6, Math.min(sg.r * 1.8, med)); });
    // the arm's own thickness: its median distance (a cape or sleeve hanging by it reads farther out)
    segs.forEach((sg, i) => { if (sg.limb !== 'arm' || /^hand/.test(sg.k) || sg.hinted || acc[i].length < 12) return; const med = acc[i][Math.floor(acc[i].length * 0.5)]; sg.r = sg.rz = Math.max(sg.r * 0.6, Math.min(sg.r, med * 1.25)); });
    armCap = 2.2;
    // left and right alike
    for (const sg of segs) if (sg.side === 'L') { const o = segs.find((x) => x.k === sg.k.replace(/L$/, 'R')); if (o) { const m = (sg.r + o.r) / 2; sg.r = sg.rz = o.r = o.rz = m; } }
  }
  // shoulder caps of jointed models get a helper bone at the shoulder joint, which turns part of
  // the way with the arm (see rigImported's drive): the cap keeps its shape and stays over the arm
  const capIx = {};
  if (capV.some((c) => c && c.some((x) => x === 'L' || x === 'R'))) for (const S of ['L', 'R']) {
    const ci = SPEC.findIndex(([k]) => k === 'clav' + S); if (ci < 0 || !J['shoulder' + S]) continue;
    const b = new T.Bone(); b.name = 'xcap' + S;
    const p = J['shoulder' + S], pp = J['clav' + S];
    b.position.set(p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]);
    bones[ci].add(b); capIx[S] = bones.length; bones.push(b);
  }
  // and the buttocks one at each hip joint
  const buttIx = {};
  if (buttV.some(Boolean)) for (const S of ['L', 'R']) {
    const ci = SPEC.findIndex(([k]) => k === 'pelvis'), b = new T.Bone(), p = J['hip' + S], pp = J.pelvis; b.name = 'xbutt' + S;
    b.position.set(p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]);
    bones[ci].add(b); buttIx[S] = bones.length; bones.push(b);
  }
  const skeleton = new T.Skeleton(bones);
  // everything goes into one group placed first under the node (rigImported turns that child)
  const holder = new T.Group(); holder.name = 'autorig';
  holder.add(bones[0]);
  const headSeg = segs.findIndex((x) => x.k === 'head');
  const segIx = Object.fromEntries(segs.map((x, i) => [x.k, i]));
  for (const [pi, { m, a }] of parts.entries()) {
    const g = m.geometry.clone(), cnt = g.attributes.position.count;
    // geometry baked into the node's space (the skinned mesh sits at the node's origin)
    g.applyMatrix4(new T.Matrix4().multiplyMatrices(inv, m.matrixWorld));
    const NB = segs.length, W = new Float32Array(cnt * NB);
    const dn = new Float32Array(NB);
    for (let v = 0; v < cnt; v++) {
      P.set(a[v * 3], a[v * 3 + 1], a[v * 3 + 2]);
      if (detached[pi][v] && headSeg >= 0) { W[v * NB + headSeg] = 1; continue; } // hair: with the head
      if (fixedBone[pi] && fixedBone[pi][v] && segIx[fixedBone[pi][v]] >= 0) { W[v * NB + segIx[fixedBone[pi][v]]] = 1; continue; }
      const best = nearest(dn);
      // rigid on its own bone; shared with the bone across a joint only in a band around that joint
      const B = segs[best], zb = B.r;
      let rest = 1;
      for (let i = 0; i < NB; i++) {
        if (i === best) continue;
        const S = segs[i]; let s, z;
        if (B.par === i) { s = -(P.clone().sub(B.a).dot(B.dir)); z = Math.max(zb, S.r); }       // towards the parent: before this bone's start
        else if (S.par === best) { s = P.clone().sub(S.a).dot(S.dir); z = Math.max(zb, S.r); }  // towards a child: past the child's start
        else continue;
        z *= 1.1;
        const along = sst(-z, z, s), close = 1 - sst(1.05, 1.9, dn[i] / Math.max(1e-6, dn[best]));
        const w = along * close;
        if (w > 0.002) { W[v * NB + i] = w; rest *= 1 - w; }
      }
      W[v * NB + best] = Math.max(rest, 0.02);
    }
    // smooth the weights over the surface (shared positions count as one point, so UV seams
    // can't tear), then keep the four strongest
    const key = new Map(), grp = new Int32Array(cnt);
    for (let v = 0; v < cnt; v++) { const k = Math.round(a[v * 3] / H * 2000) + ',' + Math.round(a[v * 3 + 1] / H * 2000) + ',' + Math.round(a[v * 3 + 2] / H * 2000); let gi = key.get(k); if (gi === undefined) { gi = key.size; key.set(k, gi); } grp[v] = gi; }
    const G = key.size, GW = new Float32Array(G * NB), gc = new Float32Array(G);
    const norm = (arr, base) => { let t = 0; for (let i = 0; i < NB; i++) t += arr[base + i]; if (t > 0) for (let i = 0; i < NB; i++) arr[base + i] /= t; };
    for (let v = 0; v < cnt; v++) { norm(W, v * NB); for (let i = 0; i < NB; i++) GW[grp[v] * NB + i] += W[v * NB + i]; gc[grp[v]]++; }
    for (let gi = 0; gi < G; gi++) norm(GW, gi * NB);
    const idx = g.index ? g.index.array : null, tris = idx ? idx.length : cnt;
    const nbr = Array.from({ length: G }, () => new Set());
    for (let t = 0; t + 2 < tris; t += 3) { const p0 = grp[idx ? idx[t] : t], p1 = grp[idx ? idx[t + 1] : t + 1], p2 = grp[idx ? idx[t + 2] : t + 2]; nbr[p0].add(p1).add(p2); nbr[p1].add(p0).add(p2); nbr[p2].add(p0).add(p1); }
    // skin must be connected the way the skeleton is: a patch given to the hand has to touch the
    // forearm's skin, the forearm's the upper arm's … back to the hips. A patch that only touches
    // other parts (the hip beside a hanging hand, the waist beside the arm, a top's edge near the
    // shoulder) goes with the part around it — otherwise posing tears it away into spikes and smears
    {
      const lab = new Int32Array(G);
      for (let gi = 0; gi < G; gi++) { let bi = 0, bw = -1; for (let i = 0; i < NB; i++) if (GW[gi * NB + i] > bw) { bw = GW[gi * NB + i]; bi = i; } lab[gi] = bi; }
      // the same bone, its parent or child, or one further (a collarbone or elbow with no skin of its own between)
      const up = (x, k) => { for (let i = 0; i < k && x >= 0; i++) x = segs[x].par; return x; };
      const related = (x, y) => x === y || up(x, 1) === y || up(y, 1) === x || up(x, 2) === y || up(y, 2) === x;
      for (let pass = 0; pass < 4; pass++) {
        const comp = new Int32Array(G).fill(-1), comps = [];
        for (let g0 = 0; g0 < G; g0++) {
          if (comp[g0] >= 0) continue;
          const c = comps.length, list = [g0]; comp[g0] = c;
          for (let q = 0; q < list.length; q++) for (const n of nbr[list[q]]) if (comp[n] < 0 && lab[n] === lab[g0]) { comp[n] = c; list.push(n); }
          comps.push(list);
        }
        const adj = comps.map(() => new Map());
        for (let c = 0; c < comps.length; c++) for (const g1 of comps[c]) for (const n of nbr[g1]) if (comp[n] !== c) adj[c].set(comp[n], (adj[c].get(comp[n]) || 0) + 1);
        // valid: reached from a body patch through related bones; whole separate pieces (no
        // neighbours at all: a strap, an earring) keep their bone
        const ok = new Uint8Array(comps.length), queue = [];
        // each separate piece (a bracer, a boot, a body) starts from its own biggest part, and from
        // its torso parts only when the torso is a real share of it — a bracer whose inner side
        // brushes the hip must not be pulled onto the hips
        const piece = new Int32Array(comps.length).fill(-1), pieces = [];
        for (let c0 = 0; c0 < comps.length; c0++) {
          if (piece[c0] >= 0) continue;
          const pc = pieces.length, list = [c0]; piece[c0] = pc;
          for (let q = 0; q < list.length; q++) for (const [d] of adj[list[q]]) if (piece[d] < 0) { piece[d] = pc; list.push(d); }
          pieces.push(list);
        }
        for (const list of pieces) {
          let big = list[0], all = 0, tor = 0;
          for (const c of list) { all += comps[c].length; if (segs[lab[comps[c][0]]].torso) tor += comps[c].length; if (comps[c].length > comps[big].length) big = c; }
          for (const c of list) if (c === big || !adj[c].size || (segs[lab[comps[c][0]]].torso && tor >= all * 0.3)) { ok[c] = 1; queue.push(c); }
        }
        for (let q = 0; q < queue.length; q++) { const c = queue[q]; for (const [d] of adj[c]) if (!ok[d] && related(lab[comps[c][0]], lab[comps[d][0]])) { ok[d] = 1; queue.push(d); } }
        let moved = 0;
        for (let c = 0; c < comps.length; c++) {
          if (ok[c]) continue;
          let to = -1, best = -1; for (const [d, k] of adj[c]) if (ok[d] && k > best) { best = k; to = lab[comps[d][0]]; }
          if (to < 0) continue; // next pass, once a neighbour is settled
          for (const g1 of comps[c]) { lab[g1] = to; GW.fill(0, g1 * NB, g1 * NB + NB); GW[g1 * NB + to] = 1; }
          moved++;
        }
        if (!moved) break;
      }
      // cloth hanging beside an arm (a cape's edge, a cloak behind it) got the arm's label: it
      // doesn't wrap round the arm the way a sleeve or the arm's own skin does — it covers one
      // side only. Such a patch goes with the body part it hangs from
      {
        const posOf = new Float32Array(G * 3); for (let v = 0; v < cnt; v++) { const gi = grp[v]; posOf[gi * 3] = a[v * 3]; posOf[gi * 3 + 1] = a[v * 3 + 1]; posOf[gi * 3 + 2] = a[v * 3 + 2]; }
        const comp = new Int32Array(G).fill(-1), comps = [];
        for (let g0 = 0; g0 < G; g0++) { if (comp[g0] >= 0) continue; const c = comps.length, list = [g0]; comp[g0] = c; for (let q = 0; q < list.length; q++) for (const n of nbr[list[q]]) if (comp[n] < 0 && lab[n] === lab[g0]) { comp[n] = c; list.push(n); } comps.push(list); }
        const ref = new T.Vector3(), r1 = new T.Vector3(), r2 = new T.Vector3(), d = new T.Vector3();
        for (let c = 0; c < comps.length; c++) {
          const sg = segs[lab[comps[c][0]]]; if (sg.limb !== 'arm' || !/^(shoulder|elbow|hand)/.test(sg.k) || comps[c].length < 8) continue;
          // torso neighbours?
          const tn = new Map(); for (const g1 of comps[c]) for (const n of nbr[g1]) if (comp[n] !== c && segs[lab[n]].limb !== 'arm') tn.set(lab[n], (tn.get(lab[n]) || 0) + 1);
          if (!tn.size) continue;
          ref.set(0, 1, 0); if (Math.abs(ref.dot(sg.dir)) > 0.9) ref.set(0, 0, 1);
          r1.crossVectors(sg.dir, ref).normalize(); r2.crossVectors(sg.dir, r1);
          const bins = new Uint8Array(12);
          for (const g1 of comps[c]) { d.set(posOf[g1 * 3] - sg.a.x, posOf[g1 * 3 + 1] - sg.a.y, posOf[g1 * 3 + 2] - sg.a.z); const ang = Math.atan2(d.dot(r2), d.dot(r1)); bins[Math.min(11, Math.floor((ang + Math.PI) / (2 * Math.PI) * 12))] = 1; }
          let occ = 0; for (const b of bins) occ += b;
          if (occ > 6) continue; // wraps round: the arm itself or a sleeve
          let to = -1, bk = -1; for (const [l, k] of tn) if (k > bk) { bk = k; to = l; }
          for (const g1 of comps[c]) { lab[g1] = to; GW.fill(0, g1 * NB, g1 * NB + NB); GW[g1 * NB + to] = 1; }
        }
      }
    }
    // a model built from separate pieces (a jointed mannequin, a base mesh split into body parts):
    // a piece that clearly belongs to one joint moves with it as one solid part, instead of being
    // smeared across the joints near it (that bent and stretched the pieces like rubber)
    const solid = new Uint8Array(G);
    {
      const seen = new Uint8Array(G);
      for (let g0 = 0; g0 < G; g0++) {
        if (seen[g0]) continue;
        const list = [g0]; seen[g0] = 1;
        for (let q = 0; q < list.length; q++) for (const n of nbr[list[q]]) if (!seen[n]) { seen[n] = 1; list.push(n); }
        if (list.length === G && G > 50) continue; // the whole mesh is one piece: a body skinned as usual
        const tot = new Float32Array(NB); let all = 0;
        for (const g1 of list) for (let i = 0; i < NB; i++) { tot[i] += GW[g1 * NB + i] * gc[g1]; all += GW[g1 * NB + i] * gc[g1]; }
        let bi = 0; for (let i = 1; i < NB; i++) if (tot[i] > tot[bi]) bi = i;
        if (!(all > 0) || (!fixedBone[pi] && tot[bi] / all < 0.72)) continue; // a piece that spans a joint (a whole arm) still bends
        for (const g1 of list) { GW.fill(0, g1 * NB, g1 * NB + NB); GW[g1 * NB + bi] = 1; solid[g1] = 1; }
      }
    }
    let cur = GW, nxt = new Float32Array(G * NB);
    for (let it = 0; it < 2; it++) {
      for (let gi = 0; gi < G; gi++) {
        if (solid[gi]) { for (let i = 0; i < NB; i++) nxt[gi * NB + i] = cur[gi * NB + i]; continue; }
        const ns = nbr[gi], k = 1 / (ns.size + 1);
        for (let i = 0; i < NB; i++) { let t = cur[gi * NB + i]; for (const n of ns) t += cur[n * NB + i]; nxt[gi * NB + i] = t * k; }
      }
      [cur, nxt] = [nxt, cur];
    }
    const si = new Uint16Array(cnt * 4), sw = new Float32Array(cnt * 4);
    for (let v = 0; v < cnt; v++) {
      const base = grp[v] * NB, top = [];
      for (let i = 0; i < NB; i++) { const w = cur[base + i]; if (w > 0.01) top.push([w, i]); }
      top.sort((x, y) => y[0] - x[0]);
      // only bones next to each other in the skeleton share a point: smoothing across where a hand
      // rests on a hip (or a sleeve on a skirt) mustn't tie the two together, or raising the
      // arm drags long strips out of the body
      if (top.length > 1) { const b0 = top[0][1], near1 = (x, y) => x === y || segs[x].par === y || segs[y].par === x || (segs[x].par >= 0 && segs[x].par === segs[y].par); for (let j = top.length - 1; j > 0; j--) { const bj = top[j][1]; if (!near1(b0, bj) && !(segs[bj].par >= 0 && near1(b0, segs[bj].par)) && !(segs[b0].par >= 0 && near1(segs[b0].par, bj))) top.splice(j, 1); } }
      top.length = Math.min(4, top.length);
      const t = top.reduce((x, y) => x + y[0], 0) || 1;
      top.forEach(([w, i], k) => { si[v * 4 + k] = i; sw[v * 4 + k] = w / t; });
      if (!top.length) { si[v * 4] = 0; sw[v * 4] = 1; }
    }
    // finger pieces: each phalanx on its own bone, blended over a short band at each knuckle
    if (fingV[pi]) for (let v = 0; v < cnt; v++) {
      const fk = fingV[pi][v], F = fk && fingInfo[fk]; if (!F) continue;
      const hI = segIx['hand' + fk.slice(-1)], i1 = segIx[fk + 1], i2 = segIx[fk + 2], i3 = segIx[fk + 3]; if (!(i1 >= 0 && i2 >= 0 && i3 >= 0)) continue;
      const t = (a[v * 3] - F.o.x) * F.ax.x + (a[v * 3 + 1] - F.o.y) * F.ax.y + (a[v * 3 + 2] - F.o.z) * F.ax.z, bw = F.len * 0.06;
      const cuts = [[0, hI, i1], [F.s2, i1, i2], [F.s3, i2, i3]];
      let lo = hI, hi = -1, w = 1;
      for (const [c, A, B] of cuts) { if (t >= c + bw) { lo = B; continue; } if (t > c - bw) { lo = A; hi = B; w = (t - (c - bw)) / (2 * bw); } break; }
      si[v * 4 + 2] = si[v * 4 + 3] = 0; sw[v * 4 + 2] = sw[v * 4 + 3] = 0;
      if (hi < 0 || !(lo >= 0)) { si[v * 4] = lo >= 0 ? lo : i1; sw[v * 4] = 1; si[v * 4 + 1] = 0; sw[v * 4 + 1] = 0; }
      else { si[v * 4] = hi; sw[v * 4] = w; si[v * 4 + 1] = lo; sw[v * 4 + 1] = 1 - w; }
    }
    // A shoulder cap turning rigidly with the arm swings out from the chest (its inner edge lifts
    // off the body as soon as the arm moves): like a deltoid, its top / inner part stays with the
    // collarbone and only the part over the arm follows the arm fully
    if (capV[pi]) for (const S of ['L', 'R']) {
      const ci = segIx['clav' + S], ai = segIx['shoulder' + S]; if (!(ci >= 0 && ai >= 0)) continue;
      const c0 = new T.Vector3(...J['shoulder' + S]), d = new T.Vector3(...J['elbow' + S]).sub(c0).normalize();
      // a collarbone ridge: its middle stays on the chest, its outer end goes with the shoulder
      const chI = segIx.chest, sx = J['shoulder' + S][0] - cx;
      if (chI >= 0 && Math.abs(sx) > 1e-4) for (let v = 0; v < cnt; v++) {
        if (capV[pi][v] !== 'c' + S) continue;
        const wc = 0.45 * sst(0.3, 1.0, (a[v * 3] - cx) / sx);
        si[v * 4] = ci; sw[v * 4] = wc; si[v * 4 + 1] = chI; sw[v * 4 + 1] = 1 - wc; si[v * 4 + 2] = si[v * 4 + 3] = 0; sw[v * 4 + 2] = sw[v * 4 + 3] = 0;
      }
      const ds = []; for (let v = 0; v < cnt; v++) if (capV[pi][v] === S) ds.push(Math.hypot(a[v * 3] - c0.x, a[v * 3 + 1] - c0.y, a[v * 3 + 2] - c0.z));
      if (ds.length < 8) continue;
      ds.sort((x, y) => x - y); const r = Math.max(1e-4, ds[Math.floor(ds.length * 0.9)]);
      if (capIx[S] >= 0) {
        for (let v = 0; v < cnt; v++) { if (capV[pi][v] !== S) continue; si[v * 4] = capIx[S]; sw[v * 4] = 1; for (let k = 1; k < 4; k++) { si[v * 4 + k] = 0; sw[v * 4 + k] = 0; } }
        continue;
      }
      for (let v = 0; v < cnt; v++) {
        if (capV[pi][v] !== S) continue;
        const sdot = ((a[v * 3] - c0.x) * d.x + (a[v * 3 + 1] - c0.y) * d.y + (a[v * 3 + 2] - c0.z) * d.z) / r;
        const wa = 0.3 + 0.7 * sst(-0.7, 0.8, sdot);
        si[v * 4] = ai; sw[v * 4] = wa; si[v * 4 + 1] = ci; sw[v * 4 + 1] = 1 - wa; si[v * 4 + 2] = si[v * 4 + 3] = 0; sw[v * 4 + 2] = sw[v * 4 + 3] = 0;
      }
    }
    // Torso pieces (back, chest, abs, hips) each turning rigidly with their own bone cut into one
    // another when the body twists or bends (the back plate sinks into the stomach): across each
    // waist joint they blend over a short band, so the torso bends like one body
    if (torsoV[pi]) {
      const chain = ['pelvis', 'spine', 'mid', 'chest'], ys = chain.slice(1).map((k) => J[k][1]);
      // each point between two spine joints is shared by them, so the torso curves like a spine
      const gap = Math.min(ys[1] - ys[0], ys[2] - ys[1]), band = [Math.min(H * 0.05, gap * 0.8), gap * 0.62, gap * 0.62];
      for (let v = 0; v < cnt; v++) {
        if (!torsoV[pi][v] || sw[v * 4] < 0.999) continue;
        const own = si[v * 4]; if (!chain.some((k) => segIx[k] === own)) continue;
        const y = a[v * 3 + 1], up = ys.map((y0, k) => sst(-band[k], band[k], y - y0)); // how much of each joint's turn it follows
        const w = [1 - up[0], up[0] - up[0] * up[1], up[0] * up[1] * (1 - up[2]), up[0] * up[1] * up[2]];
        for (let k = 0; k < 4; k++) { si[v * 4 + k] = segIx[chain[k]]; sw[v * 4 + k] = w[k]; }
      }
    }
    // Buttocks modelled as their own rounded piece stayed on the pelvis whole: with the thigh raised
    // they hung below it like a ball. Each goes with its helper bone, which turns part of the way with
    // the thigh, fading to the pelvis at the top; in the middle the two sides share
    if (buttV[pi]) for (let v = 0; v < cnt; v++) {
      if (!buttV[pi][v]) continue;
      const x = (a[v * 3] - cx) * L, y = a[v * 3 + 1], wl = sst(-H * GLUTE.x, H * GLUTE.x, x), w = GLUTE.w * sst(-H * GLUTE.up, H * GLUTE.dn, (J.hipL[1] + J.hipR[1]) / 2 - y);
      si.set([buttIx.L, buttIx.R, segIx.pelvis, 0], v * 4); sw.set([w * wl, w * (1 - wl), 1 - w, 0], v * 4);
    }
    // The thigh's round upper end, inside the hip, stays partly with the pelvis: turning whole
    // with the leg it came out of the hip as a bump
    if (fixedBone[pi] && buttV.some(Boolean)) for (let v = 0; v < cnt; v++) {
      const k = fixedBone[pi][v]; if (k !== 'hipL' && k !== 'hipR') continue;
      const w = GLUTE.tw * sst(H * GLUTE.t0, H * GLUTE.t1, a[v * 3 + 1] - J[k][1]); if (w < 0.004) continue;
      si.set([segIx[k], segIx.pelvis, 0, 0], v * 4); sw.set([1 - w, w, 0, 0], v * 4);
    }
    // A neck piece that also covers the trapezius: moving all of it with the neck swings the traps
    // off the shoulders (down the back, out in front) as soon as the head turns. Only the column
    // of the neck follows the neck; the slopes stay on the chest and their outer ends ride with
    // the collarbones, like the real muscle
    if (neckV[pi]) {
      const nI = segIx.neck, chI = segIx.chest;
      if (nI >= 0 && chI >= 0 && J.head && J.neck) {
        const o = new T.Vector3(...J.neck), ax = new T.Vector3(...J.head).sub(o), len = ax.length();
        if (len > 1e-5) {
          ax.divideScalar(len);
          const rad = (v) => { const dx = a[v * 3] - o.x, dy = a[v * 3 + 1] - o.y, dz = a[v * 3 + 2] - o.z, t = dx * ax.x + dy * ax.y + dz * ax.z; return [t / len, Math.hypot(dx - ax.x * t, dy - ax.y * t, dz - ax.z * t)]; };
          // the neck's own radius: the piece's width halfway up to the head
          const rs = []; for (let v = 0; v < cnt; v++) if (neckV[pi][v]) { const [t, r] = rad(v); if (t > 0.3 && t < 0.75) rs.push(r); }
          rs.sort((x, y) => x - y);
          const rN = rs.length > 8 ? rs[Math.floor(rs.length * 0.7)] : len * 0.6;
          for (let v = 0; v < cnt; v++) {
            if (!neckV[pi][v]) continue;
            const [t, r] = rad(v);
            const wn = sst(-0.25, 0.3, t) * (1 - sst(1.15, 1.9, r / rN));
            // the outer end of a trap slope goes partly with its collarbone
            const dx = a[v * 3] - cx, S = dx * L > 0 ? 'L' : 'R', cI = segIx['clav' + S], sh = J['shoulder' + S];
            const wc = cI >= 0 && sh && Math.abs(sh[0] - cx) > 1e-4 ? (1 - wn) * 0.5 * sst(0.35, 1.0, dx / (sh[0] - cx)) : 0;
            si[v * 4] = nI; sw[v * 4] = wn; si[v * 4 + 1] = chI; sw[v * 4 + 1] = 1 - wn - wc; si[v * 4 + 2] = cI >= 0 ? cI : 0; sw[v * 4 + 2] = wc; si[v * 4 + 3] = 0; sw[v * 4 + 3] = 0;
          }
        }
      }
    }
    g.setAttribute('skinIndex', new T.Uint16BufferAttribute(si, 4));
    g.setAttribute('skinWeight', new T.Float32BufferAttribute(sw, 4));
    const sm = new T.SkinnedMesh(g, m.material);
    sm.name = m.name; sm.castShadow = m.castShadow; sm.frustumCulled = false;
    holder.add(sm);
    m.parent.remove(m);
  }
  node.add(holder); node.children.splice(node.children.indexOf(holder), 1); node.children.unshift(holder);
  node.updateMatrixWorld(true);
  skeleton.calculateInverses(); // the bones are in place only now
  for (const o of holder.children) if (o.isSkinnedMesh) o.bind(skeleton, o.matrixWorld.clone());
  return true;
}

// A rigged model whose bone names mean nothing (joint32_01, Bone.017…): the skeleton's own
// shape says which bone is which. In the bind pose: the feet are the lowest bones of the two
// legs, the hips are where legs and spine split, the hands are where the fingers branch, the
// chest is where the arms split, and elbows / knees sit midway along their limbs. Props held in
// a hand (a sword with its own bones) just follow that hand. Returns a mapNames function for
// rigImported, or null.
export function geometricRigMap(node) {
  const skins = []; node.traverse((o) => { if (o.isSkinnedMesh) skins.push(o); });
  if (!skins.length) return null;
  // the model's own pose, kept for the bones that aren't body joints (a sword in the hand,
  // a gripping hand's fingers): they go back to it once the body bones are matched
  const bones = []; node.traverse((o) => { if (o.isBone) bones.push(o); });
  if (bones.length < 12) return null;
  const own = new Map(bones.map((b) => [b, [b.position.clone(), b.quaternion.clone(), b.scale.clone()]]));
  for (const m of skins) m.skeleton.pose(); // bind pose: usually a T- or A-pose
  node.updateMatrixWorld(true);
  const inv = new T.Matrix4().copy(node.matrixWorld).invert();
  const P = new Map(bones.map((b) => [b, b.getWorldPosition(new T.Vector3()).applyMatrix4(inv)]));
  const kids = (b) => b.children.filter((c) => c.isBone);
  const desc = (b) => { const out = []; const w = (x) => { for (const c of kids(x)) { out.push(c); w(c); } }; w(b); return out; };
  const pathTo = (from, to) => { const p = []; for (let q = to; q && q !== from; q = q.parent) p.unshift(q); return p[0] && p[0].parent === from || from === to ? [from, ...p] : [from, ...p]; };
  const anc = (b) => { const a = []; for (let q = b; q; q = q.parent) a.push(q); return a; };
  const lca = (a, b) => { const s = new Set(anc(a)); for (let q = b; q; q = q.parent) if (s.has(q)) return q; return null; };
  let minY = Infinity, maxY = -Infinity; for (const [b, p] of P) { if (kids(b).length > 1 && desc(b).length > bones.length * 0.8) continue; minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  const H = maxY - minY; if (!(H > 0)) return null;
  // hands: bones with three or more child chains (fingers) above the knees
  // (finger chains start close to the wrist; a held prop's bones may hang off the hand too)
  const fingers = (b) => kids(b).filter((c) => P.get(c).distanceTo(P.get(b)) < 0.13 * H && desc(c).length <= 5).length;
  const hands = bones.filter((b) => fingers(b) >= 3 && P.get(b).y > minY + 0.3 * H);
  // feet: the lowest leaf-ish bones, one each side of the body's middle
  const low = bones.filter((b) => P.get(b).y < minY + 0.12 * H && desc(b).length <= 6); // feet / toes, not a root bone on the floor
  if (low.length < 2) return null;
  // the body's middle: halfway between the outermost low bones (the two feet); a held prop or a
  // hand full of finger bones can't pull it sideways
  const lx = low.map((b) => P.get(b).x), midX = (Math.min(...lx) + Math.max(...lx)) / 2;
  const lowL = low.filter((b) => P.get(b).x > midX), lowR = low.filter((b) => P.get(b).x <= midX);
  if (!lowL.length || !lowR.length) return null;
  const top = bones.reduce((a, b) => (P.get(b).y > P.get(a).y ? b : a));
  const pelvis = lca(lca(lowL[0], lowR[0]), top); if (!pelvis) return null;
  const spinePath = pathTo(pelvis, top);
  // chest: where the two arms split (or 70% up the spine)
  let handA = null, handB = null;
  if (hands.length >= 2) { const hs = hands.slice().sort((a, b) => P.get(a).x - P.get(b).x); handA = hs[hs.length - 1]; handB = hs[0]; }
  const chest = handA && handB ? lca(handA, handB) : spinePath[Math.round(spinePath.length * 0.7)];
  const along = (path, f) => { // the path bone nearest the point f of the way along it
    const a = P.get(path[0]), b = P.get(path[path.length - 1]), t = a.clone().lerp(b, f);
    return path.reduce((x, y) => (P.get(y).distanceTo(t) < P.get(x).distanceTo(t) ? y : x));
  };
  const map = {};
  const put = (k, b) => { if (b) map[k] = { bone: b, name: b.name }; };
  put('pelvis', pelvis);
  const sp = pathTo(pelvis, chest); put('chest', chest); if (sp.length > 2) put('spine', sp[Math.floor(sp.length / 2)]);
  const up = pathTo(chest, top).slice(1);
  // head: the highest bone that still has a child (the top leaf is usually "head_end"), neck below it
  const head = up.length > 1 && !kids(top).length ? up[up.length - 2] : up[up.length - 1] || top;
  put('head', head); const hi = up.indexOf(head); if (hi > 0) put('neck', up[hi - 1]);
  // facing: toes ahead of ankles → +Z; the figure's left is then +X
  const legPath = (lows) => { const end = lows.reduce((a, b) => (desc(a).length > desc(b).length ? a : b)); const leaf = [end, ...desc(end)].reduce((a, b) => (P.get(b).y < P.get(a).y ? b : a)); return pathTo(pelvis, leaf).slice(1); };
  const legA = legPath(lowL), legB = legPath(lowR);
  const footOf = (leg) => { const yb = minY + 0.035 * H; let f = leg[leg.length - 1]; for (const b of leg) if (P.get(b).y > yb) f = b; return f; };
  const fA = footOf(legA), tA = legA[legA.indexOf(fA) + 1];
  const facePlus = !tA || P.get(tA).z >= P.get(fA).z;
  const leftIsA = facePlus; // A is the +X side
  const sides = [[leftIsA ? 'L' : 'R', legA, handA], [leftIsA ? 'R' : 'L', legB, handB]];
  for (const [S, leg, hand] of sides) {
    const foot = footOf(leg), fi = leg.indexOf(foot);
    put('hip' + S, leg[0]); put('foot' + S, foot); put('toe' + S, leg[fi + 1]);
    const thigh = leg.slice(0, fi + 1); put('knee' + S, thigh.length > 2 ? along(thigh, 0.5) : null);
    if (hand) {
      const arm = pathTo(chest, hand).slice(1); // clavicle? → shoulder → elbow → hand
      if (arm.length >= 3) {
        const first = arm[0], clavLike = P.get(first).distanceTo(P.get(chest)) < 0.12 * H && arm.length >= 4;
        const sh = clavLike ? arm[1] : arm[0]; if (clavLike) put('clav' + S, first);
        put('shoulder' + S, sh); put('hand' + S, hand);
        const seg = arm.slice(arm.indexOf(sh)); put('elbow' + S, seg.length > 2 ? along(seg, 0.5) : null);
      }
    }
  }
  const body = new Set(Object.values(map).map((x) => x.bone));
  for (const b of bones) if (!body.has(b) && !b.children.some((c) => body.has(c)) && !desc(b).some((d) => body.has(d))) { const [p, q, sc] = own.get(b); b.position.copy(p); b.quaternion.copy(q); b.scale.copy(sc); }
  node.updateMatrixWorld(true);
  return () => map;
}

// ───────── planar drawing figures ─────────
// "Planar Human Base Rigs" by dacancino (after Alexander Lee's rig), CC Attribution: one file
// with a male and a female planar figure. Each is loaded on its own, shaped by the body
// settings (musculature, fat, chest, breast, waist, hips, butt, limb thickness, head, hands,
// feet) and posed through its own skeleton like every other figure.
let planarBuf = null;
const PLANAR_MAP = { pelvis: 'pelvis_torsoControl', spine: 'lumbar2', chest: 'ribcage', neck: 'neck1', head: 'head',
  clav: 'clavicle', shoulder: 'upperArm', elbow: 'foreArm', hand: 'hand', hip: 'thigh', knee: 'calf', foot: 'footControl', toe: 'footToes' };
// hit boxes on (Settings › 3D): body parts of the planar figures don't pass through each other
let HITBOXES = true;
export function setHitboxes(on) { HITBOXES = on !== false; }
export const CAVE_IN = ['breast', 'breastSize', 'butt', 'buttSize', 'chest', 'traps', 'muscle'];
export const PLANAR_DEFAULT = { armLen: 0.5, legLen: 0.5, muscle: 0.5, define: 0.5, fat: 0.5, chest: 0.5, breast: 0.5, breastSize: 0.5, waist: 0.5, hips: 0.5, butt: 0.5, buttSize: 0.5, shoulders: 0.5, traps: 0.5, neck: 0.5, head: 0.5, arms: 0.5, forearms: 0.5, wrist: 0.5, hands: 0.5, thighs: 0.5, calves: 0.5, feet: 0.5 };
export async function buildPlanar(body = {}, color = '#c9c6c1') {
  planarBuf ||= fetch(new URL('../vendor/models/planar-humans.glb', import.meta.url)).then((r) => { if (!r.ok) throw new Error('figure model missing'); return r.arrayBuffer(); });
  const gltf = await new Promise(async (res, rej) => new T.GLTFLoader().parse((await planarBuf).slice(0), '', res, rej));
  const male = body.sex === 'male';
  // the original model: its own mesh, skin and skeleton only (no refitted hands, re-weighting, reshaping
  // or pose corrections)
  const raw = !!body.raw;
  const skinned = []; gltf.scene.traverse((o) => { if (o.isSkinnedMesh) skinned.push(o); });
  gltf.scene.updateMatrixWorld(true);
  // the male stands at the origin, the female beside it
  skinned.sort((a, b) => Math.abs(new T.Box3().setFromObject(a).getCenter(new T.Vector3()).x) - Math.abs(new T.Box3().setFromObject(b).getCenter(new T.Vector3()).x));
  const mesh = skinned[male ? 0 : 1] || skinned[0];
  if (!mesh) throw new Error('figure model has no body');
  // keep only this figure: its mesh and its skeleton
  const keep = new Set(); for (let o = mesh; o; o = o.parent) keep.add(o);
  for (const b of mesh.skeleton.bones) { for (let o = b; o; o = o.parent) keep.add(o); b.traverse((c) => keep.add(c)); }
  const drop = []; gltf.scene.traverse((o) => { if (!keep.has(o)) drop.push(o); });
  for (const o of drop) if (o.parent) o.parent.remove(o);
  // arm / leg length: the skeleton itself is lengthened (elbows, knees, hands, feet move), so
  // posing still bends in the right places
  const nsk = (x) => ((x ?? 0.5) - 0.5) * 2; // lengths can go shorter too
  const armK = 1 + 0.3 * nsk(body.armLen), legK = 1 + 0.3 * nsk(body.legLen);
  if (!raw && (armK !== 1 || legK !== 1)) { gltf.scene.updateMatrixWorld(true); try { lengthenLimbs(mesh, armK, legK); } catch (e) { console.warn("limb length", e); } mesh.boundingBox = null; mesh.boundingSphere = null; gltf.scene.updateMatrixWorld(true); }
  // centred on the floor, at the body's height
  const box = new T.Box3().setFromObject(mesh), H0 = box.max.y - box.min.y, cxm = (box.min.x + box.max.x) / 2;
  const height = body.height || (male ? 1.75 : 1.62), k = height / H0;
  const inner = new T.Group(); inner.add(gltf.scene);
  gltf.scene.position.set(-cxm, -box.min.y, 0);
  inner.scale.setScalar(k);
  const node = new T.Group(); node.add(inner); node.updateMatrixWorld(true);
  // the model's own normals carry its planes: no flat shading, no recomputed normals
  const mat = new T.MeshStandardMaterial({ color, roughness: 0.75, metalness: 0 });
  mesh.material = mat; mesh.castShadow = true; mesh.frustumCulled = false;
  // new hands (with their finger joints); the old finger finder only if they can't be fitted
  const hRef = body.oldHands || raw ? null : await handRef();
  let fitted = false;
  if (hRef) { const g0 = mesh.geometry, sk0 = mesh.skeleton; try { fitted = fitPlanarHands(mesh, hRef); } catch (e) { console.warn('hands', e); mesh.geometry = g0; mesh.bind(sk0, mesh.bindMatrix.clone()); } }
  if (!fitted && !raw) try { addPlanarFingers(mesh); } catch (e) { console.warn('finger joints', e); }
  if (!raw) try { planarNeckWeights(mesh); } catch (e) { console.warn('neck weights', e); }
  if (!raw) try { refineChest(mesh); } catch (e) { console.warn('chest detail', e); }
  mesh.geometry = mesh.geometry.clone();
  const basePos = mesh.geometry.attributes.position.array.slice(), baseNrm = mesh.geometry.attributes.normal.array.slice();
  mesh.geometry.userData.basePos = basePos;
  mesh.geometry.userData.adj = pointGraph(mesh.geometry);
  if (!raw) shapePlanar(mesh, { ...PLANAR_DEFAULT, ...body }, H0, true);
  outlineNormals(mesh.geometry);
  const base = (n) => (n || '').replace(/_\d+$/, '');
  const mapNames = (list) => {
    const map = {};
    for (const it of list) {
      const raw = base(it.bone.userData.name || it.rawName || it.name), m = /^(.*?)\.([LR])$/.exec(raw);
      const fm = /^(thumb|index|middle|ring|pinky)(\d)\.([LR])$/.exec(raw);
      if (fm) { map[fm[1] + fm[3] + fm[2]] = it; continue; }
      for (const [ours, theirs] of Object.entries(PLANAR_MAP)) {
        if (m && m[1] === theirs && !map[ours + m[2]]) map[ours + m[2]] = it;
        else if (!m && raw === theirs && !map[ours]) map[ours] = it;
      }
    }
    return map;
  };
  const fig = rigImported(node, mapNames);
  if (!fig) throw new Error('figure rig not recognised');
  // the new hands are modelled flat and open: at rest they hang relaxed, softly curled
  if (fitted) { fig.rest = { ...(fig.rest || MH_REST), ...PLANAR_REST }; fig.planarHands = true; }
  // the feet hang off the rig's root (old IK controls), not off the legs: they are carried by
  // our foot joints
  node.updateMatrixWorld(true);
  const feet = [];
  for (const S of ['L', 'R']) {
    const bone = mesh.skeleton.bones.find((b) => base(b.userData.name || b.name) === 'footControl.' + S), joint = fig.joints['foot' + S];
    if (bone && joint) feet.push({ bone, joint, off: new T.Matrix4().copy(joint.matrixWorld).invert().multiply(bone.matrixWorld) });
  }
  const drive0 = fig.drive, tmp = new T.Matrix4(), sc = new T.Vector3();
  // a raised arm takes its collarbone along (as a real shoulder does): past ~50° the collarbone
  // bone lifts part of the way and the upper arm keeps its direction, so the top of the shoulder
  // doesn't fold onto itself. Done on the skin's bones only — the pose itself is untouched.
  const boneBy = (nm) => mesh.skeleton.bones.find((bn) => base(bn.userData.name || bn.name) === nm);
  const arms = ['L', 'R'].map((S) => ({ cl: boneBy('clavicle.' + S), up: boneBy('upperArm.' + S), fo: boneBy('foreArm.' + S) })).filter((a) => a.cl && a.up && a.fo && a.cl.parent);
  node.updateMatrixWorld(true);
  const armDir = (a, out) => out.copy(a.fo.getWorldPosition(new T.Vector3())).sub(a.up.getWorldPosition(new T.Vector3())).normalize().applyQuaternion(a.cl.parent.getWorldQuaternion(new T.Quaternion()).invert());
  for (const a of arms) a.rest = armDir(a, new T.Vector3()); // the model's own arms (relaxed, down)
  // a twisted hand turns the lower forearm half as much (the forearm's own twist bone), the way the
  // radius rolls over the ulna, instead of wringing the wrist
  const twists = ['L', 'R'].map((S) => ({ fo: boneBy('foreArm.' + S), fr: boneBy('foreArm_rotate.' + S), hd: boneBy('hand.' + S) })).filter((a) => a.fo && a.fr && a.hd && a.fr !== a.hd);
  for (const a of twists) {
    const foW = a.fo.getWorldQuaternion(new T.Quaternion());
    a.frRest = a.fr.quaternion.clone();
    a.rel0 = foW.clone().invert().multiply(a.hd.getWorldQuaternion(new T.Quaternion()));
    a.axis = a.hd.getWorldPosition(new T.Vector3()).sub(a.fo.getWorldPosition(new T.Vector3())).applyQuaternion(foW.clone().invert()).normalize();
    a.under = false; for (let o = a.hd.parent; o; o = o.parent) if (o === a.fr) a.under = true;
  }
  // the head and a raised arm can't pass through each other: measured once (head as a ball, the
  // arm as two tubes), then after every pose a head that would sink into the arm tilts the neck a
  // little away and swings the arm a little out, just enough that they touch instead of fuse
  const avoid = (() => {
    const g = mesh.geometry, P = g.attributes.position, SI = g.attributes.skinIndex, SW = g.attributes.skinWeight, bones = mesh.skeleton.bones, invs = mesh.skeleton.boneInverses;
    const idx = (nm) => bones.findIndex((bn) => base(bn.userData.name || bn.name) === nm);
    const hi = idx('head'), ni = idx('neck1') >= 0 ? idx('neck1') : idx('neck'); if (hi < 0 || ni < 0) return null;
    const bw = (k) => new T.Vector3().setFromMatrixPosition(invs[k].clone().invert());
    const v = new T.Vector3(), headL = [], arm = { L: [], R: [] };
    const ai = { L: [idx('upperArm.L'), idx('foreArm.L'), idx('hand.L')], R: [idx('upperArm.R'), idx('foreArm.R'), idx('hand.R')] };
    for (let i = 0; i < P.count; i++) {
      let wh = 0; for (let k = 0; k < 4; k++) if (SI.getComponent(i, k) === hi) wh += SW.getComponent(i, k);
      v.fromBufferAttribute(P, i).applyMatrix4(mesh.bindMatrix);
      if (wh > 0.6) headL.push(v.clone().applyMatrix4(invs[hi]));
      for (const S of ['L', 'R']) { if (ai[S][0] < 0) continue; let wu = 0; for (let k = 0; k < 4; k++) if (SI.getComponent(i, k) === ai[S][0]) wu += SW.getComponent(i, k); if (wu > 0.6) arm[S].push(v.clone()); }
    }
    if (headL.length < 20) return null;
    const c = headL.reduce((t, q) => t.add(q), new T.Vector3()).divideScalar(headL.length);
    const dist = headL.map((q) => q.distanceTo(c)).sort((p2, q2) => p2 - q2), rHead = dist[Math.floor(dist.length * 0.55)];
    const sides = ['L', 'R'].filter((S) => ai[S].every((k) => k >= 0) && arm[S].length > 10).map((S) => {
      const A = bw(ai[S][0]), B = bw(ai[S][1]), seg = B.clone().sub(A), len2 = seg.lengthSq();
      const ds = arm[S].map((q) => { const t2 = Math.max(0, Math.min(1, q.clone().sub(A).dot(seg) / len2)); return q.distanceTo(A.clone().add(seg.clone().multiplyScalar(t2))); }).sort((p2, q2) => p2 - q2);
      return { S, up: bones[ai[S][0]], fo: bones[ai[S][1]], hd: bones[ai[S][2]], rArm: ds[Math.floor(ds.length * 0.5)], bindLen: Math.sqrt(len2) };
    });
    // the jaw: the lowest part of the head (it is what meets a shoulder or the chest first)
    const u = c.clone().normalize(), low = headL.slice().sort((p2, q2) => p2.dot(u) - q2.dot(u)).slice(0, Math.max(5, Math.floor(headL.length * 0.15)));
    const chin = low.reduce((t, q) => t.add(q), new T.Vector3()).divideScalar(low.length);
    // the chest's own up (rest): from the ribcage toward the neck, in the ribcage's frame
    const ci = idx('ribcage'); let chest = null, chestUp0 = null, chestQ0 = null;
    if (ci >= 0) { chest = bones[ci]; const wq = chest.getWorldQuaternion(new T.Quaternion()); chestUp0 = bones[ni].getWorldPosition(new T.Vector3()).sub(chest.getWorldPosition(new T.Vector3())).normalize().applyQuaternion(wq.clone().invert()); chestQ0 = new T.Quaternion(); }
    return { head: bones[hi], neck: bones[ni], c, chin, rHead, sides, chest, chestUp0, chestQ0 };
  })();
  const closestOn = (p, a, b) => { const ab = b.clone().sub(a), t2 = Math.max(0, Math.min(1, p.clone().sub(a).dot(ab) / (ab.lengthSq() || 1))); return a.clone().add(ab.multiplyScalar(t2)); };
  const turnBone = (bn, pivot, from, to, maxAng) => {
    const v0 = from.clone().sub(pivot), v1 = to.clone().sub(pivot); if (v0.lengthSq() < 1e-12 || v1.lengthSq() < 1e-12) return;
    let q = new T.Quaternion().setFromUnitVectors(v0.normalize(), v1.normalize());
    const ang = 2 * Math.acos(Math.min(1, Math.abs(q.w))); if (ang > maxAng) q = new T.Quaternion().slerp(q, maxAng / ang);
    const pw = bn.parent.getWorldQuaternion(new T.Quaternion()), bw2 = bn.getWorldQuaternion(new T.Quaternion());
    bn.quaternion.copy(pw.invert().multiply(q.multiply(bw2))); bn.updateMatrixWorld(true);
  };
  const keepApart = () => {
    if (!avoid) return;
    // a real neck bends about 60° at most (head and neck together, from the chest): past that the
    // jaw would sink into a shoulder or the chest, so the neck stops there
    if (avoid.chest) {
      const nb = avoid.neck.getWorldPosition(new T.Vector3());
      const up0 = avoid.chestUp0.clone().applyQuaternion(avoid.chest.getWorldQuaternion(new T.Quaternion()));
      const hc = avoid.c.clone().applyMatrix4(avoid.head.matrixWorld), hu = hc.clone().sub(nb).normalize();
      const ang = Math.acos(Math.max(-1, Math.min(1, hu.dot(up0)))), lim = 60 * Math.PI / 180;
      if (ang > lim) {
        const axis = new T.Vector3().crossVectors(hu, up0); if (axis.lengthSq() > 1e-10) {
          const target = up0.clone().applyAxisAngle(axis.normalize(), -lim).multiplyScalar(hc.distanceTo(nb)).add(nb);
          turnBone(avoid.neck, nb, hc, target, ang - lim + 0.01);
        }
      }
    }
    // the head can't sink into the top of a shoulder either: the neck straightens just enough
    for (const sd of avoid.sides) for (let it = 0; it < 3; it++) {
      const nb = avoid.neck.getWorldPosition(new T.Vector3()), A = sd.up.getWorldPosition(new T.Vector3()), B = sd.fo.getWorldPosition(new T.Vector3());
      const Hw = A.distanceTo(B) / 0.186, S0 = nb.clone().lerp(A, 0.22);
      let worst = null;
      for (const [pt, r] of [[avoid.c, 0.05], [avoid.chin, 0.03]]) {
        const hc = pt.clone().applyMatrix4(avoid.head.matrixWorld), q = closestOn(hc, S0, A), need = (r + 0.058) * Hw - q.distanceTo(hc);
        if (!worst || need > worst.need) worst = { hc, q, need };
      }
      if (worst.need <= 1e-4 * Hw) break;
      const away = worst.hc.clone().sub(worst.q).normalize();
      turnBone(avoid.neck, nb, worst.hc, worst.hc.clone().add(away.multiplyScalar(worst.need * 1.02)), 30 * Math.PI / 180);
    }
    for (const sd of avoid.sides) for (let it = 0; it < 3; it++) {
      const A = sd.up.getWorldPosition(new T.Vector3()), B = sd.fo.getWorldPosition(new T.Vector3()), C = sd.hd.getWorldPosition(new T.Vector3());
      // sizes from body proportions (head ~15 % of the height across, upper arm ~5.5 %)
      const Hw = sd.bindLen * (A.distanceTo(B) / sd.bindLen) / 0.186, k = Hw;
      const hc = avoid.c.clone().applyMatrix4(avoid.head.matrixWorld), rr = (0.064 + 0.03) * Hw;
      let q = closestOn(hc, A, B), q2 = closestOn(hc, B, C); if (q2.distanceTo(hc) < q.distanceTo(hc)) q = q2;
      const d = q.distanceTo(hc), need = rr - d; if (need <= 1e-4 * k) break;
      const away = d > 1e-6 ? hc.clone().sub(q).normalize() : new T.Vector3(0, 1, 0);
      // half by the neck (the head leans away), half by the arm (it swings out)
      const np = avoid.neck.getWorldPosition(new T.Vector3());
      turnBone(avoid.neck, np, hc, hc.clone().add(away.clone().multiplyScalar(need * 0.55)), 25 * Math.PI / 180);
      const hc2 = avoid.c.clone().applyMatrix4(avoid.head.matrixWorld);
      let qa = closestOn(hc2, A, B), qb = closestOn(hc2, B, C); const onFore = qb.distanceTo(hc2) < qa.distanceTo(hc2), qq = onFore ? qb : qa;
      const need2 = rr - qq.distanceTo(hc2); if (need2 <= 0) continue;
      const away2 = qq.clone().sub(hc2).normalize();
      turnBone(sd.up, A, qq, qq.clone().add(away2.multiplyScalar(need2 * 1.02)), 25 * Math.PI / 180);
    }
  };
  // the neck bends along its length: part of the head's tilt / turn goes to the upper neck bone
  // (which no joint drives), the head still ends up facing exactly where it was posed
  const neckBend = (() => {
    const n2 = boneBy('neck2'), hd = boneBy('head'); if (!n2 || !hd || hd.parent !== n2) return null;
    return { n2, hd, n2Rest: n2.quaternion.clone(), hdRest: hd.quaternion.clone() };
  })();
  const bendNeck = () => {
    const nb = neckBend; if (!nb) return;
    nb.n2.quaternion.copy(nb.n2Rest); nb.n2.updateMatrixWorld(true);
    const n2W = nb.n2.getWorldQuaternion(new T.Quaternion()), w0 = nb.hd.getWorldQuaternion(new T.Quaternion());
    const Dw = w0.clone().multiply(n2W.clone().multiply(nb.hdRest).invert()); // the head's turn since rest, in the world
    const part = new T.Quaternion().slerp(Dw, 0.5);
    const n2W2 = part.multiply(n2W), pW = nb.n2.parent.getWorldQuaternion(new T.Quaternion());
    nb.n2.quaternion.copy(pW.invert().multiply(n2W2)); nb.n2.updateMatrixWorld(true);
    nb.hd.quaternion.copy(n2W2.clone().invert().multiply(w0)); nb.hd.updateMatrixWorld(true);
  };
  // ── hit boxes ── every body part is a simple solid (a ball for the head, tubes for the rest);
  // after each pose an arm or leg that would pass into another part turns back at its own joint
  // (shoulder, elbow, hip, knee) just far enough to touch it. Sizes come from body proportions,
  // and each pair is allowed as close as it already is in the figure's own standing pose.
  const hit = (() => {
    const B = (n) => boneBy(n); const need = ['ribcage', 'lumbar2', 'neck1', 'head', 'thigh.L', 'thigh.R', 'calf.L', 'calf.R', 'upperArm.L', 'upperArm.R', 'foreArm.L', 'foreArm.R', 'hand.L', 'hand.R'];
    if (need.some((n) => !B(n))) return null;
    const P = (bn) => bn.getWorldPosition(new T.Vector3());
    const tip = (S, a, b) => () => { const A = P(B(a + '.' + S)), C = B(b + '.' + S) ? P(B(b + '.' + S)) : null; return C || A; };
    // a part: two ends (functions of the current bones), radius as a share of the body height,
    // the bone that turns it out of the way (and the joint it turns about), and its group
    const parts = [];
    const add = (name, a, b, r, mover, group) => parts.push({ name, a, b, r, mover, group });
    const mid = (x, y) => () => P(B(x)).add(P(B(y))).multiplyScalar(0.5);
    add('hips', () => P(B('thigh.L')), () => P(B('thigh.R')), 0.072, null, 'body');
    add('belly', mid('thigh.L', 'thigh.R'), () => P(B('lumbar2')), 0.085, null, 'body');
    add('chest', () => P(B('lumbar2')), () => P(B('neck1')), 0.088, null, 'body');
    add('neck', () => P(B('neck1')), () => P(B('head')), 0.032, null, 'head');
    for (const S of ['L', 'R']) {
      add('upperArm' + S, () => P(B('upperArm.' + S)), () => P(B('foreArm.' + S)), 0.03, B('upperArm.' + S), 'arm' + S);
      add('foreArm' + S, () => P(B('foreArm.' + S)), () => P(B('hand.' + S)), 0.026, B('foreArm.' + S), 'arm' + S);
      add('hand' + S, () => P(B('hand.' + S)), B('middle1.' + S) ? () => P(B('middle1.' + S)) : () => P(B('hand.' + S)), 0.028, B('foreArm.' + S), 'arm' + S);
      add('thigh' + S, () => P(B('thigh.' + S)), () => P(B('calf.' + S)), 0.058, B('thigh.' + S), 'leg' + S);
      add('shin' + S, () => P(B('calf.' + S)), B('footArch.' + S) ? () => P(B('footArch.' + S)) : () => P(B('calf.' + S)), 0.042, B('calf.' + S), 'leg' + S);
    }
    // which parts are checked against which: arms against everything but their own arm; legs
    // against the other leg and the chest; the head (a ball) against the arms is done above
    const pairs = [];
    for (const m of parts) for (const o of parts) {
      if (!m.mover || m === o || m.group === o.group) continue;
      const arm = /^arm/.test(m.group), leg = /^leg/.test(m.group);
      if (leg && !(/^leg/.test(o.group) || o.name === 'chest')) continue;
      if (arm && /^leg/.test(o.group) && !/thigh/.test(o.name)) continue;
      if (o.mover && pairs.some((q) => q.m === o && q.o === m)) continue; // two moving parts: once, both give way
      pairs.push({ m, o });
    }
    return { parts, pairs, upLen0: P(B('upperArm.L')).distanceTo(P(B('foreArm.L'))) };
  })();
  // closest points of two segments
  const segSeg = (p1, q1, p2, q2) => {
    const d1 = q1.clone().sub(p1), d2 = q2.clone().sub(p2), r = p1.clone().sub(p2), a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r);
    let s2 = 0, t2 = 0;
    if (a <= 1e-12 && e <= 1e-12) { s2 = t2 = 0; }
    else if (a <= 1e-12) { t2 = Math.max(0, Math.min(1, f / e)); }
    else { const c = d1.dot(r); if (e <= 1e-12) { s2 = Math.max(0, Math.min(1, -c / a)); } else { const b2 = d1.dot(d2), den = a * e - b2 * b2; s2 = den > 1e-12 ? Math.max(0, Math.min(1, (b2 * f - c * e) / den)) : 0; t2 = (b2 * s2 + f) / e; if (t2 < 0) { t2 = 0; s2 = Math.max(0, Math.min(1, -c / a)); } else if (t2 > 1) { t2 = 1; s2 = Math.max(0, Math.min(1, (b2 - c) / a)); } } }
    const A = p1.clone().add(d1.multiplyScalar(s2)), B2 = p2.clone().add(d2.multiplyScalar(t2));
    return { A, B: B2, d: A.distanceTo(B2) };
  };
  // allowed distance for each pair: touching, or as close as they already are standing
  // (and which side of the other each part is on: a pose that crosses them over — legs crossed,
  // a hand across the chest — is meant, and is left alone rather than pushed further through)
  const toNode = (v) => v.applyQuaternion(node.getWorldQuaternion(new T.Quaternion()).invert());
  if (hit) { node.updateMatrixWorld(true); const H0w = hit.upLen0 / 0.186; for (const q of hit.pairs) { const c0 = segSeg(q.m.a(), q.m.b(), q.o.a(), q.o.b()); q.allow0 = Math.min(q.m.r + q.o.r, (c0.d / H0w) * 0.97); q.n0 = c0.d > 1e-9 ? toNode(c0.A.clone().sub(c0.B).normalize()) : null; } }
  const hitboxes = () => {
    if (!hit || !HITBOXES) return;
    const Hw = hit.parts.find((x) => x.name === 'upperArmL').a().distanceTo(hit.parts.find((x) => x.name === 'upperArmL').b()) / 0.186;
    for (let it = 0; it < 3; it++) {
      let moved = false;
      for (const q of hit.pairs) {
        const c = segSeg(q.m.a(), q.m.b(), q.o.a(), q.o.b()), allow = q.allow0 * Hw, need = allow - c.d;
        if (need <= 1e-4 * Hw) continue;
        if (c.d < 1e-6) continue; // passing right through: no telling which way is out
        const n = c.A.clone().sub(c.B).normalize();
        if (q.n0 && toNode(n.clone()).dot(q.n0) < -0.25) continue; // crossed over on purpose
        // an arm touching a leg gives way by itself: the legs carry the body (a hand resting on a
        // knee would otherwise shove that leg into the other one, pose after pose)
        const both = q.o.mover && !(/^arm/.test(q.m.group) && /^leg/.test(q.o.group)), share = both ? 0.5 : 1;
        for (const [part, pt, dir] of [[q.m, c.A, n], ...(both ? [[q.o, c.B, n.clone().negate()]] : [])]) {
          const piv = part.mover.getWorldPosition(new T.Vector3());
          // touching right at its own joint: turning there would swing the whole limb about wildly
          if (pt.distanceTo(piv) < 0.3 * part.a().distanceTo(part.b())) continue;
          turnBone(part.mover, piv, pt, pt.clone().add(dir.clone().multiplyScalar(need * share * 1.03)), 20 * Math.PI / 180);
        }
        moved = true;
      }
      if (!moved) break;
    }
  };
  fig.drive = () => {
    drive0();
    if (raw) { for (const f of feet) { tmp.copy(f.bone.parent.matrixWorld).invert().multiply(f.joint.matrixWorld).multiply(f.off); tmp.decompose(f.bone.position, f.bone.quaternion, sc); } node.updateMatrixWorld(true); return; }
    bendNeck();
    for (const a of twists) {
      a.fr.quaternion.copy(a.frRest); a.fr.updateMatrixWorld(true);
      const foW = a.fo.getWorldQuaternion(new T.Quaternion()), hdW = a.hd.getWorldQuaternion(new T.Quaternion());
      const D = foW.clone().invert().multiply(hdW).multiply(a.rel0.clone().invert());
      const pr = a.axis.clone().multiplyScalar(D.x * a.axis.x + D.y * a.axis.y + D.z * a.axis.z);
      const tw = new T.Quaternion(pr.x, pr.y, pr.z, D.w); if (tw.lengthSq() < 1e-10) continue; tw.normalize();
      const half = new T.Quaternion().slerp(tw, 0.5), wHalf = foW.clone().multiply(half).multiply(foW.clone().invert());
      const frW = a.fr.getWorldQuaternion(new T.Quaternion()), pW = a.fr.parent.getWorldQuaternion(new T.Quaternion());
      a.fr.quaternion.copy(pW.invert().multiply(wHalf.multiply(frW))); a.fr.updateMatrixWorld(true);
      if (a.under) { a.hd.quaternion.copy(a.hd.parent.getWorldQuaternion(new T.Quaternion()).invert().multiply(hdW)); a.hd.updateMatrixWorld(true); }
    }
    for (const f of feet) {
      tmp.copy(f.bone.parent.matrixWorld).invert().multiply(f.joint.matrixWorld).multiply(f.off);
      tmp.decompose(f.bone.position, f.bone.quaternion, sc);
    }
    node.updateMatrixWorld(true);
    for (const a of arms) {
      const now = armDir(a, new T.Vector3()), elev = Math.acos(Math.max(-1, Math.min(1, a.rest.dot(now))));
      const start = 50 * Math.PI / 180; if (elev <= start) continue;
      const axis = new T.Vector3().crossVectors(a.rest, now); if (axis.lengthSq() < 1e-8) continue; axis.normalize();
      const lift = Math.min(30 * Math.PI / 180, (elev - start) * 0.4);
      const upW = a.up.getWorldQuaternion(new T.Quaternion());
      a.cl.quaternion.premultiply(new T.Quaternion().setFromAxisAngle(axis, lift)); // in the chest's frame
      a.cl.updateMatrixWorld(true);
      a.up.quaternion.copy(a.up.parent.getWorldQuaternion(new T.Quaternion()).invert().multiply(upW));
      a.up.updateMatrixWorld(true);
    }
    keepApart();
    hitboxes();
  };
  // at rest the figure stands the way it was modelled (arms relaxed, palms in), not in the
  // generic rest pose, which twisted its forearms
  const rest = {};
  const R2D = 180 / Math.PI;
  for (const [n, q] of Object.entries(fig.bindQ || {})) { const e = new T.Euler().setFromQuaternion(q); rest[n] = [e.x * R2D, e.y * R2D, e.z * R2D]; }
  fig.rest = rest;
  fig.mat = mat; fig.planar = true; fig.H = height;
  // live body edits: the shape is worked out again on this same mesh (no reload of the model),
  // height scales the whole figure; only a change of sex needs a new build
  fig.sex = male ? 'male' : 'female'; fig.limbs = (body.armLen ?? 0.5) + '|' + (body.legLen ?? 0.5) + '|' + !!body.noShrink + (raw ? '|raw' : ''); fig.builtHeight = height; fig.hk = 1;
  fig.reshape = (b) => {
    const g = mesh.geometry; g.attributes.position.array.set(basePos); g.attributes.normal.array.set(baseNrm);
    if (!raw) shapePlanar(mesh, { ...PLANAR_DEFAULT, ...b }, H0, true);
    outlineNormals(g);
    fig.hk = (b.height || height) / height;
  };
  return fig;
}

// Longer / shorter arms and legs: each limb's two segments are stretched along their own line
// (thickness kept), and everything past them (hand and fingers, foot) moves along. Done on the
// bind pose — the bones and the skin together — before the figure is rigged.
function lengthenLimbs(mesh, armK, legK) {
  const sk = mesh.skeleton, bones = sk.bones, names = bones.map((bn) => (bn.userData.name || bn.name || '').replace(/_\d+$/, ''));
  const bindInv = new T.Matrix4().copy(mesh.bindMatrix).invert();
  const world = bones.map((_, k) => sk.boneInverses[k].clone().invert());
  const head = (k) => new T.Vector3().setFromMatrixPosition(world[k]).applyMatrix4(bindInv);
  const at = (nm) => { const k = names.indexOf(nm); return k < 0 ? null : head(k); };
  const chains = [];
  for (const S of ['L', 'R']) {
    if (armK !== 1) { const A = at('upperArm.' + S), B = at('foreArm.' + S), C = at('hand.' + S); if (A && B && C) chains.push({ k: armK, A, B, C, seg: (n) => n.endsWith('.' + S) ? (/^upperArm/.test(n) ? 1 : /^foreArm/.test(n) ? 2 : /^(hand|thumb|index|middle|ring|pinky)/.test(n) ? 3 : 0) : 0 }); }
    if (legK !== 1) { const A = at('thigh.' + S), B = at('calf.' + S), C = at('footControl.' + S) || at('foot.' + S); if (A && B && C) chains.push({ k: legK, A, B, C, seg: (n) => n.endsWith('.' + S) ? (/^thigh/.test(n) ? 1 : /^calf/.test(n) ? 2 : /^(foot|toe)/.test(n) ? 3 : 0) : 0 }); }
  }
  if (!chains.length) return;
  for (const c of chains) { c.B2 = c.A.clone().add(c.B.clone().sub(c.A).multiplyScalar(c.k)); c.C2 = c.B2.clone().add(c.C.clone().sub(c.B).multiplyScalar(c.k)); }
  // where a point of a segment goes: stretched along the segment, the rest of it kept
  const mapPt = (c, seg, p) => {
    if (seg === 3) return p.clone().add(c.C2).sub(c.C);
    const P0 = seg === 1 ? c.A : c.B, P1 = seg === 1 ? c.B : c.C, Q0 = seg === 1 ? c.A : c.B2;
    const ax = P1.clone().sub(P0), L = ax.length(); ax.divideScalar(L || 1);
    const rel = p.clone().sub(P0), t = rel.dot(ax);
    return Q0.clone().add(ax.clone().multiplyScalar(t * c.k)).add(rel.sub(ax.clone().multiplyScalar(t)));
  };
  const mapBone = (k, p) => { for (const c of chains) { const sg = c.seg(names[k]); if (sg) return mapPt(c, sg, p); } return null; };
  // the skin: each point moved by its bones' share
  const g = mesh.geometry = mesh.geometry.clone(), P = g.attributes.position, SI = g.attributes.skinIndex, SW = g.attributes.skinWeight;
  const v = new T.Vector3(), acc = new T.Vector3();
  for (let i = 0; i < P.count; i++) {
    v.fromBufferAttribute(P, i); acc.set(0, 0, 0); let wsum = 0, moved = false;
    for (let j = 0; j < 4; j++) {
      const w = SW.getComponent(i, j); if (w <= 0) continue;
      const m = mapBone(SI.getComponent(i, j), v);
      if (m) moved = true;
      acc.addScaledVector(m || v, w); wsum += w;
    }
    if (moved && wsum > 0) { acc.divideScalar(wsum); P.setXYZ(i, acc.x, acc.y, acc.z); }
  }
  P.needsUpdate = true; g.computeBoundingBox(); g.computeBoundingSphere();
  // the bones: new bind positions, then their own transforms and inverses to match
  const newWorld = world.map((W, k) => {
    const m = mapBone(k, head(k)); if (!m) return W.clone();
    const out = W.clone(); out.setPosition(m.applyMatrix4(mesh.bindMatrix)); return out;
  });
  const order = [...bones].sort((a, b) => { let da = 0, db = 0; for (let o = a; o.parent; o = o.parent) da++; for (let o = b; o.parent; o = o.parent) db++; return da - db; });
  for (const bn of order) {
    const k = bones.indexOf(bn), pw = bn.parent ? bn.parent.matrixWorld : new T.Matrix4();
    const local = new T.Matrix4().copy(pw).invert().multiply(newWorld[k]);
    local.decompose(bn.position, bn.quaternion, bn.scale);
    bn.updateMatrixWorld(true);
  }
  for (let k = 0; k < bones.length; k++) sk.boneInverses[k].copy(newWorld[k]).invert();
}

// Finger joints for a hand that came with a single bone. Cut across at 60 % of its length the
// hand falls into four separate pieces — the fingers — and a lower cut leaves the thumb on its
// own. Each gets three bones along its length (same orientation as the hand bone), and the
// hand's vertices are re-skinned to them: rigid along each segment, blended at the knuckles.
// outlines push every point out along its normal: a faceted model's split normals would tear
// the outline apart at each crease, so the outline gets one averaged normal per point
export function outlineNormals(g) {
  const P = g.attributes.position, N = g.attributes.normal; if (!N) return;
  const key = (i) => Math.round(P.getX(i) * 20000) + ',' + Math.round(P.getY(i) * 20000) + ',' + Math.round(P.getZ(i) * 20000);
  const sum = new Map(), keys = new Array(P.count);
  for (let i = 0; i < P.count; i++) { const k = keys[i] = key(i); const a = sum.get(k) || [0, 0, 0]; a[0] += N.getX(i); a[1] += N.getY(i); a[2] += N.getZ(i); sum.set(k, a); }
  const arr = (g.attributes.olNormal && g.attributes.olNormal.count === P.count) ? g.attributes.olNormal.array : new Float32Array(P.count * 3);
  for (let i = 0; i < P.count; i++) { const a = sum.get(keys[i]), l = Math.hypot(a[0], a[1], a[2]) || 1; arr[i * 3] = a[0] / l; arr[i * 3 + 1] = a[1] / l; arr[i * 3 + 2] = a[2] / l; }
  if (!g.attributes.olNormal || g.attributes.olNormal.array !== arr) g.setAttribute('olNormal', new T.BufferAttribute(arr, 3)); else g.attributes.olNormal.needsUpdate = true;
}
// The neck's skin mostly followed the head bone, so a turned or tilted head swung the whole neck
// with it and folded at the collarbones. Points in the neck tube now blend gradually from the lower
// neck to the upper neck to the head along its length (the face and skull stay on the head).
function planarNeckWeights(mesh) {
  const g = mesh.geometry, P = g.attributes.position, SI = g.attributes.skinIndex, SW = g.attributes.skinWeight;
  const bones = mesh.skeleton.bones, invs = mesh.skeleton.boneInverses, base = (n) => (n || '').replace(/_\d+$/, '');
  const idx = (n) => bones.findIndex((bn) => base(bn.userData.name || bn.name) === n);
  const n1 = idx('neck1'), n2 = idx('neck2'), hd = idx('head'); if (n1 < 0 || n2 < 0 || hd < 0) return;
  const bindInv = new T.Matrix4().copy(mesh.bindMatrix).invert();
  const at = (k) => new T.Vector3().setFromMatrixPosition(invs[k].clone().invert()).applyMatrix4(bindInv);
  const A = at(n1), B = at(hd), ax = B.clone().sub(A), L = ax.length(); ax.normalize();
  const set = new Set([n1, n2, hd]), v = new T.Vector3();
  const pts = [];
  for (let i = 0; i < P.count; i++) {
    let w = 0; for (let k = 0; k < 4; k++) if (set.has(SI.getComponent(i, k))) w += SW.getComponent(i, k);
    if (w < 0.6) continue;
    v.fromBufferAttribute(P, i); const t = v.clone().sub(A).dot(ax) / L, r = v.clone().sub(A).sub(ax.clone().multiplyScalar(t * L)).length();
    pts.push([i, t, r]);
  }
  const mid = pts.filter(([, t]) => t > 0.3 && t < 0.7).map(([, , r]) => r).sort((p2, q) => p2 - q);
  if (mid.length < 8) return;
  const rNeck = mid[Math.floor(mid.length * 0.6)];
  const sst = (a, c, x) => { const t = Math.max(0, Math.min(1, (x - a) / (c - a))); return t * t * (3 - 2 * t); };
  for (const [i, t, r] of pts) {
    if (t < -0.1 || t > 1.25 || r > rNeck * 1.35) continue; // the neck tube only (not the jaw, face, shoulders)
    let wn = 0, other = []; for (let k = 0; k < 4; k++) { const b = SI.getComponent(i, k), x = SW.getComponent(i, k); if (set.has(b)) wn += x; else if (x > 0) other.push([b, x]); }
    const hW = sst(0.7, 1.2, t), n1W = 1 - sst(-0.05, 0.5, t), n2W = Math.max(0, 1 - hW - n1W);
    const out = [...other, [n1, wn * n1W], [n2, wn * n2W], [hd, wn * hW]].filter(([, x]) => x > 1e-4).sort((p2, q) => q[1] - p2[1]).slice(0, 4), tot = out.reduce((a2, [, x]) => a2 + x, 0) || 1;
    for (let k = 0; k < 4; k++) { SI.setComponent(i, k, out[k] ? out[k][0] : 0); SW.setComponent(i, k, out[k] ? out[k][1] / tot : 0); }
  }
  SI.needsUpdate = true; SW.needsUpdate = true;
}
// ── hands ──
// The planar figures' own hands are thin flat strips with open finger ends. They are replaced by a
// proper low-poly hand ("Hand Base Mesh" by Diego.Gonzalez2, CC BY 4.0; re-posed, segmented and
// stored in vendor/models/hand-planar.json): fitted to each hand's length, width and direction,
// stitched to the forearm at the wrist, given finger joints at its own knuckles, and skinned to them.
let handRefP = null;
const handRef = () => (handRefP ||= fetch(new URL('../vendor/models/hand-planar.json', import.meta.url)).then((r) => (r.ok ? r.json() : null)).catch(() => null));
const FINGER_ORDER = ['index', 'middle', 'ring', 'pinky', 'thumb'];
function fitPlanarHands(mesh, ref) {
  const g0 = mesh.geometry, P0 = g0.attributes.position, si0 = g0.attributes.skinIndex, sw0 = g0.attributes.skinWeight;
  const sk = mesh.skeleton, base = (n) => (n || '').replace(/_\d+$/, '');
  const names = sk.bones.map((bn) => base(bn.userData.name || bn.name));
  const bindInv = new T.Matrix4().copy(mesh.bindMatrix).invert();
  const bones = sk.bones.slice(), inverses = sk.boneInverses.map((m) => m.clone());
  const idx0 = g0.index ? Array.from(g0.index.array) : [...Array(P0.count).keys()];
  const pos = (i) => new T.Vector3().fromBufferAttribute(P0, i);
  const sst = (a, c, x) => { const t = Math.max(0, Math.min(1, (x - a) / (c - a))); return t * t * (3 - 2 * t); };
  const RV = ref.v, RF = ref.f, RN = RV.length / 3, lab = ref.lab;
  const attrs = Object.keys(g0.attributes);
  // new vertices: [source vertex for the other attributes, position, normal, skin {bone: weight}]
  const add = []; const tris = [];
  let keep = new Uint8Array(idx0.length / 3).fill(1);
  const spineX = (() => { const k = names.indexOf('ribcage'); return k < 0 ? 0 : new T.Vector3().setFromMatrixPosition(inverses[k].clone().invert()).applyMatrix4(bindInv).x; })();
  let done = 0; const wristInfo = [];
  const figH = (() => { let lo = Infinity, hi2 = -Infinity; for (let i = 0; i < P0.count; i++) { const y = P0.getY(i); if (y < lo) lo = y; if (y > hi2) hi2 = y; } return hi2 - lo; })();
  for (const S of ['L', 'R']) {
    const hi = names.indexOf('hand.' + S); if (hi < 0) continue;
    const hw = (i) => { let w = 0; for (let k = 0; k < 4; k++) if (si0.getComponent(i, k) === hi) w += sw0.getComponent(i, k); return w; };
    const hv = []; for (let i = 0; i < P0.count; i++) if (hw(i) > 0.5) hv.push(i);
    if (hv.length < 40) continue;
    const handBind = inverses[hi].clone().invert(), wrist = new T.Vector3().setFromMatrixPosition(handBind).applyMatrix4(bindInv);
    // the hand's direction (wrist → fingertips) and its flat across-the-palm direction
    const far = hv.map((i) => [pos(i).distanceTo(wrist), i]).sort((p, q) => q[0] - p[0]).slice(0, Math.ceil(hv.length * 0.1));
    const tipC = far.reduce((t, [, i]) => t.add(pos(i)), new T.Vector3()).divideScalar(far.length);
    const d = tipC.clone().sub(wrist).normalize();
    const C = new T.Matrix3(), e = C.elements, mean = hv.reduce((t, i) => t.add(pos(i)), new T.Vector3()).divideScalar(hv.length);
    for (const i of hv) { const v = pos(i).sub(mean); v.sub(d.clone().multiplyScalar(v.dot(d))); const a = [v.x, v.y, v.z]; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) e[c * 3 + r] += a[r] * a[c]; }
    let w = new T.Vector3(0, 0, 1); for (let it = 0; it < 60; it++) { w = w.applyMatrix3(C); w.sub(d.clone().multiplyScalar(w.dot(d))).normalize(); }
    // hanging hands: the thumb is in front (+Z), the back of the hand faces out
    const tdir = w.z < 0 ? w.clone().negate() : w.clone();
    let bdir = d.clone().cross(tdir).normalize(); if (bdir.x * (wrist.x - spineX) < 0) bdir.negate();
    const tOf = (p) => p.clone().sub(wrist).dot(d);
    let Lfig = 0; for (const i of hv) Lfig = Math.max(Lfig, tOf(pos(i)));
    // a real hand is about a tenth of the body's height (the model's own ran a little short)
    Lfig = Math.max(Lfig, 0.107 * figH);
    let wFig = 0; for (const i of hv) { const p = pos(i); const t = tOf(p); if (t > 0.2 * Lfig && t < 0.42 * Lfig) wFig = Math.max(wFig, Math.abs(p.clone().sub(wrist).dot(tdir))); }
    // cut the old hand off just past the wrist
    // cut on the forearm just before the wrist (the old hand already flares out at the wrist)
    const tCut = -0.04 * Lfig, tW = 0.03 * Lfig;
    const foI = [names.indexOf('foreArm.' + S), names.indexOf('foreArm_rotate.' + S)].filter((k) => k >= 0);
    const armW = (i) => { let w = 0; for (let k = 0; k < 4; k++) { const b = si0.getComponent(i, k); if (b === hi || foI.includes(b)) w += sw0.getComponent(i, k); } return w; };
    const radial = (p) => { const v = p.clone().sub(wrist); return v.sub(d.clone().multiplyScalar(v.dot(d))).length(); };
    const removed = new Set();
    for (let t = 0; t < idx0.length / 3; t++) {
      if (!keep[t]) continue;
      const vs = [idx0[t * 3], idx0[t * 3 + 1], idx0[t * 3 + 2]];
      if (vs.every((v) => armW(v) > 0.5 && radial(pos(v)) < 0.45 * Lfig) && vs.reduce((s2, v) => s2 + tOf(pos(v)), 0) / 3 > tCut) { keep[t] = 0; removed.add(t); }
    }
    // the open edge left on the forearm (by position: the mesh may have split vertices)
    const pk = (i) => { const p = pos(i); return Math.round(p.x * 20000) + ',' + Math.round(p.y * 20000) + ',' + Math.round(p.z * 20000); };
    const edgeUse = new Map(), rep = new Map();
    for (let t = 0; t < idx0.length / 3; t++) {
      if (!keep[t]) continue;
      for (let k = 0; k < 3; k++) {
        const a = idx0[t * 3 + k], b = idx0[t * 3 + (k + 1) % 3], ka = pk(a), kb = pk(b);
        if (!rep.has(ka)) rep.set(ka, a); if (!rep.has(kb)) rep.set(kb, b);
        const key = ka < kb ? ka + '|' + kb : kb + '|' + ka; edgeUse.set(key, (edgeUse.get(key) || 0) + 1);
      }
    }
    const ring0 = new Set(); for (const [key, n] of edgeUse) if (n === 1) { const [ka, kb] = key.split('|'); for (const k of [ka, kb]) { const v = rep.get(k), t = tOf(pos(v)); if (t > -0.2 * Lfig && t < tCut + 0.15 * Lfig && pos(v).distanceTo(wrist) < 0.6 * Lfig) ring0.add(k); } }
    const oldRing = [...ring0].map((k) => rep.get(k));
    if (oldRing.length < 6) { for (const t of removed) keep[t] = 1; continue; }
    // flatten that edge into one clean ring across the arm (every copy of each point moves)
    const ringT = oldRing.reduce((a2, i) => a2 + tOf(pos(i)), 0) / oldRing.length, ringKeys = new Set(oldRing.map(pk));
    for (let i = 0; i < P0.count; i++) if (ringKeys.has(pk(i))) { const p = pos(i), dt = tOf(p) - ringT; P0.setXYZ(i, p.x - d.x * dt, p.y - d.y * dt, p.z - d.z * dt); }
    const oc = oldRing.reduce((t, i) => t.add(pos(i)), new T.Vector3()).divideScalar(oldRing.length);
    const rms = (list, f) => Math.sqrt(list.reduce((a2, v) => a2 + f(v) ** 2, 0) / list.length);
    const oB = rms(oldRing, (i) => pos(i).sub(oc).dot(bdir)), oT = rms(oldRing, (i) => pos(i).sub(oc).dot(tdir));
    // the new hand: scaled to the old one's length (and palm width), turned to its direction
    const s = Lfig - tW;
    const refW = (() => { let m = 0; for (let i = 0; i < RN; i++) if (RV[i * 3] > 0.2 && RV[i * 3] < 0.42 && lab[i] === -1) m = Math.max(m, Math.abs(RV[i * 3 + 2])); return m || 0.3; })();
    const kW = Math.max(0.8, Math.min(1.25, wFig / (refW * s)));
    const origin = oc.clone().add(d.clone().multiplyScalar(tW - tOf(oc)));
    // the new wrist takes the forearm's size and centre, blending into the hand's own shape
    const rr = ref.ring, cy = rr.reduce((a2, i) => a2 + RV[i * 3 + 1], 0) / rr.length, cz = rr.reduce((a2, i) => a2 + RV[i * 3 + 2], 0) / rr.length;
    const nB0 = rms(rr, (i) => RV[i * 3 + 1] - cy) * s * kW, nT0 = rms(rr, (i) => RV[i * 3 + 2] - cz) * s * kW;
    const M = (x, y, z) => {
      const k = sst(0, 0.2, x), fb = oB / nB0 + (1 - oB / nB0) * k, ft = oT / nT0 + (1 - oT / nT0) * k;
      const Y = cy * s * kW * k + (y - cy) * s * kW * fb, Z = cz * s * kW * k + (z - cz) * s * kW * ft;
      return origin.clone().add(d.clone().multiplyScalar(x * s)).add(bdir.clone().multiplyScalar(Y)).add(tdir.clone().multiplyScalar(Z));
    };
    const mirror = d.clone().cross(bdir).dot(tdir) < 0; // (fingers, back, thumb) left- or right-handed
    const NP = []; for (let i = 0; i < RN; i++) NP.push(M(RV[i * 3], RV[i * 3 + 1], RV[i * 3 + 2]));
    // finger joints at the reference's knuckles
    const defs = FINGER_ORDER.map((n) => { const f = ref.fingers[n]; const root = M(...f.root), tip = M(f.root[0] + f.ax[0] * f.len, f.root[1] + f.ax[1] * f.len, f.root[2] + f.ax[2] * f.len); const ax = tip.clone().sub(root); const len = ax.length(); ax.normalize(); return { n, root, ax, len, rad: f.rad * s * kW, split: f.split }; });
    for (const f of defs) {
      f.bi = []; let parent = bones[hi], parentInv = inverses[hi];
      for (let k = 0; k < 3; k++) {
        const pg = f.root.clone().add(f.ax.clone().multiplyScalar(f.len * f.split[k])), pb = pg.clone().applyMatrix4(mesh.bindMatrix);
        const world = handBind.clone().setPosition(pb), inv = world.clone().invert();
        const bn = new T.Bone(); bn.name = f.n + (k + 1) + S; bn.userData.name = f.n + (k + 1) + '.' + S;
        bn.position.copy(pb).applyMatrix4(parentInv); parent.add(bn);
        f.bi.push(bones.length); bones.push(bn); inverses.push(inv); parent = bn; parentInv = inv;
      }
    }
    // weights: palm → hand; each finger's vertices along its three joints (soft at each crease)
    const skinOf = (i) => {
      const p = NP[i], L = lab[i]; let best = null;
      defs.forEach((f, k) => {
        if (L >= 0 && L !== k) return;
        const v = p.clone().sub(f.root), sAl = v.dot(f.ax), r = v.sub(f.ax.clone().multiplyScalar(sAl)).length();
        if (L < 0 && (sAl < -0.1 * f.len || r > f.rad * 2.2)) return;
        if (!best || r / f.rad < best.q) best = { f, u: sAl / f.len, q: r / f.rad };
      });
      if (!best) return [[hi, 1]];
      const { f, u } = best, z = 0.06;
      const k1 = sst(-z, z, u - f.split[0]), k2 = sst(-z, z, u - f.split[1]), k3 = sst(-z, z, u - f.split[2]);
      const ws = [[hi, 1 - k1], [f.bi[0], k1 * (1 - k2)], [f.bi[1], k2 * (1 - k3)], [f.bi[2], k3]].filter(([, x]) => x > 1e-4);
      const tot = ws.reduce((a, [, x]) => a + x, 0); return ws.map(([b, x]) => [b, x / tot]);
    };
    // the nearest old hand vertex lends its other attributes (colour, uv…)
    const donor = oldRing[0];
    // faceted normals: faces meeting at under ~35° share a normal, sharper edges stay crisp
    const fn = []; for (let t = 0; t < RF.length; t += 3) { const a = NP[RF[t]], b = NP[RF[t + 1]], c = NP[RF[t + 2]]; let n = b.clone().sub(a).cross(c.clone().sub(a)); if (mirror) n.negate(); fn.push(n); }
    const vf = Array.from({ length: RN }, () => []); for (let t = 0; t < RF.length / 3; t++) for (let k = 0; k < 3; k++) vf[RF[t * 3 + k]].push(t);
    const skins = NP.map((_, i) => skinOf(i)), made = new Map();
    const vert = (i, t) => {
      const n0 = fn[t].clone().normalize(), n = new T.Vector3();
      for (const t2 of vf[i]) { const m = fn[t2].clone().normalize(); if (m.dot(n0) > 0.82) n.add(fn[t2]); }
      n.normalize(); const key = i + ':' + Math.round(n.x * 50) + ',' + Math.round(n.y * 50) + ',' + Math.round(n.z * 50);
      if (!made.has(key)) { made.set(key, P0.count + add.length); add.push({ src: donor, p: NP[i], n, skin: skins[i] }); }
      return made.get(key);
    };
    for (let t = 0; t < RF.length / 3; t++) { const a = vert(RF[t * 3], t), b = vert(RF[t * 3 + 1], t), c = vert(RF[t * 3 + 2], t); tris.push(...(mirror ? [a, c, b] : [a, b, c])); }
    // stitch: the forearm's open edge to the new hand's wrist ring, with two rings in between so
    // the wrist bends in a curve instead of folding at one line
    const ang = (p, c) => { const v = p.clone().sub(c); return Math.atan2(v.dot(tdir), v.dot(bdir)); };
    const ringN = ref.ring.map((i) => NP[i]), nc = ringN.reduce((t, p) => t.add(p.clone()), new T.Vector3()).divideScalar(ringN.length);
    const A = oldRing.map((i) => ({ p: pos(i), src: i, skin: null, a: ang(pos(i), oc) })).sort((x, y) => x.a - y.a);
    const B = ref.ring.map((i) => ({ p: NP[i], src: donor, skin: skins[i], a: ang(NP[i], nc) })).sort((x, y) => x.a - y.a);
    // a ring's point at any angle round the wrist (along its polygon)
    const onRing = (R, c, th) => {
      for (let k = 0; k < R.length; k++) {
        const a0 = R[k], a1 = R[(k + 1) % R.length]; let lo = a0.a, hi2 = a1.a; if (hi2 <= lo) hi2 += 2 * Math.PI;
        let t2 = th; if (t2 < lo) t2 += 2 * Math.PI;
        if (t2 >= lo && t2 <= hi2) { const f = (t2 - lo) / (hi2 - lo || 1); return a0.p.clone().lerp(a1.p, f); }
      }
      return R[0].p.clone();
    };
    const N = Math.max(A.length, B.length), rings = [A];
    for (const f of [1 / 3, 2 / 3]) {
      const R = [];
      for (let k = 0; k < N; k++) { const th = -Math.PI + (k + 0.5) * 2 * Math.PI / N; const p = onRing(A, oc, th).lerp(onRing(B, nc, th), f); R.push({ p, src: oldRing[0], skin: [[hi, 1]], a: th }); }
      rings.push(R);
    }
    rings.push(B);
    const bridgeV = (q) => { const idx = P0.count + add.length; add.push({ src: q.src, p: q.p, n: null, skin: q.skin, own: q.skin == null }); return idx; };
    const mid = oc.clone().add(origin).multiplyScalar(0.5);
    const zip = (A2, B2) => {
      const bt = []; let i = 0, j = 0; const nA = A2.length, nB = B2.length;
      const aAt = (k) => A2[k % nA].a + 2 * Math.PI * Math.floor(k / nA), bAt = (k) => B2[k % nB].a + 2 * Math.PI * Math.floor(k / nB);
      while (i < nA || j < nB) {
        const a0 = A2[i % nA], b0 = B2[j % nB];
        if (j >= nB || (i < nA && aAt(i + 1) < bAt(j + 1))) { bt.push([a0, A2[(i + 1) % nA], b0]); i++; } else { bt.push([a0, B2[(j + 1) % nB], b0]); j++; }
      }
      for (const [x, y, z] of bt) {
        let n = y.p.clone().sub(x.p).cross(z.p.clone().sub(x.p)); const out = x.p.clone().add(y.p).add(z.p).divideScalar(3).sub(mid); out.sub(d.clone().multiplyScalar(out.dot(d)));
        let o = [x, y, z]; if (n.dot(out) < 0) { o = [x, z, y]; n.negate(); }
        if (n.lengthSq() < 1e-14) continue;
        // smooth round shading across the wrist (each point's normal points straight out from the arm)
        const vs = o.map(bridgeV); for (const v of vs) { const q = add[v - P0.count].p.clone().sub(mid); q.sub(d.clone().multiplyScalar(q.dot(d))); add[v - P0.count].n = q.lengthSq() > 1e-12 ? q.normalize() : n.clone().normalize(); } tris.push(...vs);
      }
    };
    for (let k = 0; k + 1 < rings.length; k++) zip(rings[k], rings[k + 1]);
    // the wrist's weights are spread later, once the whole mesh is built
    const fr = names.indexOf('foreArm_rotate.' + S) >= 0 ? names.indexOf('foreArm_rotate.' + S) : names.indexOf('foreArm.' + S);
    const midK = defs.find((f) => f.n === 'middle');
    wristInfo.push({ hi, fr, fo: names.indexOf('foreArm.' + S), wrist: wrist.clone(), d: d.clone(), Lk: Math.max(1e-6, tOf(midK.root)), bi: new Set([hi, ...defs.flatMap((f) => f.bi)]) });
    done++;
  }
  if (!done) return false;
  // build the new geometry: kept triangles + the new hands
  const total = P0.count + add.length, g = new T.BufferGeometry();
  for (const name of attrs) {
    const a = g0.attributes[name], is = a.itemSize, arr = new a.array.constructor(total * is); arr.set(a.array.subarray(0, P0.count * is));
    for (let k = 0; k < add.length; k++) for (let c = 0; c < is; c++) arr[(P0.count + k) * is + c] = a.array[add[k].src * is + c];
    g.setAttribute(name, new T.BufferAttribute(arr, is, a.normalized));
  }
  const Pn = g.attributes.position, Nn = g.attributes.normal, SI = g.attributes.skinIndex, SW = g.attributes.skinWeight;
  add.forEach((v, k) => {
    const i = P0.count + k; Pn.setXYZ(i, v.p.x, v.p.y, v.p.z); if (Nn && v.n) Nn.setXYZ(i, v.n.x, v.n.y, v.n.z);
    if (!v.own) { const sk2 = v.skin.slice().sort((p, q) => q[1] - p[1]).slice(0, 4); for (let c = 0; c < 4; c++) { SI.setComponent(i, c, sk2[c] ? sk2[c][0] : 0); SW.setComponent(i, c, sk2[c] ? sk2[c][1] : 0); } }
  });
  if (SI.array.constructor !== Uint16Array && bones.length > 255) g.setAttribute('skinIndex', new T.Uint16BufferAttribute(Array.from(SI.array), 4));
  const index = []; for (let t = 0; t < idx0.length / 3; t++) if (keep[t]) index.push(idx0[t * 3], idx0[t * 3 + 1], idx0[t * 3 + 2]);
  index.push(...tris);
  g.setIndex(index);
  for (const [name, list] of Object.entries(g0.morphAttributes || {})) g.morphAttributes[name] = list.map((a) => { const arr = new a.array.constructor(total * a.itemSize); arr.set(a.array); return new T.BufferAttribute(arr, a.itemSize); });
  // across the wrist the skin follows the forearm less and the hand more, gradually (about a third
  // of the palm's length up the forearm to a little way into the palm), as in game-ready arm rigs
  for (const W of wristInfo) {
    if (W.fr < 0) continue;
    for (let i = 0; i < total; i++) {
      const u = new T.Vector3(Pn.getX(i), Pn.getY(i), Pn.getZ(i)).sub(W.wrist).dot(W.d) / W.Lk;
      if (u < -0.4 || u > 0.2) continue;
      const ws = []; let hand = 0, arm = 0, other = 0;
      for (let c = 0; c < 4; c++) { const b = g.attributes.skinIndex.getComponent(i, c), x = g.attributes.skinWeight.getComponent(i, c); if (x <= 0) continue; ws.push([b, x]); if (b === W.hi) hand += x; else if (b === W.fr || b === W.fo) arm += x; else if (W.bi.has(b)) other += x; else other += x; }
      if (hand + arm < 0.5) continue; // another limb, or the fingers
      if (!ws.some(([b]) => b === W.hi || b === W.fr || b === W.fo)) continue;
      const h = sst(-0.32, 0.1, u), T2 = hand + arm, out = new Map();
      for (const [b, x] of ws) if (b !== W.hi && b !== W.fr && b !== W.fo) out.set(b, (out.get(b) || 0) + x);
      out.set(W.hi, T2 * h); out.set(W.fr, (out.get(W.fr) || 0) + T2 * (1 - h));
      const top = [...out].filter(([, x]) => x > 1e-4).sort((p, q) => q[1] - p[1]).slice(0, 4), tot = top.reduce((a2, [, x]) => a2 + x, 0) || 1;
      for (let c = 0; c < 4; c++) { g.attributes.skinIndex.setComponent(i, c, top[c] ? top[c][0] : 0); g.attributes.skinWeight.setComponent(i, c, top[c] ? top[c][1] / tot : 0); }
    }
  }
  g.userData = { ...g0.userData };
  mesh.geometry = g;
  mesh.bind(new T.Skeleton(bones, inverses), mesh.bindMatrix.clone());
  return true;
}

function addPlanarFingers(mesh) {
  const g = mesh.geometry = mesh.geometry.clone(), P = g.attributes.position, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
  const sk = mesh.skeleton, base = (n) => (n || '').replace(/_\d+$/, '');
  const names = sk.bones.map((bn) => base(bn.userData.name || bn.name));
  const bindInv = new T.Matrix4().copy(mesh.bindMatrix).invert();
  const bones = sk.bones.slice(), inverses = sk.boneInverses.map((m) => m.clone());
  const idx = g.index ? g.index.array : null, nTri = (idx ? idx.length : P.count) / 3;
  const pos = (i) => new T.Vector3().fromBufferAttribute(P, i);
  const key = (i) => Math.round(P.getX(i) * 5000) + ',' + Math.round(P.getY(i) * 5000) + ',' + Math.round(P.getZ(i) * 5000);
  const sst = (a, c, x) => { const t = Math.max(0, Math.min(1, (x - a) / (c - a))); return t * t * (3 - 2 * t); };
  const newSI = Array.from(si.array), newSW = Array.from(sw.array);
  for (const S of ['L', 'R']) {
    const hi = names.indexOf('hand.' + S); if (hi < 0) continue;
    const hv = []; // vertices that follow this hand
    for (let i = 0; i < P.count; i++) { let w = 0; for (let k = 0; k < 4; k++) if (si.getComponent(i, k) === hi) w += sw.getComponent(i, k); if (w > 0.5) hv.push(i); }
    if (hv.length < 40) continue;
    const handBind = inverses[hi].clone().invert(), wrist = new T.Vector3().setFromMatrixPosition(handBind).applyMatrix4(bindInv);
    // along the hand: wrist → fingertips
    const far = hv.map((i) => [pos(i).distanceTo(wrist), i]).sort((p, q) => q[0] - p[0]).slice(0, Math.ceil(hv.length * 0.12));
    const tipC = far.reduce((t, [, i]) => t.add(pos(i)), new T.Vector3()).divideScalar(far.length);
    // the hand's long axis: the direction its vertices spread most (power iteration on their
    // covariance), pointing from the wrist to the fingertips
    const mean = hv.reduce((t, i) => t.add(pos(i)), new T.Vector3()).divideScalar(hv.length), C = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (const i of hv) { const v = pos(i).sub(mean), a3 = [v.x, v.y, v.z]; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r * 3 + c] += a3[r] * a3[c]; }
    let d = tipC.clone().sub(wrist).normalize();
    for (let it = 0; it < 40; it++) d.set(C[0] * d.x + C[1] * d.y + C[2] * d.z, C[3] * d.x + C[4] * d.y + C[5] * d.z, C[6] * d.x + C[7] * d.y + C[8] * d.z).normalize();
    if (d.dot(tipC.clone().sub(wrist)) < 0) d.negate();
    const tOf = (i) => pos(i).sub(wrist).dot(d), ts = hv.map(tOf), t0 = Math.min(...ts), t1 = Math.max(...ts);
    const comps = (cut, tv = ts) => { // connected pieces of the hand beyond a cut
      const lo = Math.min(...tv), hiT = Math.max(...tv);
      const ids = new Set(hv.filter((i, k) => tv[k] > lo + cut * (hiT - lo))), par = new Map(), find = (x) => { while (par.has(x) && par.get(x) !== x) x = par.get(x); return x; }, join = (x, y) => { x = find(x); y = find(y); if (x !== y) par.set(x, y); };
      const byPos = new Map(); for (const i of ids) { par.set(i, i); const k = key(i); if (byPos.has(k)) join(i, byPos.get(k)); else byPos.set(k, i); }
      for (let t = 0; t < nTri; t++) { const tri = [0, 1, 2].map((k) => (idx ? idx[t * 3 + k] : t * 3 + k)).filter((v) => ids.has(v)); for (let k = 1; k < tri.length; k++) join(tri[k], tri[0]); }
      const out = new Map(); for (const i of ids) { const r = find(i); if (!out.has(r)) out.set(r, []); out.get(r).push(i); }
      return [...out.values()].sort((p, q) => q.length - p.length);
    };
    let fingers = null; for (const c of [0.6, 0.65, 0.55, 0.7]) { const cs = comps(c).filter((x) => x.length >= 8); if (cs.length === 4) { fingers = cs; break; } }
    if (!fingers) continue;
    const inFinger = new Set(fingers.flat());
    // the thumb: the piece that stands apart from the fingers at a lower cut (the biggest such piece)
    let thumb = null;
    // (measured along the wrist → fingertips line, then along the wrist → middle-of-the-hand line:
    // a thumb held close to the palm only separates on one of them)
    const cAll = hv.reduce((t, i) => t.add(pos(i)), new T.Vector3()).divideScalar(hv.length), d2 = cAll.sub(wrist).normalize(), ts2 = hv.map((i) => pos(i).sub(wrist).dot(d2));
    search: for (const tv of [ts, ts2]) for (const c of [0.4, 0.35, 0.45, 0.3, 0.5, 0.25, 0.2, 0.15]) { const cs = comps(c, tv).filter((x) => x.length >= 6 && x.length < hv.length * 0.25 && !x.some((i) => inFinger.has(i))); if (cs.length) { thumb = cs[0]; break search; } }
    const cen = (list) => list.reduce((t, i) => t.add(pos(i)), new T.Vector3()).divideScalar(list.length);
    const ref = thumb ? cen(thumb) : null;
    // index is the finger nearest the thumb
    const order = fingers.map((f) => [f, cen(f)]);
    if (ref) order.sort((p, q) => p[1].distanceTo(ref) - q[1].distanceTo(ref));
    const defs = [];
    const axisOf = (list, back) => { // a line through the piece: from its near end to its far end, extended back to the knuckle
      const c = cen(list); let ax = new T.Vector3();
      for (const i of list) { const v = pos(i).sub(c); if (v.dot(d) < 0) v.negate(); ax.add(v); }
      ax.normalize(); const ss = list.map((i) => pos(i).sub(c).dot(ax)), s0 = Math.min(...ss), s1 = Math.max(...ss), len = (s1 - s0) * (1 + back);
      const tip = c.clone().add(ax.clone().multiplyScalar(s1)), root = tip.clone().sub(ax.clone().multiplyScalar(len));
      const rad = list.map((i) => { const v = pos(i).sub(c); return v.sub(ax.clone().multiplyScalar(v.dot(ax))).length(); }).sort((p, q) => p - q)[Math.floor(list.length * 0.7)];
      return { root, ax, len, rad };
    };
    ['index', 'middle', 'ring', 'pinky'].forEach((n, k) => defs.push({ n, ...axisOf(order[k][0], 0.55), split: [0, 0.45, 0.74] }));
    if (thumb) defs.push({ n: 'thumb', ...axisOf(thumb, 0.9), split: [0, 0.42, 0.72] });
    // bones: three per finger, oriented like the hand bone
    for (const f of defs) {
      f.bi = []; let parent = bones[hi], parentInv = inverses[hi];
      for (let k = 0; k < 3; k++) {
        const pg = f.root.clone().add(f.ax.clone().multiplyScalar(f.len * f.split[k])), pb = pg.clone().applyMatrix4(mesh.bindMatrix);
        const world = handBind.clone().setPosition(pb), inv = world.clone().invert();
        const bn = new T.Bone(); bn.name = f.n + (k + 1) + S; bn.userData.name = f.n + (k + 1) + '.' + S;
        bn.position.copy(pb).applyMatrix4(parentInv); parent.add(bn);
        f.bi.push(bones.length); bones.push(bn); inverses.push(inv); parent = bn; parentInv = inv;
      }
    }
    // re-skin: the hand's share of each vertex moves to the finger segment it lies on
    for (const i of hv) {
      const p = pos(i); let best = null;
      for (const f of defs) {
        const v = p.clone().sub(f.root), sAl = v.dot(f.ax), r = v.sub(f.ax.clone().multiplyScalar(sAl)).length();
        if (sAl < -0.12 * f.len || sAl > f.len * 1.25 || r > f.rad * 1.9) continue;
        if (!best || r / f.rad < best.q) best = { f, s: sAl / f.len, q: r / f.rad };
      }
      if (!best) continue;
      const { f, s: u } = best, z = 0.07;
      // weights of [hand, seg1, seg2, seg3] at u (0 = knuckle … 1 = tip)
      const k1 = sst(-z, z, u - f.split[0]), k2 = sst(-z, z, u - f.split[1]), k3 = sst(-z, z, u - f.split[2]);
      const wseg = [1 - k1, k1 * (1 - k2), k2 * (1 - k3), k3];
      const inf = new Map(); let wh = 0;
      for (let k = 0; k < 4; k++) { const b = si.getComponent(i, k), w = sw.getComponent(i, k); if (b === hi) wh += w; else if (w > 0) inf.set(b, (inf.get(b) || 0) + w); }
      inf.set(hi, wh * wseg[0]); f.bi.forEach((b, k) => inf.set(b, wh * wseg[k + 1]));
      const top = [...inf].filter(([, w]) => w > 1e-4).sort((p2, q2) => q2[1] - p2[1]).slice(0, 4), tot = top.reduce((t, [, w]) => t + w, 0) || 1;
      for (let k = 0; k < 4; k++) { newSI[i * 4 + k] = top[k] ? top[k][0] : 0; newSW[i * 4 + k] = top[k] ? top[k][1] / tot : 0; }
    }
  }
  if (bones.length === sk.bones.length) return;
  g.setAttribute('skinIndex', new T.Uint16BufferAttribute(newSI, 4));
  g.setAttribute('skinWeight', new T.Float32BufferAttribute(newSW, 4));
  mesh.bind(new T.Skeleton(bones, inverses), mesh.bindMatrix.clone());
}

// body shape: every change is a function of the vertex position only (around the bones' axes
// and a few landmarks found on the mesh), so shared edges never split
function shapePlanar(mesh, b, H, inPlace = false) {
  const g = inPlace ? mesh.geometry : (mesh.geometry = mesh.geometry.clone()), P = g.attributes.position, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
  const bindInv = new T.Matrix4().copy(mesh.bindMatrix).invert(); // (bindMatrixInverse follows the mesh around the scene)
  const base = (n) => (n || '').replace(/_\d+$/, '');
  const names = mesh.skeleton.bones.map((bn) => base(bn.userData.name || bn.name));
  // a bone's place in the mesh's own (bind) space: from its bind matrix, not its place in the scene
  const at = (name) => { const k = names.indexOf(name); return k < 0 ? null : new T.Vector3().setFromMatrixPosition(mesh.skeleton.boneInverses[k].clone().invert()).applyMatrix4(bindInv); };
  // weight of the bones a test picks: the test is run once per bone (not per point and weight),
  // remembered by its text — tests that depend on a side / limb pass their own key
  // the weights never change while reshaping, so each test's weight per point is worked out once
  // for this mesh and kept with it
  const SI = si.array, SW = sw.array, wCache = (g.userData.wCache ||= new Map());
  const wOf = (v, test, key) => {
    let arr = key ? wCache.get(key) : null;
    if (!arr) {
      const m = new Uint8Array(names.length); for (let b2 = 0; b2 < names.length; b2++) m[b2] = names[b2] && test(names[b2]) ? 1 : 0;
      arr = new Float32Array(P.count);
      for (let i2 = 0, o = 0; i2 < P.count; i2++, o += 4) { let w = 0; for (let k = 0; k < 4; k++) if (m[SI[o + k]]) w += SW[o + k]; arr[i2] = w; }
      if (key) wCache.set(key, arr); else return arr[v];
    }
    return arr[v];
  };
  // slider 0…1 → −1…1. With "sliders only add" (the default) the stats that would cave the body
  // in (breasts, butt, chest, traps, muscles) don't go below the model's own shape; sizes and
  // proportions (head, hands, limb length…) still can
  if (b.noShrink) { b = { ...b }; for (const k of CAVE_IN) b[k] = Math.max(0.5, b[k] ?? 0.5); }
  const s = (x) => (x - 0.5) * 2;
  const gauss = (d, r) => Math.exp(-(d * d) / (r * r));
  const sst = (a, c, x) => { const t = Math.max(0, Math.min(1, (x - a) / (c - a))); return t * t * (3 - 2 * t); };
  const J = {}; for (const n of ['pelvis_torsoControl', 'lumbar1', 'lumbar2', 'ribcage', 'neck1', 'neck2', 'head', 'thigh.L', 'thigh.R', 'calf.L', 'calf.R', 'footControl.L', 'footControl.R', 'upperArm.L', 'upperArm.R', 'foreArm.L', 'foreArm.R', 'hand.L', 'hand.R', 'clavicle.L', 'clavicle.R']) J[n] = at(n);
  if (!J.ribcage || !J['thigh.L']) return;
  const fwd = 1; // the figures face +Z
  const spineX = J.ribcage.x, spineZ = (y) => J.lumbar1.z + (J.neck1.z - J.lumbar1.z) * Math.max(0, Math.min(1, (y - J.lumbar1.y) / (J.neck1.y - J.lumbar1.y)));
  // landmarks on the mesh: the front-most chest point and the back-most seat point of each side
  const lm = { breastL: null, breastR: null, buttL: null, buttR: null };
  const yB0 = J.ribcage.y + (J.neck1.y - J.ribcage.y) * 0.25, yB1 = J.ribcage.y + (J.neck1.y - J.ribcage.y) * 0.62;
  const v = new T.Vector3();
  for (let i = 0; i < P.count; i++) {
    v.fromBufferAttribute(P, i); const sd = v.x > spineX ? 'L' : 'R', ax = Math.abs(v.x - spineX);
    if (v.y > yB0 && v.y < yB1 && ax > 0.03 * H && ax < 0.075 * H) { const k = 'breast' + sd; if (!lm[k] || v.z * fwd > lm[k].z * fwd) lm[k] = v.clone(); }
    if (v.y < J.pelvis_torsoControl.y && v.y > J['thigh.L'].y - 0.07 * H && ax > 0.02 * H && ax < 0.09 * H) { const k = 'butt' + sd; if (!lm[k] || v.z * fwd < lm[k].z * fwd) lm[k] = v.clone(); }
  }
  // the top of the shoulder line, half-way from the neck to each shoulder joint (traps)
  for (const sd of ['L', 'R']) {
    const sj = J['upperArm.' + sd]; if (!sj || !J.neck2) continue;
    const xt = spineX + (sj.x - spineX) * 0.5;
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i);
      if (Math.abs(v.x - xt) > 0.015 * H || v.y > J.neck2.y + 0.03 * H || v.y < sj.y - 0.03 * H) continue;
      const k = 'trap' + sd; if (!lm[k] || v.y > lm[k].y) lm[k] = v.clone();
    }
  }
  // female breasts as semi-round balloons on the chest: per side, a sphere through a base circle
  // on the chest (Size widens it) and an apex in front of it (Volume pushes it out). The body is
  // the union of itself and the sphere: only what is inside the balloon moves out onto it, so the
  // middle of the chest and the skin around the breast don't change.
  const balloons = {};
  if (b.sex !== 'male') for (const sd0 of ['L', 'R']) {
    const br = lm['breast' + sd0]; if (!br) continue;
    const sd = Math.sign(br.x - spineX) || 1, bv = Math.max(0, s(b.breast)), bs = Math.max(0, s(b.breastSize));
    if (!bv && !bs) continue;
    // the chest's depth around this breast (where the model's own breast starts)
    const R0 = 0.055 * H; let zs = 0, nz = 0;
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i); if ((v.x - spineX) * sd <= 0) continue;
      const d = Math.hypot(v.x - br.x, (v.y - br.y) * 0.9); if (d < R0 * 1.0 || d > R0 * 1.3 || v.z < br.z - 0.12 * H) continue;
      if (wOf(i, (n) => n === 'ribcage', 'k0') < 0.5) continue;
      zs += v.z; nz++;
    }
    const zc = nz ? zs / nz : br.z - 0.5 * R0, p0 = Math.max(0.2 * R0, br.z - zc);
    const base = Math.min(R0 * (0.95 + 0.3 * bs), Math.abs(br.x - spineX) * 0.95);                       // radius of the base on the chest
    const proj = p0 * 0.9 + (0.038 * bv + 0.008 * bs) * H;      // how far the apex stands out
    const r = (base * base + proj * proj) / (2 * proj);          // sphere through base circle and apex
    const ax = new T.Vector3(sd * 0.28, -0.12, 1).normalize();   // breasts point a little out and down
    const apex = new T.Vector3(br.x + sd * 0.1 * base, br.y - 0.15 * base * (bv + bs) / 2, zc).addScaledVector(ax, proj);
    balloons[sd0] = { sd, r, C: apex.clone().addScaledVector(ax, -r), B0: apex.clone().addScaledVector(ax, -proj), ax, br, base };
  }
  const limb = (a, c) => { const A = J[a], B = J[c]; if (!A || !B) return null; const d = B.clone().sub(A), L = d.length(); return { A, d: d.divideScalar(L || 1), L }; };
  const LIMBS = [];
  for (const S of ['L', 'R']) LIMBS.push(
    { ax: limb('upperArm.' + S, 'foreArm.' + S), test: (n) => n === 'upperArm.' + S || n === 'upperArm_rotate.' + S, k: 1 + 0.3 * s(b.arms) + 0.2 * s(b.muscle) + 0.12 * s(b.fat), bulge: 0.16 * s(b.muscle) },
    { ax: limb('foreArm.' + S, 'hand.' + S), test: (n) => n === 'foreArm.' + S || n === 'foreArm_rotate.' + S, k: 1 + 0.3 * s(b.forearms) + 0.14 * s(b.muscle) + 0.1 * s(b.fat), bulge: 0.08 * s(b.muscle),
      // wrist width: the end of the forearm by the hand gets thicker / thinner (and the heel of the hand with it)
      prof: (u) => 0.45 * s(b.wrist ?? 0.5) * sst(0.5, 1.0, u), wristS: S },
    { ax: limb('thigh.' + S, 'calf.' + S), test: (n) => n === 'thigh.' + S, k: 1 + 0.3 * s(b.thighs) + 0.14 * s(b.muscle) + 0.16 * s(b.fat), bulge: 0.1 * s(b.muscle) },
    { ax: limb('calf.' + S, 'footControl.' + S), test: (n) => n === 'calf.' + S, k: 1 + 0.3 * s(b.calves) + 0.12 * s(b.muscle) + 0.1 * s(b.fat), bulge: 0.12 * s(b.muscle) });
  LIMBS.forEach((Lm, k) => { Lm.id = k; });
  const onSideL = (x) => sst(-0.004 * H, 0.03 * H, x - spineX), onSideR = (x) => sst(-0.004 * H, 0.03 * H, spineX - x);
  const dirB = new T.Vector3();
  const hipY = J['thigh.L'].y, waistY = J.lumbar2.y, chestY = (J.ribcage.y + J.neck1.y) / 2, shY = J['upperArm.L'].y;
  const c = new T.Vector3(), q = new T.Vector3(), pec = new T.Vector3(), C = new T.Vector3(), dv = new T.Vector3();
  // swell (amt > 0) or flatten the surface near L on the side facing dir (+1 front, −1 back):
  // points move away from a centre inside the body, so the result is round, not a spike;
  // `drop` moves that centre up, so the bottom fills more than the top
  const pad = (v, L, dir, r, amt, drop, w) => {
    if (!amt || (v.z - L.z) * dir < -0.9 * r) return;
    const dx = v.x - L.x, dy = (v.y - L.y) * 1.1, dz = (v.z - L.z) * 0.6, d2 = (dx * dx + dy * dy + dz * dz) / (r * r);
    if (d2 >= 1) return;
    const f = (1 - d2) * (1 - d2);
    C.set(L.x, L.y + drop * r, L.z - dir * 0.85 * r);
    dv.copy(v).sub(C); const len = dv.length(); if (len < 1e-6) return;
    v.addScaledVector(dv, amt * f * Math.min(1, w) / len);
  };
  // like pad, swelling along any direction N (unit vector)
  const N = new T.Vector3(), bAx = new T.Vector3(), q3 = new T.Vector3();
  const padV = (v, L, n, r, amt, w) => {
    if (!amt || w <= 0) return;
    dv.copy(v).sub(L); const along = dv.dot(n); if (along < -0.9 * r) return;
    const d2 = (dv.lengthSq() - along * along * 0.64) / (r * r); if (d2 >= 1) return;
    const f = (1 - d2) * (1 - d2);
    C.copy(L).addScaledVector(n, -0.85 * r);
    dv.copy(v).sub(C); const len = dv.length(); if (len < 1e-6) return;
    v.addScaledVector(dv, amt * f * Math.min(1, w) / len);
  };
  const roundPts = new Uint8Array(P.count);
  for (let i = 0; i < P.count; i++) {
    v.fromBufferAttribute(P, i);
    // limbs: thicker / thinner around their bone, muscles bulge mid-way
    for (const Lm of LIMBS) {
      if (Lm.wristS && Lm.ax) {
        const wH = wOf(i, (n) => n === 'hand.' + Lm.wristS, 'hand.' + Lm.wristS);
        if (wH > 0.01) {
          const t2 = q.copy(v).sub(Lm.ax.A).dot(Lm.ax.d) - Lm.ax.L; // past the wrist, along the forearm's line
          const f = 0.45 * s(b.wrist ?? 0.5) * (1 - sst(0, 0.35 * Lm.ax.L, t2)) * (t2 > -0.1 * Lm.ax.L ? 1 : 0);
          if (f) { c.copy(Lm.ax.d).multiplyScalar(Lm.ax.L + Math.max(0, t2)).add(Lm.ax.A); v.sub(c).multiplyScalar(1 + f * wH).add(c); }
        }
      }
      if (!Lm.ax) continue; const w = wOf(i, Lm.test, 'limb:' + Lm.id); if (w < 0.01) continue;
      const t = Math.max(0, Math.min(Lm.ax.L, q.copy(v).sub(Lm.ax.A).dot(Lm.ax.d)));
      c.copy(Lm.ax.d).multiplyScalar(t).add(Lm.ax.A);
      const kk = 1 + (Lm.k - 1 + Lm.bulge * Math.sin(Math.PI * t / Lm.ax.L) + (Lm.prof ? Lm.prof(t / Lm.ax.L) : 0)) * w;
      v.sub(c).multiplyScalar(kk).add(c);
    }
    // torso: around the spine line
    const wT = wOf(i, (n) => /^(pelvis|lumbar|ribcage|clavicle|neck)/.test(n), 'k1');
    if (wT > 0.01) {
      const y = v.y, sz = spineZ(y);
      let kx = 1, kz = 1;
      const gC = gauss(y - chestY, 0.1 * H), gW = gauss(y - waistY, 0.075 * H), gH = gauss(y - hipY, 0.085 * H), gS = gauss(y - shY, 0.06 * H);
      kx += (0.03 * s(b.chest) + 0.07 * s(b.muscle)) * gC; kz += (0.04 * s(b.chest) + 0.06 * s(b.muscle)) * gC * (v.z > sz ? 1 : 0.3);
      kx += (0.2 * s(b.waist) + 0.16 * s(b.fat) - 0.04 * s(b.muscle)) * gW; kz += (0.2 * s(b.waist) + 0.3 * s(b.fat)) * gW * (v.z > sz ? 1.25 : 0.7);
      kx += (0.22 * s(b.hips) + 0.1 * s(b.fat)) * gH; kz += 0.1 * s(b.fat) * gH;
      kx += 0.06 * s(b.muscle) * gS;
      v.x = spineX + (v.x - spineX) * (1 + (kx - 1) * wT); v.z = sz + (v.z - sz) * (1 + (kz - 1) * wT);
    }
    // breasts, pecs and seat: soft rounded pads that swell from a point inside the body, only
    // where that fat / muscle sits (not the whole torso), and only on the torso / thighs
    // breasts: only the ribcage's own skin (never the shoulders, arms or collar), and only inside
    // the breast's own footprint. Size = how wide the breast is, volume = how far it stands out.
    const wB = wOf(i, (n) => /^(ribcage|lumbar)/.test(n), 'k2'), wSeat = wOf(i, (n) => /^(pelvis|lumbar1|thigh)/.test(n), 'k3');
    for (const sd of ['L', 'R']) {
      const br = lm['breast' + sd], bt = lm['butt' + sd];
      const onSide = sd === 'L' ? onSideL : onSideR;
      const bal = balloons[sd];
      if (bal && wB > 0.01) {
        // the breast's surface: a round shape a little fuller and lower at the bottom (a soft
        // teardrop, not a ball). Points inside it move out onto it; points just outside are lifted
        // a little too, so it blends into the chest instead of sitting on it with a hard edge.
        if ((v.x - spineX) * bal.sd > Math.abs(bal.br.x - spineX) * 0.12 && q3.copy(v).sub(bal.B0).dot(bal.ax) > -0.6 * bal.base) {
          // worked out in a space squashed a little at the bottom (so the real shape hangs lower)
          const ps = dv.copy(v).sub(bal.C), bs3 = q3.copy(bal.B0).sub(bal.C); ps.y *= ps.y < 0 ? 0.82 : 1.08; bs3.y *= bs3.y < 0 ? 0.82 : 1.08;
          // from the base of the breast on the chest, out through this point to the balloon's skin
          const dir = dirB.copy(ps).sub(bs3), dist = dir.length();
          if (dist > 1e-6) {
            dir.divideScalar(dist);
            const bb = bs3.dot(dir), cc = bs3.lengthSq() - bal.r * bal.r, disc = bb * bb - cc;
            if (disc > 0) {
              const t = -bb + Math.sqrt(disc), r = bal.r, f = 0.16 * r, d = t - dist;
              if (t > 0 && d > -3 * f) {
                const sp = (x) => 0.5 * (x + Math.sqrt(x * x + f * f)); // smooth max(x, 0)
                const push = sp(d) - sp(-3 * f) * (1 - Math.max(0, Math.min(1, (d + 3 * f) / (6 * f))));
                const W = Math.min(1, wOf(i, (n) => /^(ribcage|lumbar2)/.test(n), 'k4')) * onSide(v.x);
                ps.addScaledVector(dir, Math.max(0, push) * W);
                ps.y /= ps.y < 0 ? 0.82 : 1.08;
                v.copy(bal.C).add(ps); roundPts[i] = 1;
              }
            }
          }
        }
      } else if (br && wB > 0.01 && v.z > br.z - 0.1 * H && b.sex === 'male') {
        // a breast is swollen like a dome around its own axis (pointing forward, a bit out and
        // down): points move outward from a centre inside the chest, most at the front, fading to
        // nothing at the edge of a cone, so it grows from the front and the side alike. Size =
        // how wide the cone is, Volume = how far it swells. The cone is shallower above the
        // landmark (the upper chest stays) and stops short of the middle (no merging).
        const fem = b.sex !== 'male', R0 = (fem ? 0.06 : 0.065) * H, sd = Math.sign(br.x - spineX) || 1, wR = wOf(i, (n) => n === 'ribcage', 'k5');
        bAx.set(sd * 0.22, -0.12, 1).normalize();
        C.copy(br).addScaledVector(bAx, -0.95 * R0);
        dv.copy(v).sub(C); const len = dv.length();
        if (len > 1e-6 && len < 2.2 * R0) {
          const cos = dv.dot(bAx) / len, up = v.y > br.y;
          const half = Math.min(1.35, 1.0 * (1 + 0.3 * Math.max(0, s(b.breastSize)))) * (up ? 0.75 : 1.0);
          const w0 = sst(Math.cos(half), 1, cos);
          const inner = (v.x - spineX) * sd < Math.abs(br.x - spineX) * 0.18 ? 0 : 1;
          const bv = Math.max(0, s(b.breast)), bs = Math.max(0, s(b.breastSize)); // the model's own breasts are the smallest
          const amt = (fem ? 0.042 * bv + 0.014 * bs : 0.02 * bv + 0.008 * bs + 0.01 * Math.max(0, s(b.muscle))) * H;
          // nothing below the fold under the breast (the ribs and belly stay), and less toward the middle
          const below = 1 - sst(0.55 * R0, 1.0 * R0, br.y - v.y), mid = sst(0.18, 0.55, ((v.x - spineX) * sd) / Math.max(1e-4, Math.abs(br.x - spineX)));
          const w = w0 * w0 * Math.min(1, wR) * onSide(v.x) * inner * below * (v.y < br.y ? mid : 1) * (1 - sst(1.4 * R0, 2.2 * R0, len));
          if (amt && w > 0) {
            v.addScaledVector(dv, amt * w / len);
            if (fem && amt > 0) v.y -= amt * w * 0.15 * (up ? 0.3 : 1); // weight: fuller underneath
          }
        }
      }
      // pecs / upper chest (the Chest slider): a flatter pad higher up and toward the middle
      if (br && wT > 0.01) { pec.set(spineX + (br.x - spineX) * 0.75, br.y + 0.05 * H, br.z - 0.012 * H); pad(v, pec, 1, 0.085 * H, (0.022 * s(b.chest) + 0.008 * s(b.muscle)) * H, 0, wT * onSide(v.x)); }
      // seat: each cheek only on its own side (fading to nothing at the cleft); size and volume
      if (bt && wSeat > 0.01) {
        const r = 0.08 * H * (1 + 0.4 * s(b.buttSize)), amt = (0.03 * s(b.butt) + 0.008 * s(b.fat) + 0.008 * s(b.buttSize)) * H;
        const m = onSide(v.x) * (1 - sst(bt.y + 0.55 * r, bt.y + 0.9 * r, v.y));
        if (m > 0) pad(v, bt, -1, r, amt, 0.25, wSeat * m);
      }
    }
    // hips and seat carry into the top of the thighs
    const wTh = wOf(i, (n) => /^thigh/.test(n), 'k6');
    if (wTh > 0.01) {
      const gH = gauss(v.y - hipY, 0.085 * H), sd = v.x > spineX ? 'L' : 'R', bt = lm['butt' + sd], hx = J['thigh.' + sd].x;
      if (Math.abs(v.x - spineX) > Math.abs(hx - spineX)) v.x = hx + (v.x - hx) * (1 + 0.45 * s(b.hips) * gH * wTh);
    }
    // neck thickness; head, hands and feet scale about their own joint
    // shoulder width: the arm (and the outer end of the collarbone) moves outward
    {
      const sd = v.x > spineX ? 1 : -1, S = sd > 0 ? 'L' : 'R', sj = J['upperArm.' + S];
      const amt = (0.045 * s(b.shoulders) + 0.008 * s(b.muscle)) * H;
      if (amt && sj) {
        const wArm = wOf(i, (n) => n.endsWith('.' + S) && /^(upperArm|foreArm|hand|thumb|index|middle|ring|pinky)/.test(n), 'arm.' + S), wCl = wOf(i, (n) => n === 'clavicle.' + S, 'clav.' + S);
        // the torso around the shoulder follows part-way, fading toward the neck and below the armpit
        const wTo = wOf(i, (n) => /^(ribcage|lumbar2)/.test(n), 'k7');
        // nothing moves at the neck; the full amount at the shoulder joint and beyond
        const xf = sst(0.035 * H, Math.abs(sj.x - spineX), Math.abs(v.x - spineX));
        const tor = wTo * Math.max(0, 1 - Math.abs(v.y - sj.y) / (0.09 * H));
        v.x += sd * amt * Math.min(1, wArm + (0.8 * wCl + 0.6 * tor) * xf);
      }
      // traps: the slope from the neck to the shoulder rises and thickens toward the back
      const tp = lm['trap' + S], ta = (0.032 * s(b.traps ?? 0.5) + 0.008 * s(b.muscle)) * H;
      if (tp && ta) { N.set(sd * 0.15, 1, -0.45).normalize(); padV(v, tp, N, 0.07 * H, ta, wOf(i, (n) => /^(ribcage|neck1|clavicle)/.test(n), 'k8')); }
    }
    const wN = wOf(i, (n) => /^neck/.test(n), 'k9'); if (wN > 0.01) { const kk = 1 + (0.3 * s(b.neck) + 0.12 * s(b.muscle)) * wN, sz = J.neck1.z; v.x = spineX + (v.x - spineX) * kk; v.z = sz + (v.z - sz) * kk; }
    const wHd = wOf(i, (n) => n === 'head', 'k10'); if (wHd > 0.01 && J.head) { const kk = 1 + 0.25 * s(b.head) * wHd; v.sub(J.head).multiplyScalar(kk).add(J.head); }
    for (const S of ['L', 'R']) {
      const wHa = wOf(i, (n) => n === 'hand.' + S || (/^(thumb|index|middle|ring|pinky)\d\./.test(n) && n.endsWith('.' + S)), 'handF.' + S); if (wHa > 0.01 && J['hand.' + S]) { const kk = 1 + 0.3 * s(b.hands) * wHa; v.sub(J['hand.' + S]).multiplyScalar(kk).add(J['hand.' + S]); }
      const wF = wOf(i, (n) => /^foot/.test(n) && n.endsWith('.' + S), 'foot.' + S); if (wF > 0.01 && J['footControl.' + S]) { const o = J['footControl.' + S], kk = 1 + 0.3 * s(b.feet) * wF, y0 = v.y; v.sub(o).multiplyScalar(kk).add(o); v.y = y0 * (1 + (kk - 1) * 0.5); }
    }
    P.setXYZ(i, v.x, v.y, v.z);
  }
  // musculature: more defined — the model's own muscle forms (the difference between its
  // surface and a smoothed copy of it) are deepened; the head, hands and feet are left alone
  // Muscle definition adds to (or, below base, takes from) what musculature brings
  const kD = Math.max(-0.6, Math.min(1.7, (s(b.muscle) > 0 ? 0.65 : 0.5) * s(b.muscle) + 1.0 * s(b.define ?? 0.5)));
  if (Math.abs(kD) > 1e-4 && g.userData.adj) {
    const { keyOf, adj, members } = g.userData.adj, K = members.length;
    let detail = g.userData.detail;
    if (!detail) {
      const base = g.userData.basePos, cur = new Float32Array(K * 3);
      for (let k = 0; k < K; k++) { const i = members[k][0]; cur[k * 3] = base[i * 3]; cur[k * 3 + 1] = base[i * 3 + 1]; cur[k * 3 + 2] = base[i * 3 + 2]; }
      let sm = cur.slice();
      for (let it = 0; it < 3; it++) {
        const nx = sm.slice();
        for (let k = 0; k < K; k++) { const nb = adj[k]; if (!nb.length) continue; let ax = 0, ay = 0, az = 0; for (const q2 of nb) { ax += sm[q2 * 3]; ay += sm[q2 * 3 + 1]; az += sm[q2 * 3 + 2]; } const m = nb.length; nx[k * 3] = (sm[k * 3] + ax / m) / 2; nx[k * 3 + 1] = (sm[k * 3 + 1] + ay / m) / 2; nx[k * 3 + 2] = (sm[k * 3 + 2] + az / m) / 2; }
        sm = nx;
      }
      detail = new Float32Array(K * 3); for (let j = 0; j < K * 3; j++) detail[j] = cur[j] - sm[j];
      // only the gentle forms: big jumps (open edges, seams, tips) would turn into spikes
      const cap = 0.006 * H;
      for (let k = 0; k < K; k++) { const l = Math.hypot(detail[k * 3], detail[k * 3 + 1], detail[k * 3 + 2]); const f = l > cap ? Math.max(0, 2 * cap - l) / l : 1; detail[k * 3] *= f; detail[k * 3 + 1] *= f; detail[k * 3 + 2] *= f; }
      g.userData.detail = detail;
    }
    for (let i = 0; i < P.count; i++) {
      const wSkip = wOf(i, (n) => /^(head|neck|hand|thumb|index|middle|ring|pinky|foot|toe)/.test(n), 'k11');
      let w = (1 - Math.min(1, wSkip)) * (roundPts[i] ? 0 : 1);
      if (b.sex !== 'male' && w > 0) { v.fromBufferAttribute(P, i); for (const sd2 of ['L', 'R']) { const brp = lm['breast' + sd2]; if (brp) { const dd = Math.hypot(v.x - brp.x, v.y - brp.y); w *= sst(0.06 * H, 0.085 * H, dd); if (dd < 0.075 * H && v.z > brp.z - 0.06 * H) roundPts[i] = 1; } } } // breasts stay smooth
      // the seat stays round too: definition would cut it into flat planes
      if (w > 0) { v.fromBufferAttribute(P, i); for (const sd2 of ['L', 'R']) { const bt = lm['butt' + sd2]; if (bt && v.z * fwd < J.pelvis_torsoControl.z * fwd) { const dd = Math.hypot(v.x - bt.x, (v.y - bt.y) * 0.8); w *= sst(0.07 * H, 0.1 * H, dd); if (dd < 0.08 * H) roundPts[i] = 1; } } }
      if (w < 0.01) continue;
      const k = keyOf[i];
      P.setXYZ(i, P.getX(i) + detail[k * 3] * kD * w, P.getY(i) + detail[k * 3 + 1] * kD * w, P.getZ(i) + detail[k * 3 + 2] * kD * w);
    }
  }
  P.needsUpdate = true; g.computeBoundingBox(); g.computeBoundingSphere();
  smoothMovedNormals(g, roundPts, H);
}
// the mesh as points (copies of a corner merged) and which points are joined by an edge
function pointGraph(g) {
  const P = g.attributes.position, idx = g.index.array, n = P.count, ids = new Map(), keyOf = new Int32Array(n), members = [];
  for (let i = 0; i < n; i++) {
    const k = Math.round(P.getX(i) * 1e5) + ',' + Math.round(P.getY(i) * 1e5) + ',' + Math.round(P.getZ(i) * 1e5);
    let id = ids.get(k); if (id == null) { id = members.length; ids.set(k, id); members.push([]); }
    keyOf[i] = id; members[id].push(i);
  }
  const sets = members.map(() => new Set());
  for (let t = 0; t < idx.length; t += 3) for (let j = 0; j < 3; j++) { const a = keyOf[idx[t + j]], b = keyOf[idx[t + (j + 1) % 3]]; if (a !== b) { sets[a].add(b); sets[b].add(a); } }
  return { keyOf, members, adj: sets.map((x) => [...x]) };
}

// the model keeps its own (planar) normals; where the shape was changed a lot (bigger breasts…)
// they no longer fit, so there the normals are worked out again from the new surface, smooth
function smoothMovedNormals(g, smw, H) {
  const P = g.attributes.position, Nr = g.attributes.normal, idx = g.index && g.index.array, base = g.userData.basePos;
  if (!idx || !base) return;
  const n = P.count, moved = new Float32Array(n); let any = false;
  for (let i = 0; i < n; i++) { const d = Math.hypot(P.getX(i) - base[i * 3], P.getY(i) - base[i * 3 + 1], P.getZ(i) - base[i * 3 + 2]); moved[i] = d; if (d > 0.0005 * H) any = true; }
  if (!any) return;
  const kOf = g.userData.adj && g.userData.adj.keyOf;
  // rounded breasts: shared across the copies of a corner (smooth); everywhere else per corner
  // copy, so the model's planes and hard edges stay crisp
  const key = (i) => (smw && smw[i] && kOf ? 'k' + kOf[i] : i);
  const acc = new Map(), a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3(), fn = new T.Vector3();
  for (let t = 0; t < idx.length; t += 3) {
    const i0 = idx[t], i1 = idx[t + 1], i2 = idx[t + 2];
    if (moved[i0] < 0.0003 * H && moved[i1] < 0.0003 * H && moved[i2] < 0.0003 * H) continue;
    a.fromBufferAttribute(P, i0); b.fromBufferAttribute(P, i1); c.fromBufferAttribute(P, i2);
    fn.subVectors(c, b).cross(a.sub(b)); // area-weighted
    for (const i of [i0, i1, i2]) { const k = key(i); let s = acc.get(k); if (!s) acc.set(k, s = [0, 0, 0]); s[0] += fn.x; s[1] += fn.y; s[2] += fn.z; }
  }
  const o = new T.Vector3(), m = new T.Vector3();
  for (let i = 0; i < n; i++) {
    if (moved[i] < 0.0005 * H) continue;
    const s = acc.get(key(i)); if (!s) continue;
    m.set(s[0], s[1], s[2]).normalize(); Nr.setXYZ(i, m.x, m.y, m.z);
  }
  Nr.needsUpdate = true;
}

// more triangles on the chest (two levels of splitting, crack-free next to the rest), so bigger
// breasts can be round instead of a few large flat faces. Skin weights are blended.
function refineChest(mesh, levels = 2) {
  const names = mesh.skeleton.bones.map((bn) => (bn.userData.name || bn.name || '').replace(/_\d+$/, ''));
  const bindInv = new T.Matrix4().copy(mesh.bindMatrix).invert();
  const at = (nm) => { const k = names.indexOf(nm); return k < 0 ? null : new T.Vector3().setFromMatrixPosition(mesh.skeleton.boneInverses[k].clone().invert()).applyMatrix4(bindInv); };
  const rib = at('ribcage'), neck = at('neck1'), lum = at('lumbar1'), sh = at('upperArm.L');
  if (!rib || !neck || !sh) return;
  mesh.geometry.computeBoundingBox(); const bb = mesh.geometry.boundingBox, H = bb.max.y - bb.min.y;
  const cx = rib.x, half = Math.abs(sh.x - cx) * 1.05, y0 = rib.y - 0.17 * H, y1 = neck.y - 0.01 * H, zc = rib.z - 0.01 * H;
  const inRegion = (x, y, z) => Math.abs(x - cx) < half && y > y0 && y < y1 && z > zc;
  for (let L = 0; L < levels; L++) {
    const g = mesh.geometry, idx = g.index.array, A = g.attributes;
    const P = A.position, Nm = A.normal, UV = A.uv, SI = A.skinIndex, SW = A.skinWeight;
    const pk = (i) => Math.round(P.getX(i) * 1e5) + ',' + Math.round(P.getY(i) * 1e5) + ',' + Math.round(P.getZ(i) * 1e5);
    const ek = (a, b) => { const ka = pk(a), kb = pk(b); return ka < kb ? ka + '|' + kb : kb + '|' + ka; };
    const split = new Set();
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const x = (P.getX(a) + P.getX(b) + P.getX(c)) / 3, y = (P.getY(a) + P.getY(b) + P.getY(c)) / 3, z = (P.getZ(a) + P.getZ(b) + P.getZ(c)) / 3;
      if (inRegion(x, y, z)) { split.add(ek(a, b)); split.add(ek(b, c)); split.add(ek(c, a)); }
    }
    const pos = Array.from(P.array), nrm = Array.from(Nm.array), uv = UV ? Array.from(UV.array) : null, si = Array.from(SI.array), sw = Array.from(SW.array);
    let count = P.count; const mids = new Map();
    const mid = (a, b) => {
      const k = a < b ? a + '_' + b : b + '_' + a; let m = mids.get(k); if (m != null) return m;
      m = count++; mids.set(k, m);
      for (let j = 0; j < 3; j++) pos.push((pos[a * 3 + j] + pos[b * 3 + j]) / 2);
      const nx = nrm[a * 3] + nrm[b * 3], ny = nrm[a * 3 + 1] + nrm[b * 3 + 1], nz = nrm[a * 3 + 2] + nrm[b * 3 + 2], nl = Math.hypot(nx, ny, nz) || 1;
      nrm.push(nx / nl, ny / nl, nz / nl);
      if (uv) uv.push((uv[a * 2] + uv[b * 2]) / 2, (uv[a * 2 + 1] + uv[b * 2 + 1]) / 2);
      const wm = new Map();
      for (const v of [a, b]) for (let j = 0; j < 4; j++) { const w = sw[v * 4 + j]; if (w > 0) wm.set(si[v * 4 + j], (wm.get(si[v * 4 + j]) || 0) + w / 2); }
      const top = [...wm].sort((p, q) => q[1] - p[1]).slice(0, 4), tot = top.reduce((s2, x) => s2 + x[1], 0) || 1;
      for (let j = 0; j < 4; j++) { si.push(top[j] ? top[j][0] : 0); sw.push(top[j] ? top[j][1] / tot : 0); }
      return m;
    };
    const out = [];
    for (let t = 0; t < idx.length; t += 3) {
      let v = [idx[t], idx[t + 1], idx[t + 2]];
      const sp = (k) => split.has(ek(v[k], v[(k + 1) % 3]));
      const n = (sp(0) ? 1 : 0) + (sp(1) ? 1 : 0) + (sp(2) ? 1 : 0);
      if (n === 0) { out.push(...v); continue; }
      if (n === 3) { const [a, b, c] = v, m1 = mid(a, b), m2 = mid(b, c), m3 = mid(c, a); out.push(a, m1, m3, m1, b, m2, m3, m2, c, m1, m2, m3); continue; }
      if (n === 1) { while (!sp(0)) v = [v[1], v[2], v[0]]; const [a, b, c] = v, m = mid(a, b); out.push(a, m, c, m, b, c); continue; }
      // two split edges: turn so that (a,b) and (b,c) are the split ones
      while (!(sp(0) && sp(1))) v = [v[1], v[2], v[0]];
      const [a, b, c] = v, m1 = mid(a, b), m2 = mid(b, c);
      out.push(m1, b, m2, a, m1, m2, a, m2, c);
    }
    const ng = new T.BufferGeometry();
    ng.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    ng.setAttribute('normal', new T.Float32BufferAttribute(nrm, 3));
    if (uv) ng.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
    ng.setAttribute('skinIndex', new T.Uint16BufferAttribute(si, 4));
    ng.setAttribute('skinWeight', new T.Float32BufferAttribute(sw, 4));
    ng.setIndex(out);
    mesh.geometry = ng;
  }
}

