// 3D layers: a posable drawing figure, imported models (glTF/GLB/VRM, FBX, OBJ — the open
// formats Clip Studio Paint itself imports), primitives, camera orbit / pan / zoom, object
// move / rotate / scale, per-joint posing, lighting and outlines. The scene is rendered with
// WebGL into the layer's canvas, so it composites like any other layer (and can be clipped
// to or rasterized). three.js is loaded only when a 3D layer is first edited.
import { Previews, loadPreviews } from './previews.js';
import { h, toast, dialog, field, switchRow, seg, uid, clamp, pickFile, makeCanvas, canvasToBlob, promptDialog } from './util.js';
import { Doc, Layer } from './doc.js';
import { touch } from './history.js';
import { insertLayer, structCmd } from './layers.js';
import * as M from './models3d.js';
import * as A from './anatomy.js';
import * as SC from './sculpt.js';
import * as C from './creatures.js';
import * as WD from './world3d.js';
import * as MH from './mhbody.js';
import * as AC from './armclear.js';
import * as TC from './touch.js';
import * as AS from './assets3d.js';
import * as SH from './shots.js';
import { hooks as motionHooks, motionLayers, motionEnd, motionLen, motionAt, motionSpan, recorded, DUO_SAME } from './motion.js';
import { beats } from './beats.js';
import * as store from './storage.js';
import { openFloating, closeFloat, isFloating, openPopover, closePopover } from './ui.js';

let T = null;
async function three() {
  if (!T) { T = await import('../vendor/three.bundle.js'); M.setThree(T); A.setThree(T); MH.setThree(T); M.setSculptor(async (b, c) => {
    try { return await MH.buildHumanGLB(b, c); } catch (e) { console.warn('figure model unavailable, using the base mesh', e); }
    try { return await MH.buildHumanMH(b, c); } catch (e) { console.warn('realistic body unavailable, sculpting one', e); return A.sculptHuman(b, c); }
  }); C.setThree(T); WD.setThree(T); AC.setThree(T); TC.setThree(T); }
  return T;
}

export const defaultScene = () => ({
  v: 1,
  camera: { pos: [0, 1.15, 4.4], target: [0, 0.92, 0], fov: 35 },
  light: { az: 35, el: 50, intensity: 2.4, ambient: 1.1 },
  outline: true, outlineWidth: 0.008,
  objects: [],
});
// drawing figures: rig 2 = the Clip-Studio-style female / male figure with finger joints
// (older documents keep their original simple figure)
const figureObject2 = (x = 0, sex = 'female') => ({ id: uid(), kind: 'figure', rig: 2, name: sex === 'male' ? 'Drawing figure (male)' : 'Drawing figure (female)', pos: [x, 0, 0], quat: [0, 0, 0, 1], scale: 1, pose: {}, color: '#c9c6c1', outfit: 'none',
  body: sex === 'male' ? { sex: 'male', height: 1.75, heads: 7.5, build: 0.55, muscle: 0.65, fat: 0.42 } : { sex: 'female', height: 1.62, heads: 7.2, build: 0.4, muscle: 0.45, fat: 0.45 } });
// the drawing figures: planar study figures (rig 3), each on its own, shaped by the Body settings
const figureObject = (x = 0, sex = 'female') => ({ id: uid(), kind: 'figure', rig: 3, name: sex === 'male' ? 'Planar figure (male)' : 'Planar figure (female)', pos: [x, 0, 0], quat: [0, 0, 0, 1], scale: 1, pose: {}, color: '#ecebe8',
  body: { sex, height: sex === 'male' ? 1.75 : 1.62, ...MH.PLANAR_DEFAULT } });
// a body you saved, as its own model in the library: a planar figure with that shape and name
const savedBodies = () => store.prefs.get('savedBodies', []);
const bodyFigure = (sb, x = 0) => { const o = figureObject(x, sb.body.sex === 'male' ? 'male' : 'female'); Object.assign(o.body, JSON.parse(JSON.stringify(sb.body))); o.name = sb.name; if (sb.color) o.color = sb.color; if (sb.marks && sb.marks.length) o.marks = JSON.parse(JSON.stringify(sb.marks)); return o; };
// saving a model / body that has drawings on it: keep them with it? (true / false; null = cancelled)
const askDrawings = (n) => new Promise((res) => dialog({ title: 'Save the drawings on the model too?', body: h('p', {}, `It has ${n} drawing${n === 1 ? '' : 's'} on it. Saved with it, ${n === 1 ? 'it comes' : 'they come'} back every time you add it.`),
  actions: [{ label: 'Cancel', value: 'cancel' }, { label: 'Without drawings', value: 'no' }, { label: 'Save with drawings', primary: true, value: 'yes' }], onClose: (v) => res(v === 'yes' ? true : v === 'no' ? false : null) }));
const bodyKey = (sb) => { let h = 0; for (const c of JSON.stringify(sb.body) + (sb.color || '') + (sb.marks ? sb.marks.length : '')) h = (h * 31 + c.charCodeAt(0)) | 0; return 'body:' + sb.name + ':' + (h >>> 0).toString(36); };
// built-in library models (generated, no download)
export const LIBRARY = [
  ['Figures', [['figure-female', 'Planar figure (female)'], ['figure-male', 'Planar figure (male)'], ['knight', 'Knight (medieval armour)'], ['scifi', 'Sci-fi armour'], ['planarhead', 'Planar head (study)'], ['planarhead-male', 'Planar head (male)'], ['planarhead-female', 'Planar head (female)']]],
  ['Creatures', [['dragon', 'Dragon'], ['werewolf', 'Werewolf'], ['orc', 'Orc brute'], ['demon', 'Winged demon'], ['ghoul', 'Ghoul'], ['xeno', 'Alien'], ['spider', 'Giant spider'], ['golem', 'Stone golem'], ['kraken', 'Kraken']]],
  ['Weapons', Object.entries(WD.WEAPONS).map(([k, w]) => ['w:' + k, w.label])],
  ['Vehicles', [['car', 'Car'], ['sports', 'Sports car'], ['moto', 'Motorcycle']]],
  ['Places', [['castle', 'Castle'], ['street', 'City street'], ['district', 'City district'], ['cyber', 'Cyberpunk street'], ['ruins', 'Ruined city'], ['mountains', 'Mountains & lake'], ['forest', 'Forest hills'], ['desert', 'Desert dunes']]],
];
const SHAPES = [['cube', 'Cube'], ['sphere', 'Sphere'], ['cylinder', 'Cylinder'], ['cone', 'Cone'], ['floor', 'Floor plane']];
// camera presets (PoseManiacs-style dynamic angles): [label, direction, lens, distance ×, aim up]
const CAM_ANGLES = [['Front', [0, 0.05, 1], 35], ['Three-quarter', [0.7, 0.12, 1], 35], ['Side', [1, 0.05, 0], 35], ['Back', [-0.4, 0.1, -1], 35],
  ['High angle', [0.45, 1.3, 1], 40], ['Low angle', [0.4, -0.55, 1], 45, 0.85, 0.3], ['Dramatic', [0.8, -0.35, 0.9], 70, 0.55, 0.25], ['Top down', [0.01, 1, 0.02], 40, 1.2]];
// one-tap dynamic camera set-ups (around the selected model): direction, lens (fov), distance ×,
// aim height ×, fish-eye, Dutch tilt
const DYN_ANGLES = [
  ['Worm’s eye', 'From the ground looking up: tall, powerful'],
  ['Bird’s eye', 'From high above looking down: small, overwhelmed'],
  ['Dutch angle', 'Tilted camera: tension, unease, action'],
  ['Hero shot', 'Low, a little tilted, wide: heroic'],
  ['Extreme foreshortening', 'Ultra-wide and very close: the near hand or foot gets huge'],
  ['Fish-eye punch', 'Close fish-eye: everything bends round the subject'],
  ['Over the shoulder', 'Behind and beside the model, looking past it'],
  ['Two-point (straight verticals)', 'Level camera with lens shift: verticals stay straight, like architecture'],
  ['Telephoto flat', 'Far away with a long lens: flattened, calm'],
];
const DYN_SET = {
  'Worm’s eye': { dir: [0.25, -0.9, 1], fov: 62, dk: 0.95, dy: 0.05, fish: 0, roll: 0 },
  'Bird’s eye': { dir: [0.35, 1.6, 1], fov: 55, dk: 1.2, dy: -0.1, fish: 0, roll: 0 },
  'Dutch angle': { dir: [0.6, 0.1, 1], fov: 40, dk: 1, dy: 0, fish: 0, roll: 22 },
  'Hero shot': { dir: [0.55, -0.45, 1], fov: 55, dk: 0.85, dy: 0.05, fish: 0, roll: -8 },
  'Extreme foreshortening': { dir: [0.3, 0.05, 1], fov: 95, dk: 0.55, dy: 0, fish: 0.15, roll: 0 },
  'Fish-eye punch': { dir: [0.35, -0.2, 1], fov: 100, dk: 0.8, dy: 0, fish: 0.7, roll: 0 },
  'Over the shoulder': { dir: [-0.45, 0.25, -1], fov: 40, dk: 0.75, dy: 0.15, fish: 0, roll: 0, side: 0.35 },
  'Two-point (straight verticals)': { level: true },
  'Telephoto flat': { dir: [0.5, 0.08, 1], fov: 12, dk: 1.1, dy: 0, fish: 0, roll: 0 },
};
const procObject = (gen, x = 0) => ({ id: uid(), kind: 'proc', gen, name: LIBRARY.flatMap((c) => c[1]).find((i) => i[0] === gen)?.[1] || gen, pos: [x, 0, 0], quat: [0, 0, 0, 1], scale: 1, pose: {}, color: { car: '#3d6fd6', sports: '#e8b21a', moto: '#c72c2c', planarhead: '#bdbdbd', 'planarhead-male': '#bdbdbd', 'planarhead-female': '#bdbdbd' }[gen] || (C.CREATURES.includes(gen) && C.creatureDef(gen).color) || '#cfcac2' });

export function create3DLayer(doc) {
  const l = new Layer(doc.width, doc.height, { type: '3d', name: '3D' });
  l.scene3d = defaultScene(); // starts empty: models are chosen from the 3D panel
  return l;
}
function isEmptyCanvas(c) {
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  for (let k = 3; k < d.length; k += 4) if (d[k]) return false;
  return true;
}

// ───────── drawing figure (CSP-style mannequin) ─────────
// [name, parent, pivot offset from parent pivot, segment length (down -Y), radius, shape]
const BONES = [
  ['pelvis', null, [0, 0.95, 0], 0.1, 0.13, 'pelvis'],
  ['spine', 'pelvis', [0, 0.08, 0], 0.2, 0.12, 'torso-up'],
  ['chest', 'spine', [0, 0.2, 0], 0.2, 0.15, 'chest'],
  ['neck', 'chest', [0, 0.22, 0], 0.08, 0.045, 'up'],
  ['head', 'neck', [0, 0.08, 0], 0.22, 0.105, 'head'],
  ['shoulderL', 'chest', [0.19, 0.17, 0], 0.27, 0.05, 'down'],
  ['elbowL', 'shoulderL', [0, -0.27, 0], 0.25, 0.042, 'down'],
  ['handL', 'elbowL', [0, -0.25, 0], 0.09, 0.04, 'hand'],
  ['shoulderR', 'chest', [-0.19, 0.17, 0], 0.27, 0.05, 'down'],
  ['elbowR', 'shoulderR', [0, -0.27, 0], 0.25, 0.042, 'down'],
  ['handR', 'elbowR', [0, -0.25, 0], 0.09, 0.04, 'hand'],
  ['hipL', 'pelvis', [0.095, -0.06, 0], 0.43, 0.068, 'down'],
  ['kneeL', 'hipL', [0, -0.43, 0], 0.42, 0.052, 'down'],
  ['footL', 'kneeL', [0, -0.42, 0], 0.18, 0.045, 'foot'],
  ['hipR', 'pelvis', [-0.095, -0.06, 0], 0.43, 0.068, 'down'],
  ['kneeR', 'hipR', [0, -0.43, 0], 0.42, 0.052, 'down'],
  ['footR', 'kneeR', [0, -0.42, 0], 0.18, 0.045, 'foot'],
];
const REST = { shoulderL: [0, 0, 0.12], shoulderR: [0, 0, -0.12] };

function buildFigure(color) {
  const root = new T.Group();
  const mat = new T.MeshStandardMaterial({ color, roughness: 0.62, metalness: 0.02 });
  const joints = {};
  for (const [name, parent, off, len, r, shape] of BONES) {
    const j = new T.Group(); j.name = name;
    j.position.set(...off);
    (parent ? joints[parent] : root).add(j);
    joints[name] = j;
    let geo, y = -len / 2, scale = [1, 1, 1];
    if (shape === 'head') { geo = new T.SphereGeometry(r, 28, 20); y = r * 1.05; scale = [0.92, 1.12, 1]; }
    else if (shape === 'pelvis') { geo = new T.SphereGeometry(r, 24, 16); y = -0.02; scale = [1.1, 0.75, 0.8]; }
    else if (shape === 'chest') { geo = new T.SphereGeometry(r, 24, 18); y = 0.1; scale = [1.15, 1.05, 0.72]; }
    else if (shape === 'torso-up') { geo = new T.CapsuleGeometry(r * 0.85, len * 0.5, 8, 18); y = len / 2; scale = [1.05, 1, 0.75]; }
    else if (shape === 'up') { geo = new T.CapsuleGeometry(r, len, 6, 14); y = len / 2; }
    else if (shape === 'hand') { geo = new T.BoxGeometry(r * 1.6, len, r * 0.8); y = -len / 2; }
    else if (shape === 'foot') { geo = new T.BoxGeometry(r * 2, r * 1.3, len); y = -r * 0.4; }
    else geo = new T.CapsuleGeometry(r, Math.max(0.01, len - r * 2), 8, 16);
    const m = new T.Mesh(geo, mat);
    m.position.y = y;
    if (shape === 'foot') m.position.z = len * 0.32;
    m.scale.set(...scale);
    m.userData.joint = name;
    m.castShadow = true;
    j.add(m);
    // a ball at each joint reads better when posing
    if (!['pelvis', 'head', 'chest', 'spine'].includes(shape)) {
      const ball = new T.Mesh(new T.SphereGeometry(r * 1.02, 14, 10), mat);
      ball.userData.joint = name;
      j.add(ball);
    }
  }
  return { root, joints, mat };
}

function applyPose(rt, obj) {
  for (const [name, j] of Object.entries(rt.joints)) {
    const q = obj.pose[name];
    if (q) j.quaternion.set(...q);
    else { const e = REST[name] || [0, 0, 0]; j.quaternion.setFromEuler(new T.Euler(...e)); }
  }
}

// Touch pads in a scrolling panel (body shape, light, hand): a finger that sweeps up or down
// straight away is scrolling the panel, so the pad waits a moment before it reacts to a finger
// (mouse and pencil act at once). A quick tap still sets the pad.
function padInput(c, set) {
  let g = null;
  c.addEventListener('pointerdown', (ev) => {
    c.setPointerCapture(ev.pointerId);
    if (ev.pointerType !== 'touch') { g = { live: true }; set(ev); return; }
    const sc = c.closest('.pop-body, .modal-body, .scroll');
    g = { live: false, x: ev.clientX, y: ev.clientY, t: performance.now(), sc, top: sc ? sc.scrollTop : 0, last: ev };
    g.timer = setTimeout(() => { if (g && !g.live && !g.scroll) { g.live = true; set(g.last); } }, 140);
  });
  c.addEventListener('pointermove', (ev) => {
    if (!g || !c.hasPointerCapture(ev.pointerId)) return;
    if (g.scroll) { g.sc.scrollTop = g.top - (ev.clientY - g.y); return; }
    if (!g.live) {
      g.last = ev; const dx = Math.abs(ev.clientX - g.x), dy = Math.abs(ev.clientY - g.y);
      if (dy > 8 && dy > dx * 1.3 && g.sc) { g.scroll = true; clearTimeout(g.timer); g.sc.scrollTop = g.top - (ev.clientY - g.y); return; }
      if (dx > 8 || dy > 8) { g.live = true; clearTimeout(g.timer); }
      else return;
    }
    set(ev);
  });
  const end = (ev) => { if (g && !g.live && !g.scroll && ev.type === 'pointerup') set(ev); if (g) clearTimeout(g.timer); g = null; };
  c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end);
}

// ───────── outlines (inverted hull) ─────────
// (models with an averaged 'olNormal' per point use it, so a faceted surface's outline stays whole)
function outlineMaterial(widthRef, ol = false) {
  const m = new T.MeshBasicMaterial({ color: 0x111111, side: T.BackSide });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.outlineW = widthRef;
    sh.vertexShader = 'uniform float outlineW;\n' + (ol ? 'attribute vec3 olNormal;\n' : '') + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed += normalize(' + (ol ? 'olNormal' : 'normal') + ') * outlineW;');
  };
  m.customProgramCacheKey = () => (ol ? 'outline-ol' : 'outline');
  return m;
}
// a point's normal averaged over every face that shares its position (hard edges and UV seams
// split points): the shell then stays closed instead of tearing along those seams
function addOlNormals(g) {
  if (g.attributes.olNormal || !g.attributes.position) return;
  if (!g.attributes.normal) g.computeVertexNormals();
  const P = g.attributes.position, N = g.attributes.normal, n = P.count, key = new Map(), sum = new Float32Array(n * 3), grp = new Int32Array(n);
  const box = new T.Box3().setFromBufferAttribute(P), q = Math.max(1e-9, box.getSize(new T.Vector3()).length() * 1e-5);
  for (let i = 0; i < n; i++) {
    const k = Math.round(P.getX(i) / q) + ',' + Math.round(P.getY(i) / q) + ',' + Math.round(P.getZ(i) / q);
    let gi = key.get(k); if (gi === undefined) { gi = i; key.set(k, i); } grp[i] = gi;
    sum[gi * 3] += N.getX(i); sum[gi * 3 + 1] += N.getY(i); sum[gi * 3 + 2] += N.getZ(i);
  }
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { const gi = grp[i]; let x = sum[gi * 3], y = sum[gi * 3 + 1], z = sum[gi * 3 + 2]; const l = Math.hypot(x, y, z); if (l < 1e-8) { x = N.getX(i); y = N.getY(i); z = N.getZ(i); } out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z; }
  g.setAttribute('olNormal', new T.BufferAttribute(out, 3));
}
// opts.own (models from files): each part's line is as thick as everyone else's whatever scale the
// file was made at, closed over hard edges, times the model's own width (opts.k())
function addOutlines(root, widthRef, opts = {}) {
  const mat = outlineMaterial(widthRef), add = [];
  let matOl = null;
  const wv = new T.Vector3();
  root.traverse((o) => {
    if (!o.isMesh || o.userData.outline || o.userData.overlay) return;
    // see-through parts (windows, visors) get no ink shell: it would show as a black pane
    if ([].concat(o.material || []).every((m) => m && m.transparent && m.opacity < 0.9)) return;
    let m2;
    if (opts.own) {
      try { addOlNormals(o.geometry); } catch (e) { console.warn('outline normals', e); }
      const ref = { value: widthRef.value };
      m2 = outlineMaterial(ref, !!o.geometry.attributes.olNormal);
      o.userData._olRef = ref;
    } else m2 = o.geometry.attributes.olNormal ? (matOl ||= outlineMaterial(widthRef, true)) : mat;
    const c = o.isSkinnedMesh ? new T.SkinnedMesh(o.geometry, m2) : new T.Mesh(o.geometry, m2);
    if (opts.own) {
      const ref = o.userData._olRef;
      // the shell grows in the part's own units: divided by its scale in the world, so the line is
      // the same width on a model made in centimetres as on one made in metres
      c.onBeforeRender = () => { c.matrixWorld.decompose(new T.Vector3(), new T.Quaternion(), wv); const sc = Math.max(1e-6, (Math.abs(wv.x) + Math.abs(wv.y) + Math.abs(wv.z)) / 3); ref.value = (widthRef.value * (opts.k ? opts.k() : 1)) / sc; };
    }
    if (o.isSkinnedMesh) c.bind(o.skeleton, o.bindMatrix);
    // a posed or walking figure leaves the bounds it was made with: never skip its line for that
    c.frustumCulled = o.isSkinnedMesh ? false : o.frustumCulled;
    c.userData.outline = true; c.raycast = () => {};
    c.position.copy(o.position); c.quaternion.copy(o.quaternion); c.scale.copy(o.scale);
    if (!o.matrixAutoUpdate) { c.matrixAutoUpdate = false; c.matrix.copy(o.matrix); }
    add.push([o.parent, c]);
  });
  for (const [p, c] of add) p.add(c);
}

// ───────── Clip Studio-style manipulator ─────────
// Rings rotate about X (red), Y (green), Z (blue); arrows move along an axis; the yellow square
// slides the object on the floor, the white ball moves it in the screen plane. Drawn on top of
// everything at a constant on-screen size; a selected joint gets the rings only.
const GIZMO_COL = { x: 0xe5484d, y: 0x46b85a, z: 0x3f7fe8, f: 0xf2c230, v: 0xffffff, c: 0xff9f1a };
function buildGizmo() {
  const g = new T.Group(); g.visible = false; g.userData.gizmo = true;
  const vis = (c) => new T.MeshBasicMaterial({ color: c, depthTest: false, depthWrite: false, transparent: true, opacity: 0.92, side: T.DoubleSide });
  const pickMat = new T.MeshBasicMaterial({ colorWrite: false, depthTest: false, depthWrite: false, side: T.DoubleSide });
  const add = (handle, geos, pick, rot) => {
    const part = new T.Group(); part.userData.handle = handle;
    if (rot) part.rotation.set(...rot);
    part.userData.q0 = part.quaternion.clone();
    for (const geo of geos) { const m = new T.Mesh(geo, vis(GIZMO_COL[handle[1]])); m.renderOrder = 1000; m.raycast = () => {}; part.add(m); }
    const p = new T.Mesh(pick, pickMat); p.userData.handle = handle; p.renderOrder = 1000; part.add(p);
    g.add(part);
  };
  const ring = () => new T.TorusGeometry(1, 0.014, 8, 96), ringPick = () => new T.TorusGeometry(1, 0.2, 6, 48);
  add('rx', [ring()], ringPick(), [0, Math.PI / 2, 0]);
  add('ry', [ring()], ringPick(), [Math.PI / 2, 0, 0]);
  add('rz', [ring()], ringPick());
  // arrows reach past the rings so the two never share a spot
  const arrow = () => [new T.CylinderGeometry(0.018, 0.018, 1.15, 10).translate(0, 0.775, 0), new T.ConeGeometry(0.07, 0.22, 16).translate(0, 1.45, 0)];
  const arrowPick = () => new T.CylinderGeometry(0.2, 0.2, 0.75, 8).translate(0, 1.3, 0);
  add('mx', arrow(), arrowPick(), [0, 0, -Math.PI / 2]);
  add('my', arrow(), arrowPick());
  add('mz', arrow(), arrowPick(), [Math.PI / 2, 0, 0]);
  add('mf', [new T.PlaneGeometry(0.3, 0.3).rotateX(-Math.PI / 2).translate(0.42, 0, 0.42)], new T.PlaneGeometry(0.42, 0.42).rotateX(-Math.PI / 2).translate(0.42, 0, 0.42));
  add('mv', [new T.SphereGeometry(0.09, 16, 12)], new T.SphereGeometry(0.24, 8, 6));
  // scale: orange cubes out on the diagonals with a thin stem — drag away from the centre to enlarge
  const d = 1.32 / Math.SQRT2;
  const cube = (x, y, z) => [new T.BoxGeometry(0.13, 0.13, 0.13).translate(x, y, z)];
  for (const [x, y, z] of [[d, d, 0], [-d, -d, 0]]) {
    const geo = cube(x, y, z); const st = new T.CylinderGeometry(0.01, 0.01, 0.36, 6).rotateZ(-Math.PI / 4).translate(x * 0.86, y * 0.86, z);
    add('sc', [...geo, st], new T.BoxGeometry(0.42, 0.42, 0.42).translate(x, y, z));
  }
  return g;
}
// where the manipulator sits: the joint, the figure's hips, else the middle of the object
function gizmoCenter(e, joint) {
  if (joint && e.joints && e.joints[joint]) return e.joints[joint].getWorldPosition(new T.Vector3());
  const root = e.joints && (e.joints.pelvis || e.joints.hips || e.joints.d_hip || e.joints.body || e.joints.mantle);
  if (root) return root.getWorldPosition(new T.Vector3());
  if (!e.center) { e.node.updateMatrixWorld(true); const b = new T.Box3().setFromObject(e.node); e.center = e.node.worldToLocal(b.getCenter(new T.Vector3())); }
  return e.node.localToWorld(e.center.clone());
}
function placeGizmo(rt) {
  const g = rt.gizmo, tg = rt.gizmoTarget, e = tg && rt.objs.get(tg.id);
  // several models selected: a thin box round each of them
  for (const b of rt.groupBoxes || []) { rt.scene.remove(b); b.geometry.dispose(); }
  rt.groupBoxes = [];
  const group = tg && tg.ids ? tg.ids.map((id) => rt.objs.get(id)).filter(Boolean) : [];
  if (group.length > 1) {
    rt.scene.updateMatrixWorld(true);
    for (const x of group) { const bh = new T.Box3Helper(new T.Box3().setFromObject(x.node), 0x4d93ff); bh.material.depthTest = false; bh.renderOrder = 999; bh.userData.handle = null; bh.raycast = () => {}; rt.scene.add(bh); rt.groupBoxes.push(bh); }
  }
  if (!g) return;
  g.visible = !!e;
  if (!e) return;
  rt.scene.updateMatrixWorld(true);
  const c = group.length > 1 ? group.reduce((a, x) => a.add(gizmoCenter(x, null)), new T.Vector3()).divideScalar(group.length) : gizmoCenter(e, tg.joint);
  g.position.copy(c);
  g.scale.setScalar(rt.camera.position.distanceTo(c) * Math.tan(rt.camera.fov * Math.PI / 360) * (tg.joint ? 0.2 : 0.3));
  // a joint gets its rings and the three move arrows (the arrows pull that part along, the
  // joints above it follow); the floor square, ball and scale handles are for whole models
  const pt = tg.parts || { rings: true, arrows: true, scale: true };
  for (const p of g.children) {
    const hd = p.userData.handle, on = hd[0] === 'r' ? pt.rings : hd === 'sc' ? pt.scale : pt.arrows;
    p.visible = on && (!tg.joint || hd[0] === 'r' || /^m[xyz]$/.test(hd));
  }
  // a joint's rings follow the bone, like Clip Studio: one twists along it, two bend it; its
  // arrows stay level with the world (left / right, up / down, forward / back)
  const j = tg.joint && e.joints && e.joints[tg.joint];
  if (j) j.getWorldQuaternion(g.quaternion); else g.quaternion.identity();
  const inv = g.quaternion.clone().invert();
  for (const p of g.children) if (p.userData.handle[0] === 'm' && p.userData.q0) p.quaternion.copy(j ? inv.clone().multiply(p.userData.q0) : p.userData.q0);
}

const mannequinBlobs = {};
// ───────── runtime scene per layer ─────────
const runtimes = new WeakMap();
let hlMat = null;
let renderer = null;

async function runtimeFor(layer) {
  await three();
  let rt = runtimes.get(layer);
  if (rt) return rt;
  rt = { scene: new T.Scene(), camera: new T.PerspectiveCamera(35, 1, 0.02, 2000), objs: new Map(), outlineW: { value: 0.008 } };
  rt.pcam = rt.camera;
  rt.hemi = new T.HemisphereLight(0xffffff, 0x8a8478, 1);
  rt.sun = new T.DirectionalLight(0xffffff, 2.4);
  rt.rim = new T.DirectionalLight(0xffffff, 0); rt.fill = new T.DirectionalLight(0xffffff, 0);
  rt.scene.add(rt.hemi, rt.sun, rt.sun.target, rt.rim, rt.rim.target, rt.fill, rt.fill.target);
  rt.gizmo = buildGizmo(); rt.scene.add(rt.gizmo);
  runtimes.set(layer, rt);
  // figures and creatures mesh in workers, so build them all at once
  await Promise.all(layer.scene3d.objects.map((o) => buildObject(layer, rt, o)));
  attachAll(rt);
  return rt;
}

// the earlier drawing figures and mannequins become planar figures (same joints, so the pose
// carries over); armoured figures (knight, sci-fi) keep the body their armour is made for
function toPlanar(o) {
  if (o.outfit && o.outfit !== 'none') return;
  if (!((o.kind === 'figure' && o.rig !== 3) || o.kind === 'mannequin')) return;
  const sex = o.kind === 'mannequin' ? (o.sex === 'female' ? 'female' : 'male') : (o.body && o.body.sex) || 'female';
  const old = o.body || {};
  o.kind = 'figure'; o.rig = 3; delete o.sex;
  o.body = { sex, height: old.height || (sex === 'male' ? 1.75 : 1.62), ...MH.PLANAR_DEFAULT, muscle: old.muscle ?? 0.5, fat: old.fat ?? 0.5 };
  o.color = '#ecebe8'; o.scale = o.scale || 1; o.pose = o.pose || {};
  if (!o.name || /drawing figure|mannequin/i.test(o.name)) o.name = sex === 'male' ? 'Planar figure (male)' : 'Planar figure (female)';
}
// the head and neck of a planar figure (male / female), cut off and stood on a plinth like the
// planar study head: the same faces and planes as the full-body models
const figHeadCache = new Map();
async function figureHead(layer, sex, color) {
  if (!figHeadCache.has(sex)) figHeadCache.set(sex, (async () => {
    const fake = { scene: new T.Scene(), objs: new Map(), outlineW: { value: 0.008 } };
    const o = figureObject(0, sex);
    await buildObject(layer, fake, o);
    const e = fake.objs.get(o.id); if (!e || !e.joints || !e.joints.head) return null;
    if (e.rig === 'human') { M.applyPose(e.joints, {}, e.fig.rest || M.HUMAN_REST, e.fig.H); if (e.fig.drive) e.fig.drive(); }
    e.node.updateMatrixWorld(true);
    const nk = e.joints.neck.getWorldPosition(new T.Vector3()), hd = e.joints.head.getWorldPosition(new T.Vector3());
    // a full neck, cut level just above the shoulders (triangles crossing the cut are flattened
    // onto it, so the neck ends in a clean edge instead of jagged teeth)
    const cut = nk.y, cx = hd.x, reach = 0.14, band = (hd.y - nk.y) * 0.35;
    const pos = [], v = new T.Vector3(), tri = [new T.Vector3(), new T.Vector3(), new T.Vector3()];
    e.node.traverse((m) => {
      if (!m.isMesh || m.userData.outline || !m.visible || !m.geometry.attributes.position) return;
      const g = m.geometry, ix = g.index ? g.index.array : null, n = ix ? ix.length : g.attributes.position.count;
      const at = (k, out) => { if (m.isSkinnedMesh) m.getVertexPosition(k, out); else out.fromBufferAttribute(g.attributes.position, k); return out.applyMatrix4(m.matrixWorld); };
      for (let t = 0; t + 2 < n; t += 3) {
        let ok = true, above = 0;
        for (let c = 0; c < 3; c++) { at(ix ? ix[t + c] : t + c, tri[c]); if (Math.abs(tri[c].x - cx) > reach) { ok = false; break; } if (tri[c].y >= cut) above++; }
        if (!ok || !above) continue;
        // a shoulder slope that reaches out past the neck: not part of the bust
        // near the cut, pull everything into the neck's radius so trapezius / shoulder pieces
        // fold into a clean neck column instead of sticking out as shards
        for (const q of tri) {
          let x = q.x - nk.x, z = q.z - nk.z; const y = Math.max(q.y, cut) - cut, r = Math.hypot(x, z);
          const lim = 0.045 + Math.max(0, y - band) * 0.6;
          if (y < band * 2 && r > lim) { x *= lim / r; z *= lim / r; }
          pos.push(x, y, z);
        }
      }
    });
    e.node.traverse((m) => { if (m.isMesh && m.geometry) m.geometry.dispose(); });
    if (!pos.length) return null;
    const geo = new T.BufferGeometry(); geo.setAttribute('position', new T.Float32BufferAttribute(pos, 3)); geo.computeVertexNormals();
    return geo;
  })());
  const src = await figHeadCache.get(sex); if (!src) return null;
  const geo = src.clone(); geo.translate(0, 0.064, 0); // the neck stands in the plinth's top
  const mat = new T.MeshStandardMaterial({ color: color || '#bdbdbd', roughness: 0.55, metalness: 0.05, flatShading: true });
  const root = new T.Group(), m = new T.Mesh(geo, mat); m.castShadow = true; root.add(m);
  // the study head's stand: square plinth on a round base
  const plinth = new T.Mesh(new T.CylinderGeometry(0.065, 0.065, 0.02, 4).rotateY(Math.PI / 4).translate(0, 0.06, 0), mat);
  const base = new T.Mesh(new T.CylinderGeometry(0.085, 0.09, 0.05, 32).translate(0, 0.025, 0), mat);
  root.add(plinth, base);
  return { root, joints: null, mat };
}
async function buildObject(layer, rt, o) {
  toPlanar(o);
  let node, joints = null, figMat = null, rig = null, fig = null;
  if (o.kind === 'figure' && o.rig === 3) {
    fig = await MH.buildPlanar(bodyOf(o), o.color);
    node = fig.root; joints = fig.joints; figMat = fig.mat; rig = 'human';
  } else if (o.kind === 'figure' && o.rig === 2) {
    fig = await M.buildHuman(o.body, o.color); if (o.outfit && o.outfit !== 'none') { if (fig.armor) await fig.armor(o.outfit); else M.buildArmor(fig, o.outfit); }
    node = fig.root; joints = fig.joints; figMat = fig.mat; rig = 'human';
  } else if (o.kind === 'figure') {
    const f = buildFigure(o.color); node = f.root; joints = f.joints; figMat = f.mat;
  } else if (o.kind === 'weapon') {
    node = (await WD.buildWeapon(o.weapon)).root;
  } else if (o.kind === 'proc' && ['cyber', 'ruins'].includes(o.gen)) {
    node = WD.buildDystopia(o.gen).root;
  } else if (o.kind === 'proc' && ['mountains', 'forest', 'desert'].includes(o.gen)) {
    node = WD.buildLandscape(o.gen).root;
  } else if (o.kind === 'proc' && C.CREATURES.includes(o.gen)) {
    // sculpted, skinned creature (the dragon too — old saved dragons keep their joint names)
    const built = await C.buildCreature(o.gen, o.color);
    node = built.root; joints = built.joints; figMat = built.mat; rig = 'creature'; fig = built;
  } else if (o.kind === 'proc') {
    const g = o.gen;
    const make = { car: () => M.buildCar('sedan', o.color), sports: () => M.buildCar('sports', o.color), moto: () => M.buildMotorcycle(o.color),
      castle: () => M.buildCastle(), street: () => M.buildCity('street'), district: () => M.buildCity('district') }[g];
    const built = g === 'dragon' ? M.buildDragon(o.color) : g === 'planarhead-male' || g === 'planarhead-female' ? await figureHead(layer, g.slice(11), o.color) : g === 'planarhead' ? M.buildPlanarHead(o.color) : make ? await M.propOr(g, make, o.color) : null;
    if (!built) return;
    node = built.root;
    if (g === 'dragon') { joints = built.joints; figMat = built.mat; rig = 'dragon'; fig = built; }
  } else if (o.kind === 'prim') {
    const geo = { cube: () => new T.BoxGeometry(0.5, 0.5, 0.5), sphere: () => new T.SphereGeometry(0.3, 40, 28), cylinder: () => new T.CylinderGeometry(0.25, 0.25, 0.6, 40), cone: () => new T.ConeGeometry(0.3, 0.6, 40), floor: () => new T.PlaneGeometry(6, 6) }[o.prim]();
    const m = new T.Mesh(geo, new T.MeshStandardMaterial({ color: o.color || '#cfcac2', roughness: 0.7, side: o.prim === 'floor' ? T.DoubleSide : T.FrontSide }));
    if (o.prim === 'floor') m.rotation.x = -Math.PI / 2; else m.position.y = o.prim === 'sphere' ? 0.3 : o.prim === 'cube' ? 0.25 : 0.3;
    node = new T.Group(); node.add(m);
  } else if (o.kind === 'mannequin') {
    // segmented artist's mannequin (block head, plated torso, ball joints), rigged with our joints
    const sex = o.sex === 'female' ? 'female' : 'male';
    mannequinBlobs[sex] ||= fetch(new URL(`../vendor/models/mannequin-${sex}.glb`, import.meta.url)).then((r) => { if (!r.ok) throw new Error('mannequin model missing'); return r.blob(); });
    node = await loadModel({ ext: 'glb', blob: await mannequinBlobs[sex] });
    const hf = node && MH.rigImported(node, M.mapRigNames);
    if (hf) { fig = hf; joints = hf.joints; rig = 'human'; o.pose ||= {}; }
    if (o.color) node.traverse((m) => { if (m.isMesh && m.material && m.material.color) m.material.color.set(o.color); });
  } else if (o.kind === 'model') {
    node = await loadModel(layer.models.get(o.modelId));
    if (node) { try { node = standUpright(node); } catch (e) { console.warn('upright', e); } }
    // a rigged human (Blender, Mixamo, Rigify, VRM…) poses exactly like the drawing figures;
    // an unrigged one gets a skeleton fitted to it when the user asked for it (Make posable)
    let hf = node && MH.rigImported(node, M.mapRigNames);
    // bones with meaningless names: matched by where they sit on the body instead
    if (node && !hf) { try { const gm = MH.geometricRigMap(node); if (gm) hf = MH.rigImported(node, gm); } catch (e) { console.warn('bone matching', e); } }
    if (node && !hf && o.autorig) {
      try {
        // turned by hand (Pose › Turn to face the front) when the automatic facing guessed wrong
        if (o.faceTurn) { const inner = node.children[0] || node, Yax = new T.Vector3(0, 1, 0), a = o.faceTurn * Math.PI / 180; inner.quaternion.premultiply(new T.Quaternion().setFromAxisAngle(Yax, a)); inner.position.applyAxisAngle(Yax, a); node.updateMatrixWorld(true); }
        if (MH.autoRigHumanoid(node, { faced: !!o.faceTurn, armHints: o.armHints, parts: o.parts })) hf = MH.rigImported(node, M.mapRigNames);
      } catch (e) { console.warn('auto-rig', e); }
    }
    if (hf) { fig = hf; joints = hf.joints; rig = 'human'; o.pose ||= {}; }
  }
  if (!node) return;
  if (o.mat) { try { await applyMaterial(node, o.mat, layer); } catch (e) { console.warn('material', e); } }
  // metals and clear-coated paint need something to reflect, or they render near black
  node.traverse((c) => {
    if (!c.isMesh || c.userData.outline) return;
    for (const m of [].concat(c.material)) if (m && !m.envMap && (m.metalness > 0.3 || m.clearcoat > 0)) { m.envMap = studioEnv(); m.needsUpdate = true; }
  });
  node.userData.objId = o.id;
  node.traverse((c) => { c.userData.objId = o.id; });
  // outlines double the geometry drawn: skip them on very heavy models
  // (each model can have its own outline turned on / off, and its own width)
  const heavy = (node.userData.tris || 0) > 250000, lineOn = o.outline ?? !heavy;
  if ((o.kind !== 'prim' || o.prim !== 'floor') && lineOn) addOutlines(node, rt.outlineW, o.kind === 'model' ? { own: true, k: () => (rt.objs.get(o.id)?.data.outlineK ?? 1) } : {});
  if (heavy && o.outline == null) toast(`Large model (${Math.round(node.userData.tris / 1000)}k triangles): outlines are off for it to keep things smooth (turn them on in its Object settings)`, 3500);
  rt.scene.add(node);
  const entry = { node, joints, figMat, data: o, rig, fig };
  rt.objs.set(o.id, entry);
  syncObject(entry);
}

// held items (weapons) live inside the holder's hand joint; their pos / quat are relative to it
function syncAll(rt) { for (const e of rt.objs.values()) syncObject(e); }
function attachAll(rt) {
  for (const e of rt.objs.values()) {
    const a = e.data.attach; if (!a) continue;
    const host = rt.objs.get(a.to), j = host && host.joints && (host.joints[a.part] || host.joints['hand' + a.side]);
    const parent = j || rt.scene;
    if (e.node.parent !== parent) parent.add(e.node);
  }
}
// after undo / redo: the runtime scene follows the stored one — objects that are gone are
// removed, objects that came back (or whose body, rig or model changed) are built again, the
// rest just move / re-pose
const LIGHT_KEYS = new Set(['pos', 'quat', 'scale', 'pose', 'name', 'hidden', 'opacity', 'shape', 'outlineK', 'motion']);
async function reconcile(layer, rt) {
  const want = new Map(layer.scene3d.objects.map((o) => [o.id, o]));
  for (const [id, e] of [...rt.objs]) {
    const o = want.get(id);
    const diff = o ? Object.keys({ ...o, ...e.data }).filter((k) => !LIGHT_KEYS.has(k) && JSON.stringify(o[k]) !== JSON.stringify(e.data[k])) : [];
    // only a planar figure's body changed (same sex): reshape in place, no rebuild
    if (o && diff.length && diff.every((k) => k === 'body' || k === 'name') && liveOK(e, o.body)) {
      e.data = o; try { e.fig.reshape(bodyOf(o)); } catch (err) { console.warn('reshape', err); } syncObject(e); continue;
    }
    const heavy = diff.length > 0;
    if (!o || heavy) { e.node.removeFromParent(); rt.objs.delete(id); }
    else { e.data = o; syncObject(e); }
  }
  for (const o of layer.scene3d.objects) if (!rt.objs.has(o.id)) { try { await buildObject(layer, rt, o); } catch (err) { console.warn('rebuild', err); } }
  attachAll(rt); syncAll(rt);
}
const ICON_UNDO = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
const ICON_REDO = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg>';
// sliders that start at the model's own shape (they only add, never cave it in): the breast
// ones always, every body slider while "Sliders only add" is on (the default)
const BASE0 = new Set(['breast', 'breastSize']);
const BIG = new Set(['breast', 'breastSize']); // these go up to +200%
let APP = null; // the app, once the 3D tool is made
const noShrink = () => !APP || APP.settings.bodyNoShrink !== false;
const bodyOf = (o) => ({ ...o.body, noShrink: noShrink() });
// arm / leg length change the skeleton: those need the figure built again, the rest reshapes live
const limbsOf = (b) => (b.armLen ?? 0.5) + '|' + (b.legLen ?? 0.5) + '|' + noShrink() + (b.raw ? '|raw' : '');
const liveOK = (e, b) => e && e.fig && e.fig.reshape && b && b.sex === e.fig.sex && limbsOf(b) === e.fig.limbs;
// after the switch changes: every planar figure on every 3D layer takes the new rule
export function refreshBodies() {
  const app = APP; if (!app) return;
  for (const L of layers3D(app.doc)) {
    const rt = L.type === '3d' && runtimes.get(L); if (!rt) continue;
    for (const e of rt.objs.values()) if (e.fig && e.fig.reshape && e.data.body && liveOK(e, e.data.body)) { try { e.fig.reshape(bodyOf(e.data)); syncObject(e); } catch (err) { console.warn('reshape', err); } }
    render3D(L, app.doc, 1).then(() => app.requestRender()).catch(() => {});
  }
}
// a step that moved the camera (lens, fish-eye, framing, follow-perspective…) puts it back too
function camChanged(before, after, label) {
  if (/camera|perspective|lens|fish/i.test(label || '')) return true;
  try { return JSON.stringify(JSON.parse(before).camera) !== JSON.stringify(JSON.parse(after).camera); } catch { return false; }
}
const u3dStacks = new WeakMap();
function u3d(L) { let st = u3dStacks.get(L); if (!st) u3dStacks.set(L, st = { undo: [], redo: [] }); return st; }
function syncObject(e) {
  const o = e.data;
  e.node.position.set(...o.pos);
  e.node.quaternion.set(...o.quat);
  e.node.scale.setScalar(o.scale * ((e.fig && e.fig.hk) || 1));
  if (e.rig === 'human') { M.applyPose(e.joints, o.pose || {}, e.fig.rest || M.HUMAN_REST, e.fig.H); if (e.fig.drive) e.fig.drive(); }
  else if (e.rig === 'dragon') M.applyPose(e.joints, o.pose || {}, M.DRAGON_REST, 1);
  else if (e.rig === 'creature') M.applyPose(e.joints, o.pose || {}, C.creatureRest(o.gen), 1);
  else if (e.joints) applyPose({ joints: e.joints }, o);
}

// the figure's thickness, measured from its mesh at rest (kept until its body changes)
function measured(e) {
  const key = JSON.stringify(Object.entries(e.data).filter(([k]) => !NOT_BODY.has(k)));
  if (e.fig.bodyKey !== key) {
    M.applyPose(e.joints, {}, e.fig.rest || M.HUMAN_REST, e.fig.H); if (e.fig.drive) e.fig.drive();
    e.fig.bodyShape = AC.measureBody(e.node, e.joints, e.fig.H); e.fig.bodyKey = key; syncObject(e);
  }
  return e.fig.bodyShape;
}
// A pose just applied to a figure: arms and hands that ended up inside its body are moved out to the
// surface (switch: Keep arms out of the body). The joints are set; returns the joints that changed.
function armsOut(e) {
  if (e.rig !== 'human' || !e.fig || !store.prefs.get('armsOut', true)) return null;
  try {
    measured(e); syncObject(e);
    const r = AC.clearArms(e.node, e.joints, e.fig.bodyShape, e.fig.H);
    for (const S of ['L', 'R']) if (r.set['hand' + S]) { const j = e.joints['hand' + S]; j.quaternion.copy(M.limitWrist(j.quaternion, S, e.fig)); r.set['hand' + S] = j.quaternion.toArray(); }
    if (e.fig.drive) e.fig.drive();
    return r;
  } catch (err) { console.warn('arms', err); syncObject(e); return null; }
}
// The still pose library: one-frame recordings and hand-made poses, sharing a few skeletons
let _stills = null;
async function stillPoses() {
  if (_stills) return _stills;
  try { _stills = await (await fetch('vendor/mocap/stills.json')).json(); } catch { return null; }
  return _stills;
}
const _stillBvh = new Map();
function stillPose(p, lib, fig) {
  if (!_stillBvh.has(p)) _stillBvh.set(p, M.parseBVH(lib.sk[p.k] + 'MOTION\nFrames: 1\nFrame Time: 0.033333\n' + p.r + '\n'));
  return M.retargetBVH(_stillBvh.get(p), 0, fig, { face: true, hand: p.h, noFeet: !!p.nf, ground: !p.air });
}
// A motion with its arms kept out of the body in every frame, the corrections eased from frame to
// frame so a hand slides round the hip instead of jumping. Works in short slices; stopped() ends it.
const ARM_J = ['shoulderL', 'elbowL', 'handL', 'shoulderR', 'elbowR', 'handR'];
async function settleTrack(e, track, stopped = () => false) {
  if (!store.prefs.get('armsOut', true) || e.rig !== 'human') return null;
  const n = track.length, fix = []; let keep = e.data.pose, t0 = performance.now();
  for (let k = 0; k < n; k++) {
    e.data.pose = track[k]; const r = armsOut(e), f = {};
    if (r) for (const j of ARM_J) if (r.set[j] && track[k][j]) { const d = new T.Quaternion(...track[k][j]).invert().multiply(new T.Quaternion(...r.set[j])); if (d.w < 0) d.set(-d.x, -d.y, -d.z, -d.w); f[j] = d; }
    fix.push(f); e.data.pose = keep;
    if (performance.now() - t0 > 10) { syncObject(e); await new Promise((r2) => setTimeout(r2, 0)); if (stopped()) return null; keep = e.data.pose; /* the pose shown meanwhile stays */ t0 = performance.now(); }
  }
  syncObject(e);
  const out = track.map((p) => ({ ...p })), W = 5;
  for (const j of ARM_J) for (let k = 0; k < n; k++) {
    if (!track[k][j]) continue; let x = 0, y = 0, z = 0, w = 0, any = false;
    for (let i = -W; i <= W; i++) { const d = fix[Math.max(0, Math.min(n - 1, k + i))][j], g = Math.exp(-0.5 * (i / 2.2) ** 2); if (d) { any = true; x += d.x * g; y += d.y * g; z += d.z * g; w += d.w * g; } else w += g; }
    if (any) out[k][j] = new T.Quaternion(...track[k][j]).multiply(new T.Quaternion(x, y, z, w).normalize()).toArray();
  }
  return out;
}
function settlePose(e) { syncObject(e); const r = armsOut(e); if (r) e.data.pose = { ...e.data.pose, ...r.set }; return r; }

// ───────── PBR materials from the asset library ─────────
// Meshes without texture coordinates (the sculpted figures, shapes) get box-projected UVs.
function boxUV(geo, tile) {
  const p = geo.attributes.position, n = geo.attributes.normal; if (!p) return;
  if (!n) geo.computeVertexNormals();
  const N = geo.attributes.normal, uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const ax = Math.abs(N.getX(i)), ay = Math.abs(N.getY(i)), az = Math.abs(N.getZ(i));
    const x = p.getX(i) / tile, y = p.getY(i) / tile, z = p.getZ(i) / tile;
    if (ax >= ay && ax >= az) { uv[i * 2] = z; uv[i * 2 + 1] = y; } else if (ay >= az) { uv[i * 2] = x; uv[i * 2 + 1] = z; } else { uv[i * 2] = x; uv[i * 2 + 1] = y; }
  }
  geo.setAttribute('uv', new T.BufferAttribute(uv, 2));
}
const texCache = new Map();
async function texFrom(layer, key, srgb) {
  const m = layer.models.get(key); if (!m || !m.blob) return null;
  let t = texCache.get(m.blob);
  if (!t) {
    const bmp = await createImageBitmap(m.blob, { imageOrientation: 'flipY' }).catch(() => createImageBitmap(m.blob));
    t = new T.Texture(bmp); t.flipY = false; t.wrapS = t.wrapT = T.RepeatWrapping; t.anisotropy = 4;
    if (srgb) t.colorSpace = T.SRGBColorSpace;
    t.needsUpdate = true; capTexture(t); texCache.set(m.blob, t);
  }
  return t;
}
async function applyMaterial(node, mat, layer) {
  const base = mat.asset, tile = mat.tile || 0.5;
  const [map, normal, rough, ao] = await Promise.all([texFrom(layer, base + ':map', true), texFrom(layer, base + ':normal'), texFrom(layer, base + ':rough'), texFrom(layer, base + ':ao')]);
  if (!map) return;
  node.traverse((c) => {
    if (!c.isMesh || c.userData.outline) return;
    if (!c.geometry.attributes.uv || mat.project) { c.geometry = c.geometry.clone(); boxUV(c.geometry, tile); }
    const old = [].concat(c.material)[0] || {};
    const nm = new T.MeshStandardMaterial({ map, normalMap: normal || null, roughnessMap: rough || null, aoMap: ao || null, roughness: 1, metalness: 0, side: old.side ?? T.FrontSide });
    if (mat.tint) nm.color.set(mat.tint);
    c.material = nm;
  });
}

// Big textures cost memory and upload time on every layer; 2048 px is plenty for drawing.
function capTexture(tex, maxPx = 2048) {
  const img = tex && tex.image;
  if (!img || !img.width || Math.max(img.width, img.height) <= maxPx) return;
  const k = maxPx / Math.max(img.width, img.height);
  const c = makeCanvas(img.width * k, img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  tex.image = c; tex.needsUpdate = true;
}

// Materials that look wrong on a 3D layer:
// - glass made with transmission samples what is behind it, and a layer has nothing behind it
//   (transparent canvas), so it turns black: it becomes plain see-through glass instead
// - solid parts exported as "blend" (a car body, a grille, a badge) are sorted per object and
//   flicker or show through each other: their texture's alpha is checked, and when it is only
//   fully clear or fully solid (cut-outs) they are drawn as cut-outs, which never sort wrong
const alphaKind = new WeakMap();
function textureAlphaKind(tex) {
  const img = tex && tex.image; if (!img || !img.width) return 'unknown';
  if (alphaKind.has(img)) return alphaKind.get(img);
  let kind = 'unknown';
  try {
    const c = makeCanvas(64, 64), g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, 64, 64);
    const d = g.getImageData(0, 0, 64, 64).data; let clear = 0, soft = 0;
    for (let i = 3; i < d.length; i += 4) { if (d[i] < 13) clear++; else if (d[i] < 242) soft++; }
    const n = d.length / 4; kind = soft > n * 0.06 ? 'soft' : clear > 0 ? 'cutout' : 'opaque';
  } catch { /* unreadable image: leave it */ }
  alphaKind.set(img, kind); return kind;
}
function fixMaterial(m) {
  if (!m) return;
  if (m.transmission > 0) {
    m.transmission = 0; m.transparent = true; m.depthWrite = false;
    m.opacity = Math.min(Math.max(m.opacity < 1 ? m.opacity : 0.3, 0.2), 0.6);
    if (m.roughness !== undefined) m.roughness = Math.min(m.roughness, 0.1);
    m.needsUpdate = true; return;
  }
  if (m.transparent && m.opacity >= 0.99 && !m.userData.keepBlend) {
    const k = m.map ? textureAlphaKind(m.map) : (m.alphaMap ? 'unknown' : 'opaque');
    if (k === 'opaque' || k === 'cutout') { m.transparent = false; m.depthWrite = true; if (k === 'cutout') { m.alphaTest = 0.5; m.alphaToCoverage = true; /* smooth cut-out edges */ } m.needsUpdate = true; }
  }
}

// ───────── finding standard models inside other files (Clip Studio workaround) ─────────
const enc = (str) => new TextEncoder().encode(str);
function indexOf(u8, pat, from = 0) {
  outer: for (let i = from; i <= u8.length - pat.length; i++) {
    for (let k = 0; k < pat.length; k++) if (u8[i + k] !== pat[k]) continue outer;
    return i;
  }
  return -1;
}
export async function extractEmbeddedModel(u8, depth = 0) {
  if (depth > 2 || !u8 || u8.length < 16) return null;
  const head = new TextDecoder().decode(u8.slice(0, 16));
  // zip container
  if (u8[0] === 0x50 && u8[1] === 0x4b) {
    try {
      const { loadScript } = await import('./util.js');
      await loadScript('vendor/jszip.min.js');
      const zip = await window.JSZip.loadAsync(u8);
      const files = Object.values(zip.files).filter((e) => !e.dir).sort((a, b) => (b._data?.uncompressedSize || 0) - (a._data?.uncompressedSize || 0));
      for (const e of files) {
        const ext = e.name.split('.').pop().toLowerCase();
        if (['glb', 'gltf', 'vrm', 'fbx', 'obj'].includes(ext)) return { ext, bytes: await e.async('uint8array') };
      }
      for (const e of files) { const r = await extractEmbeddedModel(await e.async('uint8array'), depth + 1); if (r) return r; }
    } catch { /* not a readable zip */ }
  }
  // SQLite container: check every blob
  if (head.startsWith('SQLite format 3')) {
    try {
      const { getSql } = await import('./importers.js');
      const SQL = await getSql();
      const db = new SQL.Database(u8);
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table'")[0];
      for (const [t] of tables ? tables.values : []) {
        const res = db.exec(`SELECT * FROM "${t}"`)[0];
        for (const row of res ? res.values : []) for (const v of row) {
          if (v instanceof Uint8Array && v.length > 64) { const r = await extractEmbeddedModel(v, depth + 1); if (r) { db.close(); return r; } }
        }
      }
      db.close();
    } catch { /* not readable */ }
  }
  // binary glTF / VRM
  let i = indexOf(u8, enc('glTF'));
  while (i >= 0) {
    const dv = new DataView(u8.buffer, u8.byteOffset + i);
    if (u8.length - i >= 12 && dv.getUint32(4, true) === 2) {
      const len = dv.getUint32(8, true);
      if (len > 20 && i + len <= u8.length) return { ext: 'glb', bytes: u8.slice(i, i + len) };
    }
    i = indexOf(u8, enc('glTF'), i + 4);
  }
  // binary or ASCII FBX
  i = indexOf(u8, enc('Kaydara FBX Binary'));
  if (i >= 0) return { ext: 'fbx', bytes: u8.slice(i) };
  i = indexOf(u8, enc('; FBX '));
  if (i >= 0) return { ext: 'fbx', bytes: u8.slice(i) };
  // plain OBJ text
  if (depth > 0 || /^(#|v |o |g |mtllib)/.test(head) || indexOf(u8.slice(0, 4096), enc('\nv ')) >= 0) {
    const txt = new TextDecoder().decode(u8.slice(0, 200000));
    const m = txt.match(/v\s+-?[\d.]+\s+-?[\d.]+\s+-?[\d.]+/);
    if (m && /^f\s+\d/m.test(txt)) {
      // start at the first vertex record so leading container bytes don't confuse the parser
      const start = new TextEncoder().encode(txt.slice(0, m.index)).length;
      return { ext: 'obj', bytes: u8.slice(start) };
    }
  }
  return null;
}

async function loadModel(m) {
  if (!m) return null;
  const buf = await m.blob.arrayBuffer();
  let root;
  if (m.ext === 'glb' || m.ext === 'gltf' || m.ext === 'vrm') {
    const g = await new Promise((res, rej) => new T.GLTFLoader().parse(buf, '', res, rej));
    root = g.scene;
  } else if (m.ext === 'fbx') root = new T.FBXLoader().parse(buf, '');
  else if (m.ext === 'obj') root = new T.OBJLoader().parse(new TextDecoder().decode(buf));
  else if (m.ext === 'blend') root = (await import('./blendfile.js')).blendToThree(buf, T); // read directly, no export needed
  if (root instanceof Promise) root = await root;
  if (!root) return null;
  let tris = 0;
  root.traverse((c) => {
    if (c.isMesh && c.geometry) {
      const g = c.geometry;
      tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
      for (const m of [].concat(c.material || [])) { for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap']) capTexture(m[key]); fixMaterial(m); }
    }
    if (c.isMesh && c.geometry && !c.geometry.attributes.normal) c.geometry.computeVertexNormals();
    // tolerate models with inconsistent face winding
    if (c.isMesh) for (const m of [].concat(c.material || [])) m.side = T.DoubleSide;
    if (c.isMesh && (!c.material || c.material.type === 'MeshPhongMaterial' && m.ext === 'obj')) c.material = new T.MeshStandardMaterial({ color: '#cfcac2', roughness: 0.7 });
  });
  // normalise: feet on the ground, ~1.7 units tall, centred (asset-library models keep their
  // real-world size in metres, so a chair stays chair-sized next to the figures)
  const box = new T.Box3().setFromObject(root), size = box.getSize(new T.Vector3());
  const big = Math.max(size.x, size.y, size.z);
  let k = m.real && big > 0.02 && big < 200 ? 1 : 1.7 / Math.max(size.y, size.x * 0.6, size.z * 0.6, 1e-6);
  // a car or a person modelled in the wrong units: scaled to a believable size
  if (m.real && m.fit === 'vehicle') { const len = Math.max(size.x, size.z); if (len > 0 && (len < 1.5 || len > 30)) k = 4.6 / len; }
  if (m.real && m.fit === 'person' && size.y > 0 && (size.y < 0.5 || size.y > 3)) k = 1.7 / size.y;
  const wrap = new T.Group();
  root.scale.multiplyScalar(k);
  const c = box.getCenter(new T.Vector3());
  root.position.set(-c.x * k, -box.min.y * k, -c.z * k);
  wrap.add(root);
  wrap.userData.tris = tris;
  return wrap;
}

// The camera that sees the scene the way the canvas's perspective guide is drawn: lens from the
// two vanishing points (they are 90° apart in the world), tilt from the eye level, turn so the
// world's X axis runs to the first vanishing point. Keeps the camera's target and distance.
// 1-point: the lens stays, the camera looks down the world's Z to the point. Returns null for
// guides a normal lens can't match (curved, fisheye, isometric).
export function cameraFromGuide(doc, cam) {
  const g = doc.persp; if (!g || !g.vps || !g.vps.length || !['1pt', '2pt', '3pt'].includes(g.type)) return null;
  const W = doc.width, H = doc.height, cx = W / 2, cy = H / 2, v1 = g.vps[0], v2 = g.vps[1];
  let f = (H / 2) / Math.tan(((cam.fov || 35) * Math.PI / 180) / 2);
  if (g.type !== '1pt' && v2) { const d = -((v1.x - cx) * (v2.x - cx) + (v1.y - cy) * (v2.y - cy)); if (d > 1) f = Math.sqrt(d); else return null; }
  const fov = Math.max(5, Math.min(120, (2 * Math.atan((H / 2) / f) * 180) / Math.PI));
  // eye level at the middle column → tilt
  const hy = g.type === '1pt' || !v2 || Math.abs(v2.x - v1.x) < 1e-6 ? v1.y : v1.y + ((cx - v1.x) * (v2.y - v1.y)) / (v2.x - v1.x);
  const pitch = Math.atan((hy - cy) / f); // eye level below the middle = looking up
  const tgt = new T.Vector3(...cam.target), dist = Math.max(0.5, new T.Vector3(...cam.pos).distanceTo(tgt));
  const axis = g.type === '1pt' ? new T.Vector3(0, 0, -1) : new T.Vector3(1, 0, 0);
  const test = new T.PerspectiveCamera(fov, W / H, 0.01, 1e7);
  let best = null;
  const a0 = Math.atan2(v1.x - cx, Math.hypot(f, hy - cy));
  for (const a of [a0, -a0, Math.PI - a0, Math.PI + a0]) {
    // forward: the axis turned by a about the vertical, then tilted
    const fh = axis.clone().applyAxisAngle(new T.Vector3(0, 1, 0), a);
    const fwd = fh.multiplyScalar(Math.cos(pitch)).add(new T.Vector3(0, Math.sin(pitch), 0)).normalize();
    const pos = tgt.clone().sub(fwd.clone().multiplyScalar(dist));
    test.position.copy(pos); test.lookAt(tgt); test.updateMatrixWorld(true);
    const far = pos.clone().add(axis.clone().multiplyScalar(1e5)).project(test);
    if (far.z > 1) continue; // behind the camera
    const err = Math.hypot((far.x + 1) / 2 * W - v1.x, (1 - far.y) / 2 * H - v1.y);
    if (!best || err < best.err) best = { err, pos: pos.toArray() };
  }
  return best ? { pos: best.pos, target: tgt.toArray(), fov: +fov.toFixed(2) } : null;
}
function applySceneSettings(layer, rt, doc) {
  const s = layer.scene3d;
  if (s.followPersp && !layer._shot) { const c2 = cameraFromGuide(doc, s.camera); if (c2) s.camera = c2; }
  // lens: flat (orthographic), fish-eye (a wider render bent into a curved image) or normal
  const cs = layer._shot || s.camera, A = doc.width / doc.height, pc = (rt.pcam ||= rt.camera);
  const dist = Math.max(1e-3, new T.Vector3(...cs.pos).distanceTo(new T.Vector3(...cs.target)));
  rt.lens = null;
  let c = pc;
  if (cs.ortho) {
    const oc = (rt.ocam ||= new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 4000)), hh = dist * Math.tan((cs.fov * Math.PI / 180) / 2);
    Object.assign(oc, { left: -hh * A, right: hh * A, top: hh, bottom: -hh, near: 0.01, far: dist * 8 + 2000 }); oc.fov = cs.fov; c = oc;
  } else {
    const k = Math.max(0, Math.min(1, cs.fish || 0));
    pc.fov = cs.fov;
    if (k > 0.001) { rt.lens = lensFor(cs.fov, A, k); pc.fov = 2 * Math.atan(rt.lens.tanR / Math.sqrt(A * A + 1)) * 180 / Math.PI; }
  }
  rt.camera = c;
  if (c.isPerspectiveCamera) c.aspect = A;
  c.updateProjectionMatrix();
  c.position.set(...cs.pos); c.lookAt(new T.Vector3(...cs.target));
  // Dutch angle: the camera turned about its own view line
  if (cs.roll) c.rotateZ(-cs.roll * Math.PI / 180);
  // lens shift (like an architect's shift lens): the picture slides up / down without turning the
  // camera, so a level camera keeps vertical lines straight (two-point perspective)
  if (cs.shift) { c.updateMatrixWorld(); c.projectionMatrix.elements[9] += cs.shift; c.projectionMatrixInverse.copy(c.projectionMatrix).invert(); }
  applyLighting(s, rt, cs, dist);
  rt.outlineW.value = s.outline ? s.outlineWidth : 0;
  rt.scene.traverse((o) => { if (o.userData.outline) o.visible = !!s.outline; });
}

const LOCK_ON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2" fill="currentColor"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
const LOCK_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.6-1.7"/></svg>';
// Lighting styles. Studio: the soft key + ambient set on the pad. The others are dramatic
// looks: little ambient light, a hard key that casts shadows, and for some a rim light from
// behind that cuts a bright edge around the silhouette. The pad still sets the key's direction
// (Top light and From below fix its height).
export const LIGHT_STYLES = [
  ['studio', 'Studio'], ['dramatic', 'Dramatic'], ['rim', 'Rim light'], ['top', 'Top light'], ['below', 'From below'],
];
const STYLE = {
  //        key×   ambient×  rim   fill  shadows  elevation (null = the pad's)
  studio:   { key: 1,   amb: 1,    rim: 0,   fill: 0,    sh: false, el: null },
  dramatic: { key: 1.35, amb: 0.1,  rim: 1.5, fill: 0.1,  sh: true,  el: null, turn: 78,  lift: 22 },
  rim:      { key: 0.45, amb: 0.07, rim: 4.5, fill: 0,    sh: true,  el: null, turn: 110, lift: 18 },
  top:      { key: 1.5,  amb: 0.1,  rim: 0.6, fill: 0,    sh: true,  el: 82,   turn: 20 },
  below:    { key: 1.0,  amb: 0.06, rim: 0.8, fill: 0,    sh: true,  el: -35,  turn: 50 },
};
// choosing a style swings the key to that style's usual angle, measured from the camera
export function setLightStyle(s, style) {
  const L = s.light, st = STYLE[style] || STYLE.studio; L.style = style;
  if (st.turn == null) return;
  const c = s.camera, caz = Math.atan2(c.pos[0] - c.target[0], c.pos[2] - c.target[2]) * 180 / Math.PI;
  const side = ((L.az - caz + 540) % 360) - 180 < 0 ? -1 : 1;
  L.az = Math.round(((caz + side * st.turn) + 540) % 360 - 180);
  if (st.lift != null) L.el = st.lift;
}
const dirVec = (az, el, r) => new T.Vector3(Math.sin(az) * Math.cos(el) * r, Math.sin(el) * r, Math.cos(az) * Math.cos(el) * r);
function applyLighting(s, rt, cs, dist) {
  const L = s.light, st = STYLE[L.style] || STYLE.studio, shadows = st.sh || !!L.shadows;
  // (Below: the same direction on the pad, but the light comes up from under the model)
  const elD = st.el ?? L.el, below = L.below && L.style !== 'below';
  const tgt = new T.Vector3(...cs.target), az = L.az * Math.PI / 180, el = (below ? -Math.abs(elD) : elD) * Math.PI / 180;
  const R = Math.max(4, dist * 3);
  rt.sun.position.copy(tgt).add(dirVec(az, el, R)); rt.sun.target.position.copy(tgt);
  rt.sun.intensity = L.intensity * st.key; rt.hemi.intensity = L.ambient * st.amb;
  // rim: from behind the model as seen by the camera, on the far side of the key, a bit above
  const cam = new T.Vector3(...cs.pos), caz = Math.atan2(cam.x - tgt.x, cam.z - tgt.z);
  const side = Math.sin(az - caz) >= 0 ? 1 : -1, raz = caz + Math.PI - side * 0.55;
  rt.rim.position.copy(tgt).add(dirVec(raz, 0.45, R)); rt.rim.target.position.copy(tgt);
  rt.rim.intensity = L.intensity * st.rim * (L.rim ?? 1);
  // a faint cool fill from the opposite side, so the shadow side isn't solid black
  rt.fill.position.copy(tgt).add(dirVec(az + Math.PI, 0.2, R)); rt.fill.target.position.copy(tgt);
  rt.fill.intensity = L.intensity * st.fill; rt.fill.color.set(0xa9bbe0); rt.rim.color.set(L.style === 'rim' ? 0xffffff : 0xfff2e0);
  // shadows: a box around what the camera sees
  const r = getRenderer(); r.shadowMap.enabled = true; r.shadowMap.type = T.PCFSoftShadowMap;
  rt.sun.castShadow = shadows;
  if (shadows) {
    const half = Math.max(0.8, dist * Math.tan((cs.fov * Math.PI / 180) / 2) * 1.6), sc = rt.sun.shadow.camera;
    rt.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sc, { left: -half, right: half, top: half, bottom: -half, near: Math.max(0.01, R - half * 3), far: R + half * 3 }); sc.updateProjectionMatrix();
    rt.sun.shadow.bias = -0.0004; rt.sun.shadow.normalBias = half * 0.004;
  }
  if (shadows || rt._shadows) {
    rt.scene.traverse((o) => {
      if (!o.isMesh) return;
      const on = shadows && !o.userData.outline && !o.userData.overlay && !o.userData.handle && !isGizmoPart(rt, o);
      o.castShadow = on; o.receiveShadow = on;
    });
  }
  if (rt._shadows !== shadows) { rt._shadows = shadows; rt.scene.traverse((o) => { if (o.material) [].concat(o.material).forEach((m) => { m.needsUpdate = true; }); }); }
}
function isGizmoPart(rt, o) { for (let p = o; p; p = p.parent) if (p === rt.gizmo || (rt.groupBoxes && rt.groupBoxes.includes && rt.groupBoxes.includes(p))) return true; return false; }

// Renders the layer's 3D scene into its canvas. scale < 1 = quick preview while dragging.
export async function render3D(layer, doc, scale = 1) {
  const rt = await runtimeFor(layer);
  renderNow(layer, doc, rt, scale);
  return rt;
}

function getRenderer() {
  if (!renderer) {
    renderer = new T.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.NoToneMapping;
    renderer.setPixelRatio(1);
    renderer.setClearColor(0x000000, 0);
  }
  return renderer;
}
// a soft photo-studio room (big top light, warm key, cool fill, dark floor) as a reflection map
let envTex = null;
function studioEnv() {
  if (envTex) return envTex;
  const pm = new T.PMREMGenerator(getRenderer()), sc = new T.Scene();
  sc.add(new T.Mesh(new T.BoxGeometry(10, 10, 10), new T.MeshBasicMaterial({ color: 0x6f6b66, side: T.BackSide })));
  const panel = (w, h, p, c, k) => { const m = new T.Mesh(new T.PlaneGeometry(w, h), new T.MeshBasicMaterial({ color: new T.Color(c).multiplyScalar(k), side: T.DoubleSide })); m.position.set(...p); m.lookAt(0, 0, 0); sc.add(m); };
  panel(6, 6, [0, 4.9, 0], '#ffffff', 3); panel(4, 3, [4.9, 1.5, 2], '#fff2e0', 2.2); panel(3, 3, [-4.9, 2, -1], '#e3ecff', 1.4);
  const floor = new T.Mesh(new T.PlaneGeometry(10, 10), new T.MeshBasicMaterial({ color: 0x2a2826 })); floor.rotation.x = -Math.PI / 2; floor.position.y = -4.9; sc.add(floor);
  envTex = pm.fromScene(sc, 0.04).texture;
  pm.dispose();
  return envTex;
}

// Synchronous render once the scene exists (used for live dragging).
// A rigged person exported lying down (Z-up rigs such as Unreal Engine's) or facing away: turned
// to stand on the floor facing the camera, like the drawing figures, before it is matched to joints
// the canvas's 3D layers: in an animation they sit beside the tracks (doc.layers), drawn under them
const ARM_STEPS = [['elbowL', 'Tap its LEFT elbow (on your right when it faces you)'], ['handL', 'Tap its LEFT wrist'], ['elbowR', 'Tap its RIGHT elbow (on your left)'], ['handR', 'Tap its RIGHT wrist']];
export const layers3D = (d) => (d ? (d.mode === 'animate' ? d.layers : d.items).filter((it) => it.type === '3d') : []);
function standUpright(node) {
  const bones = []; node.traverse((o) => { if (o.isBone) bones.push(o); });
  if (bones.length < 5) return node;
  const find = (re) => bones.find((b) => re.test(b.name.replace(/_\d+$/, '')));
  const head = find(/^(mixamorig:?)?head$|(^|[_.:\s])head$/i), hips = find(/pelvis|hips?$/i);
  if (!head || !hips) return node;
  node.updateMatrixWorld(true);
  const wp = (b) => b.getWorldPosition(new T.Vector3()), up = wp(head).sub(wp(hips));
  if (up.lengthSq() < 1e-10) return node;
  const qUp = new T.Quaternion().setFromUnitVectors(up.clone().normalize(), new T.Vector3(0, 1, 0));
  // then facing: the figure's left side toward +X
  const side = (re) => find(re);
  const L = side(/(upper_?arm|shoulder|clavicle|arm)[._\s-]?(l|left)$|^(left)[._\s-]?(upper_?arm|shoulder|arm)$|mixamorig:?leftarm$/i), R = side(/(upper_?arm|shoulder|clavicle|arm)[._\s-]?(r|right)$|^(right)[._\s-]?(upper_?arm|shoulder|arm)$|mixamorig:?rightarm$/i);
  let q = qUp;
  if (L && R) { const lr = wp(L).sub(wp(R)).applyQuaternion(qUp); lr.y = 0; if (lr.lengthSq() > 1e-10) q = new T.Quaternion().setFromUnitVectors(lr.normalize(), new T.Vector3(1, 0, 0)).multiply(qUp); }
  if (2 * Math.acos(Math.min(1, Math.abs(q.w))) < 0.15) return node; // already standing, facing forward
  // turned inside a wrapper: the outer group is what the object's own place and rotation move
  node.quaternion.premultiply(q); node.updateMatrixWorld(true);
  const box = new T.Box3().setFromObject(node), c = box.getCenter(new T.Vector3());
  node.position.x -= c.x; node.position.z -= c.z; node.position.y -= box.min.y; // on the floor, centred
  const wrap = new T.Group(); wrap.add(node); wrap.userData = { ...node.userData }; wrap.updateMatrixWorld(true);
  return wrap;
}

// ── drawings on the models (like Clip Studio's drawing on a 3D model) ──
// A mark is a line drawn onto a model's surface: every point is stored as a spot on one triangle of
// one of its meshes (mesh number, triangle, two barycentric weights), so the line stays on the skin
// when the model turns, is posed or reshaped. o.marks = [{ c: colour, w: width / model scale, p: [[mesh, tri, u, v], …] }]
function markMeshes(e) { const out = []; e.node.traverse((m) => { if (m.isMesh && !m.userData.outline && !m.userData.overlay && !m.userData.handle) out.push(m); }); return out; }
function surfPoint(mesh, f, u, v) {
  const g = mesh.geometry, idx = g.index, P = g.attributes.position; if (!P) return null;
  const ia = idx ? idx.getX(f * 3) : f * 3, ib = idx ? idx.getX(f * 3 + 1) : f * 3 + 1, ic = idx ? idx.getX(f * 3 + 2) : f * 3 + 2;
  if (Math.max(ia, ib, ic) >= P.count) return null;
  const A = mesh.getVertexPosition(ia, new T.Vector3()).applyMatrix4(mesh.matrixWorld), B = mesh.getVertexPosition(ib, new T.Vector3()).applyMatrix4(mesh.matrixWorld), C = mesh.getVertexPosition(ic, new T.Vector3()).applyMatrix4(mesh.matrixWorld);
  const n = B.clone().sub(A).cross(C.clone().sub(A)); if (n.lengthSq() < 1e-20) return null;
  return { p: A.multiplyScalar(1 - u - v).add(B.multiplyScalar(u)).add(C.multiplyScalar(v)), n: n.normalize() };
}
// the marks of every model, as flat ink ribbons lying on the surface (hidden where the model turns away)
// Each finished line keeps its ribbon until the model moves, turns, is posed or reshaped, so a model
// with many lines on it doesn't rebuild all of them for every pencil movement (that made drawing
// grind to a halt). A point may carry a width factor from the pencil's pressure (5th value).
const markCache = new WeakMap();
function markRibbon(mk, meshes, ws, c) {
  const w0 = (mk.w || 0.003) * ws, pts = [];
  for (const [mi, f, u, v, k] of mk.p) { const ms = meshes[mi]; const sp = ms && surfPoint(ms, f, u, v); if (sp) { sp.k = k ?? 1; pts.push(sp); } }
  const pos = [], col = [], ind = [];
  if (pts.length < 2) return { pos, col, ind };
  c.set(mk.c || '#111111');
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)].p, b = pts[Math.min(pts.length - 1, i + 1)].p, t = b.clone().sub(a);
    // pressure width, smoothed over the neighbours; the ends taper a little like an ink line
    const k = (pts[Math.max(0, i - 1)].k + pts[i].k * 2 + pts[Math.min(pts.length - 1, i + 1)].k) / 4;
    const end = Math.min(1, 0.45 + 0.55 * Math.min(i, pts.length - 1 - i) / 2), w = w0 * k * end;
    let side = t.cross(pts[i].n); if (side.lengthSq() < 1e-14) side = new T.Vector3(0, 1, 0); side.normalize().multiplyScalar(w / 2);
    const q = pts[i].p.clone().add(pts[i].n.clone().multiplyScalar(w0 * 0.35 + 0.0004));
    const base = pos.length / 3;
    pos.push(...q.clone().add(side).toArray(), ...q.clone().sub(side).toArray()); col.push(c.r, c.g, c.b, c.r, c.g, c.b);
    if (i > 0) ind.push(base - 2, base - 1, base, base - 1, base + 1, base);
  }
  return { pos, col, ind };
}
function updateMarks(rt) {
  rt.markMeshes ||= new Map();
  for (const [id, m] of rt.markMeshes) if (!rt.objs.has(id) || !(rt.objs.get(id).data.marks || []).length) { rt.scene.remove(m); m.geometry.dispose(); rt.markMeshes.delete(id); }
  for (const [id, e] of rt.objs) {
    const d = e.data, marks = d.marks; if (!marks || !marks.length) continue;
    let m = rt.markMeshes.get(id);
    if (m) m.visible = e.node.visible;
    if (!e.node.visible) continue;
    // where the model is and how it's posed: a line's ribbon is reused while this stays the same
    const st = JSON.stringify([d.pose, d.quat, d.pos, d.scale, d.shape, d.headSize, d.attach]);
    let meshes = null, ws = 1;
    const c = new T.Color(), pos = [], col = [], ind = [];
    for (const mk of marks) {
      let r = markCache.get(mk);
      if (!r || r.st !== st || r.n !== mk.p.length || r.c !== mk.c || r.w !== mk.w) {
        if (!meshes) { e.node.updateMatrixWorld(true); meshes = markMeshes(e); ws = e.node.getWorldScale(new T.Vector3()).x; }
        r = { st, n: mk.p.length, c: mk.c, w: mk.w, ...markRibbon(mk, meshes, ws, c) };
        markCache.set(mk, r);
      }
      const base = pos.length / 3;
      for (const v of r.pos) pos.push(v);
      for (const v of r.col) col.push(v);
      for (const v of r.ind) ind.push(v + base);
    }
    if (!m) {
      m = new T.Mesh(new T.BufferGeometry(), new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }));
      m.userData.overlay = true; m.raycast = () => {}; m.frustumCulled = false; m.renderOrder = 2;
      rt.scene.add(m); rt.markMeshes.set(id, m);
    }
    m.geometry.dispose(); m.geometry = new T.BufferGeometry();
    m.geometry.setAttribute('position', new T.Float32BufferAttribute(pos, 3)); m.geometry.setAttribute('color', new T.Float32BufferAttribute(col, 3)); m.geometry.setIndex(ind);
  }
}
// ── body shape for rigged models from a file (breasts, waist, hips, butt, thighs) ──
// The model's own mesh is reshaped in its rest (bind) space, so poses carry the new shape.
// Landmarks come from the skin: which of our joints each vertex follows (torso / arms / thighs),
// so it works on any rigged human, whatever its proportions. 0.5 = as modelled.
export const MODEL_SHAPE = [['breast', 'Breasts'], ['breastLift', 'Breast lift'], ['waist', 'Waist'], ['hips', 'Hips'], ['butt', 'Butt'], ['thighs', 'Thighs']];
const TORSO_J = new Set(['pelvis', 'spine', 'chest']);
const isArmJ = (n) => /^(clav|shoulder|elbow|hand|thumb|index|middle|ring|pinky)/.test(n || '');
const isThighJ = (n) => /^hip[LR]$/.test(n || '');
function shapeFrame(e, meshes) {
  const jb = e.fig.jointOfBone, M0i = meshes[0].matrixWorld.clone().invert();
  const per = meshes.map((m) => {
    const g = m.geometry, P = g.userData.pos0, si = g.attributes.skinIndex, sw = g.attributes.skinWeight, n = P.length / 3;
    const Mi = M0i.clone().multiply(m.matrixWorld), q = new Float32Array(n * 3), wT = new Float32Array(n), wA = new Float32Array(n), wTh = new Float32Array(n), side = new Int8Array(n), dom = new Array(n);
    const v = new T.Vector3();
    for (let i = 0; i < n; i++) {
      v.set(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]).applyMatrix4(Mi); q[i * 3] = v.x; q[i * 3 + 1] = v.y; q[i * 3 + 2] = v.z;
      let best = -1, bn = null;
      for (let k = 0; k < 4; k++) {
        const w = sw.getComponent(i, k); if (w <= 0) continue;
        const jn = jb.get(m.skeleton.bones[si.getComponent(i, k)]);
        if (TORSO_J.has(jn)) wT[i] += w; else if (isArmJ(jn)) wA[i] += w; else if (isThighJ(jn)) { wTh[i] += w; side[i] = jn.endsWith('L') ? 1 : -1; }
        if (w > best) { best = w; bn = jn; }
      }
      dom[i] = bn;
    }
    return { m, Mi, q, wT, wA, wTh, side, dom, n };
  });
  // centroids of the parts the vertices mostly follow
  const acc = {}; const add = (k, x, y, z) => { const a = acc[k] ||= [0, 0, 0, 0]; a[0] += x; a[1] += y; a[2] += z; a[3]++; };
  for (const p of per) for (let i = 0; i < p.n; i++) { const d = p.dom[i]; if (d) add(d, p.q[i * 3], p.q[i * 3 + 1], p.q[i * 3 + 2]); }
  const C = (k) => acc[k] && acc[k][3] ? new T.Vector3(acc[k][0] / acc[k][3], acc[k][1] / acc[k][3], acc[k][2] / acc[k][3]) : null;
  const pel = C('pelvis') || C('spine'), neck = C('neck') || C('head'), shL = C('shoulderL'), shR = C('shoulderR');
  if (!pel || !neck || !shL || !shR) return null;
  const U = neck.clone().sub(pel), Hn = U.length(); U.normalize();
  const Lv = shL.clone().sub(shR); Lv.sub(U.clone().multiplyScalar(Lv.dot(U))); const W = Lv.length() / 2; Lv.normalize();
  const F = Lv.clone().cross(U).normalize(); // facing: left × up
  // every vertex in body coordinates: u up from the pelvis, l to the left, f to the front
  for (const p of per) {
    p.u = new Float32Array(p.n); p.l = new Float32Array(p.n); p.f = new Float32Array(p.n);
    for (let i = 0; i < p.n; i++) { const x = p.q[i * 3] - pel.x, y = p.q[i * 3 + 1] - pel.y, z = p.q[i * 3 + 2] - pel.z; p.u[i] = x * U.x + y * U.y + z * U.z; p.l[i] = x * Lv.x + y * Lv.y + z * Lv.z; p.f[i] = x * F.x + y * F.y + z * F.z; }
  }
  // the front of the facing check: a chest sticks out more at the front than the back does
  // breast / butt centres: the most forward (backward) torso point on each side
  const peak = (sgnF, u0, u1, wkey) => [1, -1].map((s) => {
    let best = null;
    for (const p of per) for (let i = 0; i < p.n; i++) {
      if (p[wkey][i] < 0.5 || p.wA[i] > 0.2 || p.u[i] < u0 || p.u[i] > u1) continue;
      const l = p.l[i] * s; if (l < 0.1 * W || l > 0.95 * W) continue;
      const f = p.f[i] * sgnF; if (!best || f > best.f) best = { f, u: p.u[i], l: p.l[i] };
    }
    return best && { u: best.u, l: best.l, f: best.f * sgnF };
  });
  const breasts = peak(1, 0.42 * Hn, 0.9 * Hn, 'wT');
  for (const p of per) { p.wTT = new Float32Array(p.n); for (let i = 0; i < p.n; i++) p.wTT[i] = Math.min(1, p.wT[i] + p.wTh[i]); }
  const butts = peak(-1, -0.45 * Hn, 0.22 * Hn, 'wTT');
  // thigh centres (left / right) across the leg
  const th = [1, -1].map((s) => { let x = 0, z = 0, n = 0; for (const p of per) for (let i = 0; i < p.n; i++) if (p.wTh[i] > 0.6 && p.side[i] === s) { x += p.l[i]; z += p.f[i]; n++; } return n ? { l: x / n, f: z / n } : null; });
  // the thigh bones (hip to knee) in the same coordinates: the slider thickens the leg round its bone
  const bone = (s) => {
    const S = s > 0 ? 'L' : 'R', out = [];
    for (const m of meshes) for (const [i, b] of m.skeleton.bones.entries()) { const n = jb.get(b), k = n === 'hip' + S ? 0 : n === 'knee' + S ? 1 : -1; if (k < 0 || out[k] || (b.parent && jb.get(b.parent) === n)) continue;
      const v = new T.Vector3().setFromMatrixPosition(m.skeleton.boneInverses[i].clone().invert()).applyMatrix4(m.bindMatrixInverse).applyMatrix4(M0i.clone().multiply(m.matrixWorld)).sub(pel); out[k] = { u: v.dot(U), l: v.dot(Lv), f: v.dot(F) }; }
    return out[0] && out[1] && out[0].u - out[1].u > 0.1 * Hn ? out : null;
  };
  const thBone = [bone(1), bone(-1)];
  return { per, U, Lv, F, Hn, W, breasts, butts, th, thBone };
}
function shapeModel(e) {
  const fig = e.fig; if (!fig || !fig.jointOfBone || fig.planar || e.rig !== 'human') return;
  const sh = e.data.shape || {}, key = JSON.stringify(sh);
  if ((e._shapeKey ?? '{}') === key) return;
  e._shapeKey = key;
  const meshes = []; e.node.traverse((m) => { if (m.isSkinnedMesh && !m.userData.outline && m.geometry.attributes.skinIndex) meshes.push(m); });
  if (!meshes.length) return;
  if (!e._ownGeo) {
    // its own copy of the mesh (another copy of the same model keeps its shape); the ink shell follows
    const swap = new Map(); for (const m of meshes) swap.set(m.geometry, m.geometry.clone());
    e.node.traverse((o) => { if (o.isMesh && swap.has(o.geometry)) o.geometry = swap.get(o.geometry); });
    for (const m of meshes) { const g = m.geometry; g.userData.pos0 = g.attributes.position.array.slice(); g.userData.nrm0 = g.attributes.normal ? g.attributes.normal.array.slice() : null; }
    e._ownGeo = true;
  }
  const fr = e._shapeFr || (e._shapeFr = shapeFrame(e, meshes)); if (!fr) return;
  const a = (k) => Math.max(-1, Math.min(1, ((sh[k] ?? 0.5) - 0.5) * 2));
  const aB = a('breast'), aL = a('breastLift'), aW = a('waist'), aH = a('hips'), aBt = a('butt'), aT = a('thighs');
  const { Hn, W, U, Lv, F } = fr, rB = 0.36 * W, rBt = 0.5 * W;
  const gauss = (x) => Math.exp(-x * x);
  const tmp = new T.Vector3(), MiInv = new T.Matrix4();
  for (const p of fr.per) {
    const g = p.m.geometry, P0 = g.userData.pos0, out = g.attributes.position.array; MiInv.copy(p.Mi).invert();
    const moved = new Uint8Array(p.n);
    for (let i = 0; i < p.n; i++) {
      let u = p.u[i], l = p.l[i], f = p.f[i]; const u0 = u, l0 = l, f0 = f;
      const body = 1 - p.wA[i];
      // breasts: pushed out from the chest (and up / down for the lift)
      if ((aB || aL) && p.wT[i] > 0.05) fr.breasts.forEach((c) => {
        if (!c) return;
        // a round dome (not a cone): full in the middle, easing to nothing at its rim
        const d2 = ((u0 - c.u) ** 2 + ((l0 - c.l) * 0.9) ** 2) / (rB * rB);
        if (d2 >= 1) return;
        const front = Math.max(0, Math.min(1, (f0 - (c.f - 0.9 * rB)) / (0.6 * rB)));
        const dome = Math.sqrt(1 - d2), k = dome * (1 - d2) * p.wT[i] * body * front;
        f += aB * (aB > 0 ? 0.42 : 0.3) * rB * k; l += aB * 0.1 * rB * k * Math.sign(c.l); u += aL * 0.3 * rB * k - Math.max(0, aB) * 0.14 * rB * k * k;
      });
      // waist: narrower / wider round the middle
      if (aW && p.wT[i] > 0.05) { const k = gauss((u0 - 0.33 * Hn) / (0.17 * Hn)) * p.wT[i] * body; l *= 1 + aW * 0.22 * k; f *= 1 + aW * 0.1 * k; }
      // hips: wider at the hip bones (torso and the top of the thighs)
      if (aH) { const k = gauss((u0 + 0.06 * Hn) / (0.2 * Hn)) * Math.min(1, p.wT[i] + p.wTh[i]) * body; l += l0 * aH * 0.24 * k; }
      // butt: pushed back from the seat
      if (aBt) fr.butts.forEach((c) => {
        if (!c) return; const wt = Math.min(1, p.wT[i] + p.wTh[i]); if (wt < 0.05) return;
        const d2 = ((u0 - c.u) ** 2 + ((l0 - c.l) * 0.85) ** 2) / (rBt * rBt); if (d2 >= 1) return;
        const back = Math.max(0, Math.min(1, ((c.f + 0.9 * rBt) - f0) / (0.6 * rBt)));
        const k = Math.sqrt(1 - d2) * (1 - d2) * wt * body * back;
        f -= aBt * (aBt > 0 ? 0.36 : 0.25) * rBt * k; u += aBt * 0.05 * rBt * k;
      });
      // thighs: fuller / slimmer around each leg
      if (aT && p.wTh[i] > 0.05) { const si = p.side[i] > 0 ? 0 : 1, tb = fr.thBone[si]; let c = fr.th[si]; if (tb) { const t = Math.max(0, Math.min(1, (tb[0].u - u0) / (tb[0].u - tb[1].u))); c = { l: tb[0].l + (tb[1].l - tb[0].l) * t, f: tb[0].f + (tb[1].f - tb[0].f) * t }; } if (c) { const k = p.wTh[i] * gauss(Math.max(0, -u0 - 0.35 * Hn) / (0.6 * Hn)) * body; l += (l0 - c.l) * aT * 0.25 * k; f += (f0 - c.f) * aT * 0.25 * k; } }
      const du = u - u0, dl = l - l0, df = f - f0;
      if (Math.abs(du) + Math.abs(dl) + Math.abs(df) < 1e-7) { out[i * 3] = P0[i * 3]; out[i * 3 + 1] = P0[i * 3 + 1]; out[i * 3 + 2] = P0[i * 3 + 2]; continue; }
      moved[i] = 1;
      tmp.set(p.q[i * 3] + U.x * du + Lv.x * dl + F.x * df, p.q[i * 3 + 1] + U.y * du + Lv.y * dl + F.y * df, p.q[i * 3 + 2] + U.z * du + Lv.z * dl + F.z * df).applyMatrix4(MiInv);
      out[i * 3] = tmp.x; out[i * 3 + 1] = tmp.y; out[i * 3 + 2] = tmp.z;
    }
    g.attributes.position.needsUpdate = true;
    reNormal(g, moved);
    g.boundingBox = null; g.boundingSphere = null;
  }
}
// normals again where the shape changed, smooth across the mesh's split seams
function reNormal(g, moved) {
  const nA = g.attributes.normal; if (!nA) return;
  const N0 = g.userData.nrm0, P = g.attributes.position.array, P0 = g.userData.pos0, n = P.length / 3;
  if (!g.userData.weld) { const map = new Map(), id = new Int32Array(n); for (let i = 0; i < n; i++) { const k = Math.round(P0[i * 3] * 1e4) + ',' + Math.round(P0[i * 3 + 1] * 1e4) + ',' + Math.round(P0[i * 3 + 2] * 1e4); let x = map.get(k); if (x === undefined) map.set(k, x = map.size); id[i] = x; } g.userData.weld = { id, count: map.size }; }
  const { id, count } = g.userData.weld, acc = new Float32Array(count * 3), idx = g.index ? g.index.array : null, tc = idx ? idx.length : n;
  for (let t = 0; t < tc; t += 3) {
    const a = idx ? idx[t] : t, b = idx ? idx[t + 1] : t + 1, c = idx ? idx[t + 2] : t + 2;
    if (!moved[a] && !moved[b] && !moved[c]) continue;
    const ax = P[b * 3] - P[a * 3], ay = P[b * 3 + 1] - P[a * 3 + 1], az = P[b * 3 + 2] - P[a * 3 + 2], bx = P[c * 3] - P[a * 3], by = P[c * 3 + 1] - P[a * 3 + 1], bz = P[c * 3 + 2] - P[a * 3 + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    for (const v of [a, b, c]) { const w = id[v] * 3; acc[w] += nx; acc[w + 1] += ny; acc[w + 2] += nz; }
  }
  const out = nA.array;
  for (let i = 0; i < n; i++) {
    if (!moved[i]) { if (N0) { out[i * 3] = N0[i * 3]; out[i * 3 + 1] = N0[i * 3 + 1]; out[i * 3 + 2] = N0[i * 3 + 2]; } continue; }
    const w = id[i] * 3, L = Math.hypot(acc[w], acc[w + 1], acc[w + 2]); if (L < 1e-12) continue;
    let x = acc[w] / L, y = acc[w + 1] / L, z = acc[w + 2] / L;
    // the face winding may be either way round: keep the original normal's side
    if (N0 && x * N0[i * 3] + y * N0[i * 3 + 1] + z * N0[i * 3 + 2] < 0) { x = -x; y = -y; z = -z; }
    out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z;
  }
  nA.needsUpdate = true;
}
// each model's own eye and opacity (set from the animation timeline's 3D rows). A see-through
// model is drawn as a single ghost, the same strength all over: each mesh has a twin that draws
// no colour but its depth, all of them before the first colour, so only the surface nearest to
// the camera is painted and no limb, joint or back side shows through. What is behind the model
// still does: see-through models are drawn one after the other, the farthest first
function applyObjLook(rt) {
  for (const e of rt.objs.values()) {
    if (e.fig && e.fig.jointOfBone) { try { shapeModel(e); } catch (err) { console.warn('shape', err); } }
    // Head size (Shape tab of a rigged / auto-rigged model): the head bone scaled from the neck
    if (e.fig && e.fig.headBone && e.fig.headScale0) {
      const k = Math.max(0.5, Math.min(2, e.data.headSize ?? 1)), hb = e.fig.headBone;
      if (hb.userData._hs !== k) { hb.userData._hs = k; hb.scale.copy(e.fig.headScale0).multiplyScalar(k); e.node.updateMatrixWorld(true); }
    }
    const d = e.data, op = Math.max(0, Math.min(1, d.opacity ?? 1));
    e.node.visible = !d.hidden && op > 0;
    if (e._ghosts) for (const [m, g] of e._ghosts) { if (g.geometry !== m.geometry) g.geometry = m.geometry; if (m.morphTargetInfluences) g.morphTargetInfluences = m.morphTargetInfluences; }
    if (e.node.userData._op === op) continue;
    e.node.userData._op = op;
    if (e._ghosts) { for (const [, g] of e._ghosts) { g.removeFromParent(); [].concat(g.material).forEach((x) => x.dispose()); } e._ghosts = null; }
    const twins = [];
    e.node.traverse((m) => {
      if (!m.isMesh || m.userData.overlay || m.userData.handle) return;
      const own = (mat) => {
        if (mat.userData._own) return mat;
        const c = m.userData.outline ? mat : mat.clone(); // the ink shell's material is this model's own already
        if (c !== mat) { c.onBeforeCompile = mat.onBeforeCompile; c.customProgramCacheKey = mat.customProgramCacheKey; }
        c.userData._own = true; c.userData._baseOp = mat.opacity; c.userData._baseTr = mat.transparent; c.userData._baseDW = mat.depthWrite;
        return c;
      };
      const mats = [].concat(m.material).filter(Boolean).map(own);
      for (const mat of mats) {
        mat.opacity = mat.userData._baseOp * op; mat.transparent = mat.userData._baseTr || op < 1;
        mat.depthWrite = mat.userData._baseDW; mat.needsUpdate = true;
      }
      m.material = Array.isArray(m.material) ? mats : mats[0];
      m.renderOrder = 0; if (op < 1 && !mats.every((x) => x.userData._baseTr)) twins.push(m);
    });
    if (twins.length) e._ghosts = twins.map((m) => [m, depthTwin(m)]);
  }
}
function depthTwin(m) {
  const only = (mat) => { const c = mat.clone(); c.onBeforeCompile = mat.onBeforeCompile; c.customProgramCacheKey = mat.customProgramCacheKey; c.colorWrite = false; c.depthWrite = !mat.userData._baseTr; c.transparent = true; c.opacity = 1; return c; };
  const mat = Array.isArray(m.material) ? m.material.map(only) : only(m.material);
  const g = m.isSkinnedMesh ? new T.SkinnedMesh(m.geometry, mat) : new T.Mesh(m.geometry, mat);
  if (m.isSkinnedMesh) { g.bindMode = m.bindMode; g.bind(m.skeleton, m.bindMatrix); }
  if (m.morphTargetInfluences) { g.morphTargetInfluences = m.morphTargetInfluences; g.morphTargetDictionary = m.morphTargetDictionary; }
  g.userData.overlay = g.userData.depthTwin = true; g.raycast = () => {}; g.frustumCulled = m.frustumCulled; g.castShadow = g.receiveShadow = false;
  m.add(g); return g;
}
function orderGhosts(rt) {
  if (rt.markMeshes) for (const m of rt.markMeshes.values()) m.renderOrder = 2;
  const at = new T.Vector3(), list = [...rt.objs.values()].filter((e) => e._ghosts && e.node.visible).map((e) => { const sk = e._ghosts.find(([m]) => m.isSkinnedMesh); return [e, (sk ? sk[0].skeleton.bones[0] : e.node).getWorldPosition(at).distanceTo(rt.camera.position)]; }).sort((a, b) => b[1] - a[1]);
  list.forEach(([e], i) => { const k = 10 + i * 4; for (const [m, g] of e._ghosts) { g.renderOrder = k; m.renderOrder = k + 1; } e.node.traverse((m) => { if (m.isMesh && m.userData.overlay && !m.userData.depthTwin) m.renderOrder = k + 2; }); const mk = rt.markMeshes && rt.markMeshes.get(e.data.id); if (mk) mk.renderOrder = k + 2; });
}
function applyMarkLook(rt) {
  if (!rt.markMeshes) return;
  for (const [id, m] of rt.markMeshes) {
    const e = rt.objs.get(id); if (!e) continue;
    const op = Math.max(0, Math.min(1, e.data.opacity ?? 1));
    m.visible = !e.data.hidden; m.material.opacity = op; m.material.transparent = op < 1;
  }
}
// ───────── motions on the animation timeline ─────────
// A figure with a motion takes the pose of the frame being drawn. The recording is fitted to the
// figure once (and again when its body changes), then playing it is only a lookup per frame.
const PAIR_FIGURES = [['Jointed mannequin, female', 'Jointed-Mannequin-Female.glb'], ['Jointed mannequin, male', 'Jointed-Mannequin-Male.glb'], ['Toon, female', 'Toon-Female-Base-Mesh.glb'], ['Toon, male', 'Male-Base-Mesh.glb']];
// who plays opposite whom, when nothing else was chosen (by the start of the first one's name)
const COUNTERPART = { 'Jointed mannequin (male': 'Jointed-Mannequin-Female.glb', 'Jointed mannequin (female': 'Jointed-Mannequin-Male.glb', 'Toon Female': 'Male-Base-Mesh.glb', 'Male Base Mesh': 'Toon-Female-Base-Mesh.glb' };
const bvhCache = new Map(), motionTracks = new Map();
async function mocapBVH(file) {
  if (!bvhCache.has(file)) {
    const r = await fetch('vendor/mocap/' + file); if (!r.ok) throw new Error('motion not found');
    bvhCache.set(file, M.parseBVH(await r.text())); if (bvhCache.size > 12) bvhCache.delete(bvhCache.keys().next().value);
  }
  return bvhCache.get(file);
}
const NOT_BODY = new Set(['pos', 'quat', 'scale', 'pose', 'name', 'hidden', 'opacity', 'outlineK', 'motion', 'color', 'hand']);
const motionKey = (e, m = e.data.motion) => m.file + '|' + (m.duo ? m.duo.yaw.toFixed(4) + ',' + m.duo.s.toFixed(5) + '|' : '') + store.prefs.get('armsOut', true) + '|' + JSON.stringify(Object.entries(e.data).filter(([k]) => !NOT_BODY.has(k)));
let trackNo = 0;
function keepTrack(key, t) { t.id = ++trackNo; motionTracks.delete(key); motionTracks.set(key, t); while (motionTracks.size > 12) motionTracks.delete(motionTracks.keys().next().value); return t; }
function motionRefresh() {
  const app = APP, d = app && app.doc; if (!d) return;
  for (const L of motionLayers(d)) L._mf = null;
  app.requestRender();
}
// ── two people: hands (and kicks) land where they landed in the recording ──
// a weapon in a figure's hand, however its hands were modelled (a sword leans towards the fingers)
function gripIn(fig, side, kind) {
  const g = WD.gripTransform(side, kind, fig.H * 0.105), q = M.handTurn(fig, side), own = new T.Quaternion(...g.quat);
  if (g.lean) own.premultiply(new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 0, 1), M.bladeAxis(fig, side).applyQuaternion(q.clone().invert())));
  return { pos: new T.Vector3(...g.pos).applyQuaternion(q).toArray(), quat: q.multiply(own).toArray() };
}
const realSize = (e) => (e.data.scale || 1) * ((e.fig && e.fig.hk) || 1);
const touchCache = new Map();
async function touchesOf(fa, fb, a, b, fig, yaw, stopped) {
  const key = fa + '|' + fb + '|' + yaw.toFixed(4); if (touchCache.has(key)) return touchCache.get(key);
  const C = await M.inSlices(M.duoContacts(a, b, fig, yaw), stopped); if (!C) return null;
  touchCache.set(key, C); if (touchCache.size > 6) touchCache.delete(touchCache.keys().next().value); return C;
}
const asPair = (e, track, place) => ({ fig: e.fig, track, place, z: realSize(e), shape: measured(e) });
// a figure on its own with a two-handed weapon: both hands on the one handle
async function gripBoth(e, t, ft, stopped) {
  const f = asPair(e, t.map((p) => ({ ...p })), [0, 0]); if (!(await M.inSlices(TC.hilt(f, M.jointsOf, M.bladeAxis, M.limitWrist, ft), stopped)) || !(await M.inSlices(TC.calm(f, t, M.jointsOf), stopped))) return null;
  return f.track;
}
const TWO_HANDS = /^(katana|axe|hammer)$/;
// both tracks fitted to each other: new tracks [a, b] (null when stopped)
async function fitPair(C, ea, ta, pa, eb, tb, pb, ft, heads, stopped, grip) {
  const figs = [asPair(ea, ta.map((p) => ({ ...p })), pa), asPair(eb, tb.map((p) => ({ ...p })), pb)];
  if (heads && !(await M.inSlices(TC.fitHeads(C, figs, M.jointsOf, M.limitWrist, ft), stopped))) return null;
  if (!(await M.inSlices(TC.fit(C, figs, M.jointsOf, M.limitWrist, ft), stopped))) return null;
  if (grip) for (const f of figs) if (!(await M.inSlices(TC.hilt(f, M.jointsOf, M.bladeAxis, M.limitWrist, ft), stopped))) return null;
  for (const [i, f] of figs.entries()) if (!(await M.inSlices(TC.calm(f, i ? tb : ta, M.jointsOf), stopped))) return null;
  return figs.map((f) => f.track);
}
const partnerOf = (e) => { const d = e.data.motion && e.data.motion.duo, x = d && d.mate && e._rt && e._rt.objs.get(d.mate); return x && x.fig && x.rig === 'human' && !x._preview && x.data.motion && x.data.motion.duo && x.data.motion.duo.mate === e.data.id ? x : null; };
// where the partner stands now, in the first one's frame (metres), or null when the two were taken apart
function apart(e, x) {
  const a = e.data, b = x.data, d = a.pos.map((v, i) => b.pos[i] - v); if (Math.abs(a.quat.reduce((s, v, i) => s + v * b.quat[i], 0)) < 0.9995 || Math.abs(d[1]) > 0.02 || Math.hypot(d[0], d[2]) > 0.2 * e.fig.H * realSize(e)) return null;
  return new T.Vector3(...d).applyQuaternion(new T.Quaternion(...a.quat).invert());
}
const pairSig = (e, x) => { const d = apart(e, x), z = realSize(e) / realSize(x); return !d ? 'apart' : [z.toFixed(4), d.x.toFixed(3), d.z.toFixed(3), ...e.data.motion.duo.place, ...x.data.motion.duo.place, x._mt ? x._mt.id : 0].join(); };
// (again) after one of the two changed: from the unfitted tracks, for both at once
async function joinPair(e, x, stopped) {
  const a = e._mt, b = x._mt, sig = pairSig(e, x); a.pair = sig; b.pair = pairSig(x, e); const off = () => stopped() || e._mt !== a || x._mt !== b || a.pair !== sig;
  let ta = a.raw, tb = b.raw; const d = apart(e, x);
  if (d) {
    const [va, vb] = [await mocapBVH(a.file), await mocapBVH(b.file)], C = await touchesOf(a.file, b.file, va, vb, e.fig, e.data.motion.duo.yaw, off); if (!C || off()) return;
    const pa = e.data.motion.duo.place, pb = x.data.motion.duo.place, k = x.fig.H * realSize(x), r = await fitPair(C, e, ta, pa, x, tb, [pb[0] - d.x / k, pb[1] - d.z / k], a.ft, e.data.motion.duo.heads, off, e.data.motion.hand === 'Grip'); if (!r || off()) return; [ta, tb] = r; a.poses = ta; b.poses = tb; motionRefresh();
  }
  for (const [y, t, tr] of [[e, a, ta], [x, b, tb]]) { const r = await settleTrack(y, tr, off); if (off()) return; t.poses = r || tr; }
  motionRefresh();
}
// the clip fitted to this figure; `wait` false: what is there now (it is made ready meanwhile)
function motionTrack(e) {
  const m = e.data.motion, key = motionKey(e), t = motionTracks.get(key);
  if (t) {
    e._mt = t; const x = t.raw && partnerOf(e);
    if (x && x._mt && x._mt.raw && motionTracks.get(motionKey(x)) === x._mt) {
      const sig = pairSig(e, x);
      if (t.fitted) { t.fitted = false; t.pair = sig; } // (fitted while it was chosen)
      else if (t.pair !== sig && x._mt.pair !== pairSig(x, e)) { t.pair = sig; x._mt.pair = pairSig(x, e); clearTimeout(e._ptimer); e._mready = x._mready = new Promise((done) => { e._ptimer = setTimeout(() => joinPair(e, x, () => !e.data.motion || !x.data.motion).catch((err) => console.warn('pair', err)).finally(done), t.poses === t.raw ? 0 : 350); }); }
    }
    return t;
  }
  if (e._mkey !== key) {
    e._mkey = key; clearTimeout(e._mtimer);
    const old = e._mt && e._mt.file === m.file ? e._mt : null; e._mt = old;
    // while a body slider moves the earlier fit is used; the new one follows when it rests
    e._mready = new Promise((done) => { e._mtimer = setTimeout(async () => {
      try {
        const bvh = await mocapBVH(m.file); if (e._mkey !== key || !e.data.motion) return;
        let poses = await M.bvhTrackAsync(bvh, e.fig, { hand: m.hand, noFeet: !!m.noFeet, duo: m.duo }, () => e._mkey !== key || !e.data.motion); if (!poses) return;
        if (m.hilt) { poses = await gripBoth(e, poses, bvh.frameTime, () => e._mkey !== key || !e.data.motion); if (!poses) return; }
        const n = keepTrack(key, { file: m.file, poses, ft: bvh.frameTime, ...(m.duo ? { raw: poses } : {}) }); e._mt = n; motionRefresh();
        if (partnerOf(e)) return; // (the arms are sorted out together with the other figure's)
        const r = await settleTrack(e, n.poses, () => e._mkey !== key || !e.data.motion); if (r) { n.poses = r; motionRefresh(); }
      } catch (err) { console.warn('motion', err); toast('This motion could not be loaded: ' + err.message, 4000); }
      finally { done(); }
    }, old ? 400 : 0); });
  }
  return e._mt || null;
}
// between two poses (neighbouring frames, or the end of a clip and its start again)
function mixPose(a, b, w) {
  if (!w || !b) return { ...a }; const out = {};
  for (const j in a) {
    const p = a[j], q = b[j]; if (!Array.isArray(p) || !Array.isArray(q) || p.length !== q.length) { out[j] = p; continue; }
    let sg = 1; if (p.length === 4 && p[0] * q[0] + p[1] * q[1] + p[2] * q[2] + p[3] * q[3] < 0) sg = -1;
    const r = p.map((v, i) => v + (sg * q[i] - v) * w);
    if (p.length === 4) { const l = Math.hypot(...r) || 1; for (let i = 0; i < 4; i++) r[i] /= l; }
    out[j] = r;
  }
  return out;
}
// The pose between two recorded frames, on a curve through the frames around it (not a straight
// line from one to the next, which would change speed at every recorded frame).
function poseAt(poses, k) {
  const n = poses.length, i = Math.max(0, Math.min(n - 1, Math.floor(k))), f = Math.min(1, k - i), P1 = poses[i], P2 = poses[i + 1]; if (!P2 || f < 0.001) return { ...P1 };
  const P0 = poses[i - 1] || P1, P3 = poses[i + 2] || P2, f2 = f * f, f3 = f2 * f, w0 = (-f3 + 2 * f2 - f) / 2, w1 = (3 * f3 - 5 * f2 + 2) / 2, w2 = (-3 * f3 + 4 * f2 + f) / 2, w3 = (f3 - f2) / 2, out = {};
  for (const j in P1) {
    const a = P1[j], b = P2[j]; if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) { out[j] = a; continue; }
    const z = P0[j] || a, c = P3[j] || b; let sz = 1, sb = 1, sc = 1; const L = a.length;
    if (L === 4) {
      if (a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3]) { out[j] = a; continue; } // fingers mostly rest
      sb = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0 ? -1 : 1; sz = a[0] * z[0] + a[1] * z[1] + a[2] * z[2] + a[3] * z[3] < 0 ? -1 : 1; sc = b[0] * c[0] + b[1] * c[1] + b[2] * c[2] + b[3] * c[3] < 0 ? -sb : sb;
    }
    const r = new Array(L); let l = 0; for (let q = 0; q < L; q++) { r[q] = sz * z[q] * w0 + a[q] * w1 + sb * b[q] * w2 + sc * c[q] * w3; l += r[q] * r[q]; }
    if (L === 4) { l = Math.sqrt(l) || 1; for (let q = 0; q < 4; q++) r[q] /= l; }
    out[j] = r;
  }
  return out;
}
// The way over the floor of a clip that travels: the recorded path from its first frame, turned
// like the figure, each repeat going on from where the last one got to; centred on the figure's place.
function pathOf(t, m) {
  if (m.duo) return { size: 0, at: (i, u) => { const k = recorded(m, u), f = Math.floor(k), a = t.poses[f].$path, b = (t.poses[f + 1] || t.poses[f]).$path, w = m.duo.place; return [a[0] + (b[0] - a[0]) * (k - f) - w[0], a[1] + (b[1] - a[1]) * (k - f) - w[1]]; } };
  const s = motionSpan(m), d = seamTurn(t, m), key = [m.from, m.to, s.r, !!m.tm].join('|'); if (t.path && t.path.key === key && t.path.poses === t.poses) return t.path;
  const drift = Math.abs(d) < 0.8, at = (k) => (t.poses[Math.min(m.to, k)] || {}).$path || [0, 0], rot = (x, z, a) => [Math.cos(a) * x + Math.sin(a) * z, Math.cos(a) * z - Math.sin(a) * x];
  const loc = [[0, 0]]; const N = m.to - m.from + 1, when = (u) => (m.tm ? m.tm[m.from + u] - m.tm[m.from] : u); for (let u = 1; u < N; u++) { const a = at(m.from + u), b = at(m.from + u - 1), v = rot(a[0] - b[0], a[1] - b[1], drift ? -d * (when(u) / s.period) : 0), l = loc[u - 1]; loc.push([l[0] + v[0], l[1] + v[1]]); }
  const h = Math.floor(s.blend / 2), off = [[0, 0]], turn = (i) => (drift ? 0 : i * d), put = (i, x) => { const u = recorded(m, x) - m.from, f = Math.floor(u), g = u - f, a = loc[Math.min(N - 1, f)], b = loc[Math.min(N - 1, f + 1)], v = rot(a[0] + (b[0] - a[0]) * g, a[1] + (b[1] - a[1]) * g, turn(i)); return [off[i][0] + v[0], off[i][1] + v[1]]; };
  for (let i = 1; i < s.r; i++) { const a = put(i - 1, Math.min(s.n - 1, h + s.period)); off.push([0, 0]); const b = put(i, h); off[i] = [a[0] - b[0], a[1] - b[1]]; }
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9; for (let i = 0; i < s.r; i++) for (let u = 0; u < s.n; u += 2) { const p = put(i, u); x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); }
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  return (t.path = { key, poses: t.poses, size: Math.max(x1 - x0, z1 - z0), at: (i, u) => { const p = put(i, u); return [p[0] - cx, p[1] - cz]; } });
}
// what is worth playing of a fitted recording, and its punchier timing
function beatsOf(e, t) {
  if (t.beats) return t.beats; const H = e.fig.H, J = ['pelvis', 'handL', 'handR', 'footL', 'footR', 'shoulderL', 'shoulderR'];
  return (t.beats = beats(t.poses.map((p) => { const g = {}; M.lowest(e.fig, p, g); const o = {}, w = p.$path || [0, 0]; for (const j of J) o[j] = { x: g.at[j].x / H + w[0], y: g.at[j].y / H, z: g.at[j].z / H + w[1] }; return o; }), t.ft || 1 / 30));
}
// the finished pose at a place in the clip (from motionAt)
function clipPose(t, m, at) {
  const d = seamTurn(t, m), per = motionSpan(m).period, drift = Math.abs(d) < 0.8, go = m.travel || m.duo ? pathOf(t, m) : null;
  const one = (k, i, u) => { const p = turnPose(poseAt(t.poses, k), drift ? -d * (u / per) : i * d); if (go) { const w = go.at(i, u), r = p.$root || [0, 0, 0]; p.$root = [r[0] + w[0], r[1], r[2] + w[1]]; } delete p.$path; return p; };
  const p = one(at.k, at.i, at.u); return at.prev != null ? mixPose(one(at.prev, at.i - 1, at.u + per), p, at.w) : p;
}
// Repeats go on the way the performer ended up facing: after a turn the next round starts from
// there; a small drift is taken back evenly over the clip, so a walk keeps its direction.
const yawOf = (p) => { const q = p && p.pelvis; return q && 1 - 2 * (q[0] * q[0] + q[2] * q[2]) > 0.5 ? 2 * Math.atan2(q[1], q[3]) : null; };
function seamTurn(t, m) {
  const s = motionSpan(m); if (s.r < 2 || m.duo) return 0;
  const key = m.from + '|' + m.to + '|' + !!m.tm; if (t.seam && t.seam.key === key && t.seam.poses === t.poses) return t.seam.d;
  const h = Math.floor(s.blend / 2), at = (u) => t.poses[Math.min(m.to, Math.round(recorded(m, u)))], a = yawOf(at(h)), b = yawOf(at(s.period + h));
  let d = a == null || b == null ? 0 : b - a; d = Math.atan2(Math.sin(d), Math.cos(d));
  t.seam = { key, poses: t.poses, d }; return d;
}
function turnPose(p, a) {
  if (!a || !p.pelvis) return p; const s = Math.sin(a / 2), c = Math.cos(a / 2), [x, y, z, w] = p.pelvis;
  const out = { ...p, pelvis: [c * x + s * z, c * y + s * w, c * z - s * x, c * w - s * y] };
  if (p.$root) { const [rx, ry, rz] = p.$root, C = Math.cos(a), S = Math.sin(a); out.$root = [C * rx + S * rz, ry, C * rz - S * rx]; }
  return out;
}
function applyMotions(layer, doc, rt, frame) {
  if (doc.mode !== 'animate') return;
  for (const e of rt.objs.values()) {
    const m = e.data.motion; if (!m || !e.fig || e.rig !== 'human' || e._preview) continue; e._rt = rt;
    const t = motionTrack(e); if (!t) continue;
    e.data.pose = clipPose(t, m, motionAt(m, frame, doc.anim.fps)); syncObject(e);
  }
}
// ── camera shots (shots.js) ──
// the space some figures take up, frame by frame: parts = [{ e, pose(f), hits }]
function subjectFrom(parts, fps, n, most = 300) {
  const step = Math.max(1, Math.ceil(n / most)), boxes = [], v = new T.Vector3(), got = {}; let H = 0, floor = Infinity;
  for (const p of parts) { p.e.node.updateMatrixWorld(true); H = Math.max(H, p.e.fig.H * (p.e.data.scale || 1)); floor = Math.min(floor, p.e.data.pos[1]); }
  for (let f = 0; f < n + step; f += step) {
    const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9], mids = []; let yaw = null;
    for (const p of parts) {
      const pose = p.pose(Math.min(n - 1, f)), r = pose.$root || [0, 0, 0], h = p.e.fig.H, w = {}; M.lowest(p.e.fig, pose, got);
      for (const j in got.at) {
        if (/^(thumb|index|middle|ring|pinky)/.test(j)) continue; v.copy(got.at[j]); v.x += r[0] * h; v.z += r[2] * h; v.applyMatrix4(p.e.node.matrixWorld); w[j] = v.toArray();
        const pad = (j === 'head' ? 0.1 : 0.05) * H; for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], w[j][i] - pad); hi[i] = Math.max(hi[i], w[j][i] + pad); }
      }
      mids.push(w.pelvis); if (w.hipL && w.head[1] - w.pelvis[1] > 0.12 * H && yaw == null) yaw = Math.atan2(w.hipR[2] - w.hipL[2], w.hipL[0] - w.hipR[0]);
    }
    if (mids.length === 2) yaw = Math.atan2(-(mids[1][2] - mids[0][2]), mids[1][0] - mids[0][0]); // two people: from the side of the line between them
    boxes.push({ lo, hi, yaw });
  }
  return SH.subject(boxes, { fps, step, floor, H, n, hits: [...new Set(parts.flatMap((p) => p.hits || []))].sort((a, b) => a - b) });
}
// the timeline frames a clip hits on
function hitFrames(e, t, m, fps) {
  const s = motionSpan(m), out = [], from = m.tm ? m.tm[m.from] : m.from; if (m.duo) return out;
  for (const k of beatsOf(e, t).hits) if (k > m.from && k < m.to) for (let i = 0; i < s.r; i++) out.push(m.start + ((i * s.period + (m.tm ? m.tm[k] : k) - from) * m.ft * fps) / (m.speed || 1));
  return out;
}
function subjectOf(layer, doc, rt) {
  const fps = doc.anim.fps, all = [...rt.objs.values()].filter((e) => !e.data.hidden), es = all.filter((e) => e.fig && e.rig === 'human' && e.data.motion), n = Math.max(doc.anim.length, motionEnd(doc));
  const tr = es.map((e) => motionTrack(e)); if (tr.some((t) => !t)) return layer._subj ? layer._subj.S : null;
  const key = JSON.stringify([fps, n, (es.length ? es : all).map((e) => [e.data.id, e.data.motion || e.data.pose, e.data.pos, e.data.quat, e.data.scale])]), c = layer._subj;
  if (c && c.key === key && c.tr.every((t, i) => t === tr[i].poses)) return c.S;
  let S = null;
  if (es.length) S = subjectFrom(es.map((e, i) => ({ e, pose: (f) => clipPose(tr[i], e.data.motion, motionAt(e.data.motion, f, fps)), hits: hitFrames(e, tr[i], e.data.motion, fps) })), fps, n);
  else {
    const bx = new T.Box3(), one = new T.Box3(); for (const e of all) { e.node.updateMatrixWorld(true); one.setFromObject(e.node); if (!one.isEmpty()) bx.union(one); } if (bx.isEmpty()) return null;
    const f = all[0], fw = new T.Vector3(0, 0, 1).applyQuaternion(f.node.quaternion), b = { lo: bx.min.toArray(), hi: bx.max.toArray(), yaw: Math.atan2(fw.x, fw.z) };
    S = SH.subject([b, b], { fps, step: n, floor: bx.min.y, H: Math.max(0.2, bx.max.y - bx.min.y), n });
  }
  layer._subj = { key, tr: tr.map((t) => t.poses), S }; return S;
}
const shotsOn = (L, d) => !!(d && d.mode === 'animate' && L.scene3d && L.scene3d.shots && L.scene3d.shots.length);
function applyShots(layer, doc, rt, frame) {
  if (layer._shotPrev) return; layer._shot = null; if (!shotsOn(layer, doc)) return;
  if (!SH.moves.size) { if (!layer._shWait) { layer._shWait = true; SH.loadMoves().then(motionRefresh).catch((e) => console.warn('shots', e)).finally(() => { layer._shWait = false; }); } return; }
  const s = layer.scene3d, S = subjectOf(layer, doc, rt); if (!S) return;
  const app = APP, tl = app && app.timeline, rest = app && doc === app.doc && frame === doc.playhead && !(tl.playing || tl.scrubbing), sc = layer._sc;
  // stopped on a frame, the shot's camera is the layer's camera: turning it by hand changes the shot
  if (rest && sc && sc.f === frame && sc.shots === s.shots && sc.cam !== JSON.stringify(s.camera)) return;
  layer._shot = SH.shotCamera(S, s.shots, frame, doc.width / doc.height);
  if (rest) { s.camera = { ...layer._shot }; layer._sc = { f: frame, shots: s.shots, cam: JSON.stringify(s.camera) }; }
}
// called by the compositor before a 3D layer is drawn for `frame`
motionHooks.frame3d = (L, doc, frame, o) => {
  const app = APP; if (!app || doc !== app.doc) return; // (another canvas's thumbnail: its saved picture)
  const rt = runtimes.get(L);
  if (!rt) {
    if (!L._mload) { L._mload = true; render3D(L, doc, 1).then(() => { L._mf = null; app.requestRender(); }).catch((err) => console.warn('motion', err)).finally(() => { L._mload = false; }); }
    return;
  }
  const tl = app.timeline, quick = !o.export && !!(tl.playing || tl.scrubbing);
  // while it plays, the figure also moves between the frames (12 drawings a second would make a
  // recording stutter); stopped, scrubbed and exported it is exactly on the frame
  if (quick && tl.playing && frame === doc.playhead) frame += tl.phase || 0;
  if (L._mf === frame && (quick || !L._mlow)) return;
  const g = rt.gizmoTarget; if (quick || o.export) rt.gizmoTarget = null; // no handles while it plays
  try { renderNow(L, doc, rt, quick ? clamp(app.view.zoom * app.dpr * 0.8, 0.2, 0.65) : 1, quick && motionLayers(doc).length === 1, frame); } finally { rt.gizmoTarget = g; }
  L._mlow = quick;
};
// everything ready to be drawn frame by frame (before an export)
motionHooks.prepare3d = async (doc) => {
  if (motionLayers(doc).some((L) => shotsOn(L, doc))) await SH.loadMoves().catch(() => {});
  for (const L of motionLayers(doc)) {
    if (!L.visible) continue;
    const rt = (await render3D(L, doc, 1));
    for (const e of rt.objs.values()) if (e.data.motion && e.fig) { e._rt = rt; motionTrack(e); if (e._mready) await e._mready; }
    L._mf = null;
  }
};

function renderNow(layer, doc, rt, scale = 1, live = false, frame = doc.playhead) {
  applyMotions(layer, doc, rt, frame); applyShots(layer, doc, rt, frame); layer._mf = frame; layer._mlow = false;
  applySceneSettings(layer, rt, doc);
  applyObjLook(rt);
  updateMarks(rt);
  applyMarkLook(rt); orderGhosts(rt);
  placeGizmo(rt);
  getRenderer();
  const max = renderer.capabilities.maxRenderbufferSize || 8192;
  let w = Math.max(1, Math.round(doc.width * scale)), hh = Math.max(1, Math.round(doc.height * scale));
  const k = Math.min(1, max / Math.max(w, hh));
  w = Math.round(w * k); hh = Math.round(hh * k);
  const el = renderer.domElement;
  if (el.width !== w || el.height !== hh) renderer.setSize(w, hh, false); // resize only when the size really changes
  if (rt.lens) lensRender(rt, w, hh, max); else renderer.render(rt.scene, rt.camera);
  // while dragging, the compositor draws the WebGL canvas directly (no full-size copy)
  layer._rv = (layer._rv || 0) + 1; // an animation's cached frame below the tracks rebuilds on this
  if (live) { layer._live = el; return; }
  layer._live = null;
  const x = layer.canvas.getContext('2d');
  x.clearRect(0, 0, doc.width, doc.height);
  x.imageSmoothingQuality = scale < 1 ? 'low' : 'high';
  x.drawImage(el, 0, 0, doc.width, doc.height);
  touch(layer.canvas);
}

// ── fish-eye ──
// The image is bent so the view angle grows evenly from the middle (an equidistant fish-eye),
// blended with the normal lens by the strength k. Works in "diagonal" units: 1 = a corner.
// tanO: the normal lens's corner, phiK: the fish-eye's corner angle, tanR: the wider render's corner.
function lensFor(fov, A, k) {
  const d = Math.sqrt(A * A + 1), tanO = Math.tan((fov * Math.PI / 180) / 2) * d, phiO = Math.atan(tanO);
  const phiK = phiO + k * Math.max(0, 1.36 - phiO), phiR = (1 - k) * phiO + k * phiK;
  return { k, A, tanO, phiK, tanR: Math.tan(phiR) };
}
const lensTheta = (L, r) => (1 - L.k) * Math.atan(r * L.tanO) + L.k * r * L.phiK;
// a point of the finished (bent) image → the same point in the wider render, both in -1…1
function lensInv(L, x, y) {
  const d = Math.sqrt(L.A * L.A + 1), r = Math.hypot(x * L.A / d, y / d); if (r < 1e-9) return [x, y];
  const f = Math.tan(Math.min(1.55, lensTheta(L, r))) / L.tanR / r; return [x * f, y * f];
}
// and back: where a point of the render lands in the finished image
function lensFwd(L, x, y) {
  const d = Math.sqrt(L.A * L.A + 1), rs = Math.hypot(x * L.A / d, y / d); if (rs < 1e-9) return [x, y];
  const th = Math.atan(rs * L.tanR); let lo = 0, hi = 4;
  for (let i = 0; i < 32; i++) { const m = (lo + hi) / 2; if (lensTheta(L, m) < th) lo = m; else hi = m; }
  const f = (lo + hi) / 2 / rs; return [x * f, y * f];
}
// a world point → -1…1 on the finished image (with the lens bend)
function projOut(rt, v) { const q = v.clone().project(rt.camera); if (rt.lens) { const [x, y] = lensFwd(rt.lens, q.x, q.y); q.x = x; q.y = y; } return q; }
let lensRT = null, lensQuad = null;
function lensRender(rt, w, hh, max) {
  const L = rt.lens, ss = Math.min(max / Math.max(w, hh), 1 + 0.8 * L.k), rw = Math.round(w * ss), rh = Math.round(hh * ss);
  if (!lensRT) lensRT = new T.WebGLRenderTarget(rw, rh, { type: T.HalfFloatType, samples: 4 });
  if (lensRT.width !== rw || lensRT.height !== rh) lensRT.setSize(rw, rh);
  if (!lensQuad) {
    const mat = new T.ShaderMaterial({
      uniforms: { tex: { value: null }, k: { value: 0 }, A: { value: 1 }, tanO: { value: 1 }, phiK: { value: 1 }, tanR: { value: 1 } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D tex; uniform float k, A, tanO, phiK, tanR; varying vec2 vUv;
        void main() {
          vec2 n = vUv * 2.0 - 1.0; float d = sqrt(A * A + 1.0); float r = length(vec2(n.x * A, n.y) / d); float f = 1.0;
          if (r > 1e-6) { float th = min(1.55, (1.0 - k) * atan(r * tanO) + k * r * phiK); f = tan(th) / tanR / r; }
          vec2 s = n * f * 0.5 + 0.5;
          gl_FragColor = (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0) ? vec4(0.0) : texture2D(tex, s);
          #include <colorspace_fragment>
        }`,
      depthTest: false, depthWrite: false, blending: T.NoBlending });
    lensQuad = { scene: new T.Scene(), cam: new T.OrthographicCamera(-1, 1, 1, -1, 0, 1), mat };
    lensQuad.scene.add(new T.Mesh(new T.PlaneGeometry(2, 2), mat));
  }
  renderer.setRenderTarget(lensRT); renderer.clear(); renderer.render(rt.scene, rt.camera); renderer.setRenderTarget(null);
  const u = lensQuad.mat.uniforms; u.tex.value = lensRT.texture; for (const key of ['k', 'A', 'tanO', 'phiK', 'tanR']) u[key].value = L[key];
  renderer.render(lensQuad.scene, lensQuad.cam);
}

// ───────── tool ─────────
// Clip Studio poses / body types kept in the asset store (raw Clip Studio data, so a pose is
// fitted to whichever figure it is put on)
export async function importCspFiles(files, progress) {
  const CF = await import('./clipfile.js');
  const items = await CF.readCspMaterials(files, progress);
  let poses = 0, bodies = 0;
  const have = new Set((await store.listAssets()).filter((a) => a.kind === 'csppose' || a.kind === 'cspbody').map((a) => a.sig));
  for (const it of items) {
    const sig = it.kind + ':' + JSON.stringify(it.data).length + ':' + it.name;
    if (have.has(sig)) continue;
    have.add(sig);
    await store.putAsset({ id: 'csp:' + uid(), kind: it.kind === 'pose' ? 'csppose' : 'cspbody', name: it.name, set: it.set, data: it.data, thumb: it.thumb ? await store.toBytes(it.thumb) : null, credit: it.credit || null, sig, added: Date.now() });
    if (it.kind === 'pose') poses++; else bodies++;
  }
  return { poses, bodies };
}
// a pose pack built into this copy of the app (vendor/csp-bundled.zip, only in personal builds)
// is imported once, the first time the library is opened
let bundledCsp = null;
function importBundledCsp() {
  return (bundledCsp ||= (async () => {
    if (store.prefs.get('cspBundledDone', false)) return;
    let blob = null;
    try { const r = await fetch(new URL('../vendor/csp-bundled.zip', import.meta.url)); if (r.ok) blob = await r.blob(); } catch { /* not in this build */ }
    if (!blob || blob.size < 100) return;
    toast('Adding your Clip Studio poses…', 20000);
    try { const r = await importCspFiles([new File([blob], 'csp-bundled.zip')]); store.prefs.set('cspBundledDone', true); toast(`Added ${r.poses} Clip Studio poses${r.bodies ? ` and ${r.bodies} body type${r.bodies === 1 ? '' : 's'}` : ''}`, 3500); }
    catch (e) { console.warn('bundled poses', e); }
  })());
}
// a model pack built into a personal copy of the app (vendor/models-bundled.zip: manifest.json +
// .glb files + thumbnails) goes into the downloaded-models library once
let bundledModels = null;
const BUNDLED_N = 36; // models in vendor/lookalikes/manifest.json (raise it when adding more)
function importBundledModels() {
  return (bundledModels ||= (async () => {
    // models shipped with the app (vendor/lookalikes: manifest + .glb + thumbnails), added once
    // (checked again when the app ships more of them: only the new ones are added)
    if (store.prefs.get('lookalikesN', store.prefs.get('lookalikesDone', false) ? 22 : 0) < BUNDLED_N) {
      try {
        const base = new URL('../vendor/lookalikes/', import.meta.url), r = await fetch(new URL('manifest.json', base));
        if (r.ok) {
          const man = await r.json(), have = new Set((await store.listAssets()).map((a) => a.id));
          let n = 0;
          for (const m of man) {
            if (have.has('sf:model:' + m.uid)) {
              // a shipped model that was improved since: its new file replaces the old one
              if (m.rev) {
                const a = await store.getAsset('sf:model:' + m.uid);
                if (a && (a.rev || 1) < m.rev) {
                  const g = await fetch(new URL(m.file, base)); if (!g.ok) continue;
                  a.bytes = await g.arrayBuffer(); a.size = a.bytes.byteLength; a.rev = m.rev; a.name = m.name;
                  try { const t = await fetch(new URL(m.thumb, base)); if (t.ok) a.thumb = await t.arrayBuffer(); } catch { /* keeps the old one */ }
                  await store.putAsset(a);
                }
              }
              // already there: newer settings (tapped arms) still reach it
              if (m.armHints || m.autorig || m.parts) {
                const a = await store.getAsset('sf:model:' + m.uid);
                // (a model you downloaded yourself that now ships posable: it becomes posable too)
                if (a && ((m.armHints && !a.armHints) || (m.autorig && !a.autorig) || (m.parts && !a.parts))) { if (m.armHints) a.armHints ||= m.armHints; if (m.autorig) a.autorig = true; if (m.parts) a.parts = m.parts; await store.putAsset(a); }
              }
              continue;
            }
            const g = await fetch(new URL(m.file, base)); if (!g.ok) continue;
            const bytes = await g.arrayBuffer();
            let thumb = null; try { const t = await fetch(new URL(m.thumb, base)); if (t.ok) thumb = await t.arrayBuffer(); } catch { /* none */ }
            await store.putAsset({ id: 'sf:model:' + m.uid, kind: 'model', src: 'Sketchfab', name: m.name, author: m.author, license: m.license, page: m.page,
              ext: 'glb', bytes, thumb, added: Date.now() + n, size: bytes.byteLength, like: m.like || null, builtin: true, rev: m.rev || undefined, autorig: m.autorig || undefined, parts: m.parts || undefined, faceTurn: m.faceTurn || undefined, fit: m.fit || undefined, armHints: m.armHints || undefined });
            n++;
          }
          store.prefs.set('lookalikesDone', true); store.prefs.set('lookalikesN', man.length);
          if (n) toast(`Added ${n} models to 3D Assets › Downloaded`, 3500);
        }
      } catch (e) { console.warn('built-in models', e); }
    }
    if (store.prefs.get('modelsBundledDone', false)) return;
    let blob = null;
    try { const r = await fetch(new URL('../vendor/models-bundled.zip', import.meta.url)); if (r.ok) blob = await r.blob(); } catch { /* not in this build */ }
    if (!blob || blob.size < 100) return;
    try {
      const CF = await import('./clipfile.js'), ents = await CF.zipEntries(new File([blob], 'models.zip')), by = new Map(ents.map((x) => [x.name, x]));
      const man = JSON.parse(new TextDecoder().decode(await by.get('manifest.json').read()));
      let n = 0;
      for (const m of man) {
        const f = by.get(m.file); if (!f) continue;
        const bytes = await f.read(), th = m.thumb && by.get(m.thumb);
        const thumb = th ? (await th.read()).slice().buffer : null;
        await store.putAsset({ id: 'sf:model:' + m.uid, kind: 'model', src: 'Sketchfab', name: m.name, author: m.author, license: m.license, page: m.page,
          ext: 'glb', bytes: bytes.slice().buffer, thumb, added: Date.now() + n, size: bytes.length, like: m.like || null });
        n++;
      }
      store.prefs.set('modelsBundledDone', true);
      if (n) toast(`Added ${n} models to 3D Assets › Downloaded`, 3500);
    } catch (e) { console.warn('bundled models', e); }
  })());
}
async function importedCsp(kind) {
  await importBundledCsp();
  return (await store.listAssets()).filter((a) => a.kind === kind).sort((a, b) => (a.set || '').localeCompare(b.set || '') || (a.added - b.added) || a.name.localeCompare(b.name));
}

// a short English gloss for Japanese Clip Studio pack names
const CSP_GLOSS = [['バトル', 'Battle'], ['キック', 'Kick'], ['パンチ', 'Punch'], ['回避', 'Dodge'], ['防御', 'Block'], ['構え', 'Stance'], ['能力', 'Ability'], ['ビースト', 'Beast'], ['美少女', 'Girl'], ['後ろ手', 'Hands behind'], ['振り返る', 'Looking back'], ['アクション', 'Action'], ['座り', 'Sitting'], ['立ち', 'Standing'], ['歩き', 'Walking'], ['走り', 'Running'], ['ジャンプ', 'Jump'], ['手', 'Hands'], ['剣', 'Sword'], ['武器', 'Weapon'], ['日常', 'Everyday'], ['かわいい', 'Cute'], ['格闘', 'Fighting'], ['アイドル', 'Idol'], ['ダンス', 'Dance'], ['寝', 'Lying'], ['男性', 'Male'], ['女性', 'Female']];
export const cspGloss = (t) => { if (!/[\u3040-\u30ff\u4e00-\u9fff]/.test(t)) return ''; const w = CSP_GLOSS.filter(([j]) => t.includes(j)).map(([, en]) => en); const n = t.match(/(\d+)\s*種/); return w.length ? w.join(' · ') + (n ? ` (${n[1]})` : '') : ''; };

// a pack's name in English: its official English title from Clip Studio Assets when known,
// else a short translation; the original name is shown under it
const hasCJK = (t) => /[\u3040-\u30ff\u3400-\u9fff]/.test(t || '');
export function cspSetTitle(set, recs = []) {
  const t = (recs.find((r) => r.credit && r.credit.title) || {}).credit?.title;
  if (t && !/^No data$/i.test(t) && !hasCJK(t)) return t;
  if (!hasCJK(set)) return set || 'Poses';
  const g = cspGloss(set); return g ? g.replace(/ · /g, ' ') + ' poses' : set;
}

// ───────── picker windows (poses, models) laid out like Clip Studio's Material panel ─────────
// folders on the left (grouped), search + thumbnail grid on the right. folders:
// [{ key, label, sub?, group, items: [{ key, label, thumb?: url | () => Promise<url> }] }]
function folderBrowser({ title, folders, onPick, onHold, extra = [], startKey, remember, hint, fav }) {
  // favourites (fav = the preference they are kept in): a star on every tile, and a folder of their own first
  const favs = new Set(fav ? store.prefs.get(fav, []) : []), fid = (it) => it.folder.key + '|' + it.label, FAV = { key: '★', label: 'Favourites', items: [] }; if (fav) folders = [FAV, ...folders];
  const all = folders.flatMap((f) => f.items.map((it) => ({ ...it, folder: f }))); const favN = () => all.filter((it) => favs.has(fid(it)));
  let where = (remember && store.prefs.get(remember, null)) || startKey || (folders[0] && folders[0].key) || 'all', query = '', cur = null;
  if (where !== 'all' && !folders.some((f) => f.key === where)) where = 'all';
  const side = h('div', { class: 'csp-tree' }), grid = h('div', { class: 'lib3d-grid' }), head = h('div', { class: 'csp-head' });
  const search = h('input', { type: 'search', placeholder: 'Search', class: 'csp-search' });
  const main = h('div', { class: 'csp-main' }, search, ...extra, head, grid);
  search.oninput = () => { query = search.value.trim().toLowerCase(); drawGrid(); };
  // thumbnails are made as tiles scroll into view, one at a time
  const queue = []; let busy = false;
  const pump = async () => { if (busy) return; busy = true; while (queue.length) { const [img, fn] = queue.shift(); if (!img.isConnected) continue; try { const u = await fn(); if (u) img.src = u; } catch (e) { console.warn('thumb', e); } await new Promise((r) => setTimeout(r, 0)); } busy = false; };
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { io.unobserve(e.target); const fn = e.target._thumb; if (fn) { queue.push([e.target, fn]); pump(); } } }, { root: main }) : null;
  const node = (key, label, sub, n) => h('button', { class: 'csp-node' + (where === key ? ' on' : ''), style: key === 'all' ? '' : 'padding-left:24px', onclick: () => { where = key; remember && store.prefs.set(remember, key); search.value = ''; query = ''; drawTree(); drawGrid(); } },
    h('span', { class: 'csp-ico' }, key === 'all' ? '▦' : key === '★' ? '★' : '📁'), h('span', { class: 'csp-name' }, label, sub ? h('small', {}, sub) : null), h('span', { class: 'csp-count' }, String(n)));
  const drawTree = () => {
    side.replaceChildren(node('all', 'All', null, all.length));
    let g = null;
    for (const f of folders) {
      if (f.group !== g) { g = f.group; if (g) side.append(h('div', { class: 'csp-group' }, g)); }
      side.append(node(f.key, f.label, f.sub, f === FAV ? favN().length : f.items.length));
    }
  };
  const drawGrid = () => {
    const list = query ? all.filter((it) => (it.label + ' ' + it.folder.label + ' ' + (it.folder.sub || '')).toLowerCase().includes(query)) : where === 'all' ? all : where === '★' && fav ? favN() : all.filter((it) => it.folder.key === where);
    const f = folders.find((x) => x.key === where);
    head.replaceChildren(h('b', {}, query ? `Search “${query}”` : f ? f.label : 'All'), h('span', { class: 'hint' }, ` · ${list.length}`));
    grid.replaceChildren(...list.slice(0, 2000).map((it) => {
      const img = h('img', { alt: '' });
      if (typeof it.thumb === 'string') img.src = it.thumb; else if (typeof it.thumb === 'function') { img._thumb = it.thumb; io ? io.observe(img) : (queue.push([img, it.thumb]), pump()); }
      const bt = h('button', { class: 'lib3d-item my-model' + (cur === it.key ? ' on' : ''), onclick: () => { if (bt.dataset.held) { delete bt.dataset.held; return; } cur = it.key; grid.querySelectorAll('.on').forEach((x) => x.classList.remove('on')); bt.classList.add('on'); onPick(it); } }, img, h('span', {}, it.label));
      if (onHold) { let t; bt.addEventListener('pointerdown', () => { t = setTimeout(() => { t = null; bt.dataset.held = '1'; onHold(it, () => { bt.remove(); }); }, 600); }); const stop = () => clearTimeout(t); bt.addEventListener('pointerup', stop); bt.addEventListener('pointerleave', stop); bt.addEventListener('pointercancel', stop); }
      if (!fav) return bt; const id = fid(it), s = h('button', { class: 'pose-star' + (favs.has(id) ? ' on' : ''), title: 'Favourite', 'aria-label': 'Favourite ' + it.label, onclick: (ev) => { ev.stopPropagation(); if (favs.has(id)) favs.delete(id); else favs.add(id); store.prefs.set(fav, [...favs]); s.classList.toggle('on', favs.has(id)); s.textContent = favs.has(id) ? '★' : '☆'; drawTree(); if (where === '★' && !query) drawGrid(); } }, favs.has(id) ? '★' : '☆');
      return h('div', { class: 'pose-tile' }, bt, s);
    }));
    if (!list.length) grid.append(h('p', { class: 'hint' }, where === '★' && !query ? 'Tap the ☆ on a pose to keep it here.' : 'Nothing here.'));
  };
  drawTree(); drawGrid();
  const body = h('div', {}, h('div', { class: 'csp-lib' }, side, main), hint ? h('p', { class: 'hint' }, hint) : null);
  return { body, title, close: () => io && io.disconnect() };
}

// thumbnails of built-in models / poses, rendered off-screen and kept (models: on the device)
let thumbR = null;
const thumbMem = new Map();
function snapNode(node, opts = {}) {
  thumbR ||= new T.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  thumbR.setSize(176, 176, false); thumbR.setClearColor(0xffffff, 1);
  if (thumbR.outputColorSpace !== undefined) thumbR.outputColorSpace = T.SRGBColorSpace;
  const sc = new T.Scene(); sc.add(new T.HemisphereLight(0xffffff, 0x8a8478, 1.2)); const sun = new T.DirectionalLight(0xffffff, 2.2); sun.position.set(2, 4, 3); sc.add(sun);
  const parent = node.parent, idx = parent ? parent.children.indexOf(node) : -1;
  sc.add(node); node.updateMatrixWorld(true);
  const box = new T.Box3();
  if (opts.fig && opts.joints && opts.joints.head) {
    // a posed figure is framed by where its joints are now (a skinned mesh's own box is its rest pose)
    const v = new T.Vector3(), k = opts.fig.H * node.getWorldScale(new T.Vector3()).y, pad = (q, r) => { box.expandByPoint(q.clone().addScalar(r)); box.expandByPoint(q.clone().addScalar(-r)); };
    for (const [n, jt] of Object.entries(opts.joints)) if (/^(pelvis|chest|neck|shoulder|elbow|hand|hip|knee|foot|toe|middle)/.test(n) && jt.getWorldPosition) pad(jt.getWorldPosition(v), 0.035 * k);
    const hd = opts.joints.head; pad(hd.getWorldPosition(v).add(new T.Vector3(0, 0.07 * k, 0).applyQuaternion(hd.getWorldQuaternion(new T.Quaternion()))), 0.075 * k);
  } else box.setFromObject(node);
  const c = box.getCenter(new T.Vector3()), size = box.getSize(new T.Vector3());
  const cam = new T.PerspectiveCamera(30, 1, 0.01, 10000), r = Math.max(size.length() / 2, 0.01);
  const dir = new T.Vector3(...(opts.dir || [0.45, 0.25, 1])).normalize();
  cam.position.copy(c).add(dir.multiplyScalar(r / Math.sin((15 * Math.PI) / 180) * 1.02)); cam.near = r / 50; cam.far = r * 50; cam.lookAt(c); cam.updateProjectionMatrix();
  thumbR.render(sc, cam);
  const url = thumbR.domElement.toDataURL('image/jpeg', 0.82);
  sc.remove(node); if (parent) { parent.children.splice(idx, 0, node); node.parent = parent; }
  return url;
}
async function modelThumb(layer, gen) {
  const key = 'thumb:model3:' + gen;
  if (thumbMem.has(key)) return thumbMem.get(key);
  try { const a = await store.getAsset(key); if (a && a.url) { thumbMem.set(key, a.url); return a.url; } } catch { /* none */ }
  await three();
  const fake = { scene: new T.Scene(), objs: new Map(), outlineW: { value: 0.008 } };
  const sb = gen.startsWith('body:') && savedBodies().find((x) => bodyKey(x) === gen);
  if (gen.startsWith('body:') && !sb) return null;
  const o = sb ? bodyFigure(sb) : gen === 'figure-female' || gen === 'figure-male' ? figureObject(0, gen.endsWith('male') && !gen.endsWith('female') ? 'male' : 'female')
    : gen === 'mannequin-male' || gen === 'mannequin-female' ? { id: uid(), kind: 'mannequin', sex: gen.endsWith('female') ? 'female' : 'male', pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1, pose: {}, color: '#e2e1dd' }
      : gen === 'knight' || gen === 'scifi' ? Object.assign(figureObject2(0, gen === 'knight' ? 'male' : 'female'), { outfit: gen === 'knight' ? 'medieval' : 'scifi' })
        : gen.startsWith('w:') ? { id: uid(), kind: 'weapon', weapon: gen.slice(2), pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1, color: '#cccccc' }
          : gen.startsWith('shape:') ? { id: uid(), kind: 'prim', prim: gen.slice(6), pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1, color: '#cfcac2' } : procObject(gen, 0);
  await buildObject(layer, fake, o);
  const e = fake.objs.get(o.id); if (!e) return null;
  if (e.rig === 'human') { M.applyPose(e.joints, {}, e.fig.rest || M.HUMAN_REST, e.fig.H); if (e.fig.drive) e.fig.drive(); }
  const url = snapNode(e.node);
  e.node.traverse((m) => { if (m.isMesh && m.geometry) m.geometry.dispose(); });
  thumbMem.set(key, url);
  store.putAsset({ id: key, kind: 'thumb', url }).catch(() => {});
  return url;
}

export function tool3d(app) {
  APP = app;
  MH.setHitboxes(!(app.settings && app.settings.hitboxes3d === false));
  const t = {
    // 'object' works like Clip Studio's Object tool: tap to select a model (tap again on a body part
    // for its joint), drag the manipulator, drag a hand / foot of the selected figure (IK), drag
    // empty space to orbit the camera
    mode: 'object', sel: null, joint: null, busy: false, ik: true, gizmoOn: true, off: true, panelOpen: {},
    fineRot: store.prefs.get('fineRot', false),
    layer() {
      const d = app.doc; if (!d) return null;
      // an animation's 3D layer isn't one of its tracks: the one last used is the one edited
      if (d.mode === 'animate') { const ls = layers3D(d); return ls.find((l) => l.id === d.last3D) || ls[ls.length - 1] || null; }
      const it = d.activeItem; return it && it.type === '3d' ? it : null;
    },
    async enter() {
      this.off = false;
      importBundledModels();
      let L = this.layer();
      // no 3D layer selected: go back to the canvas's 3D layer (the last one used, else the top
      // one); only a canvas without any gets a new one
      if (!L) {
        const d = app.doc, list = layers3D(d).map((it, i) => [it, i]);
        const pickIt = list.find(([it]) => it.id === d.last3D) || list.filter(([it]) => it.visible).pop() || list.pop();
        if (pickIt) { this.activate(pickIt[0]); L = pickIt[0]; }
        else { if (!this._adding) { this._adding = true; try { await add3DLayer(app); } finally { this._adding = false; } } return; }
      }
      app.doc.last3D = L.id;
      // hidden in an animation: still shown while it is being posed
      L._editing = true;
      try { await this.redraw(1); } catch (e) { console.error(e); toast('3D failed to start: ' + e.message); }
      this.openPanel();
    },
    exit() {
      this.joint = null; this.off = true;
      closeFloat('3d'); this.showModelsButton(false);
      const L = this.layer(); if (L) L._editing = false;
      if (L && runtimes.get(L)) { this.highlight(null); this.redraw(1); }
      if (app.doc && app.doc.mode === 'animate') app.requestRender();
    },
    // the manipulator follows the selection (never drawn once the tool is put away)
    syncGizmo() {
      const L = this.layer(), rt = L && runtimes.get(L); if (!rt) return;
      // rings (turn), arrows (move) and the scale handles each have their own switch, so one set
      // can be put away when it gets in the way of another
      const parts = { rings: store.prefs.get('gzRings', true), arrows: store.prefs.get('gzArrows', true), scale: store.prefs.get('gzScale', true) };
      const show = !this.off && this.gizmoOn && (parts.rings || parts.arrows || parts.scale) && this.sel && rt.objs.has(this.sel) && ['object', 'move', 'rotate', 'scale', 'pose'].includes(this.mode) && !rt.objs.get(this.sel)._preview; // (no handles over a motion being previewed)
      const ids = this.movingEntries().map((x) => x.data.id);
      rt.gizmoTarget = show ? { id: this.sel, joint: this.mode === 'object' || this.mode === 'pose' ? this.joint : null, ids: ids.length > 1 ? ids : null, parts } : null;
    },
    async redraw(scale = 1) {
      const L = this.layer(); if (!L) return;
      if (!runtimes.get(L)) { await render3D(L, app.doc, scale); this.syncGizmo(); app.requestRender('active'); return; }
      this.schedule(scale);
    },
    // live preview: one render per display frame, at about the on-screen resolution
    previewScale() { return clamp(app.view.zoom * app.dpr * 0.8, 0.2, 0.65); },
    schedule(scale) {
      this.pending = this.pending == null ? scale : Math.max(this.pending, scale);
      if (this.raf) return;
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        const L = this.layer(), rt = L && runtimes.get(L), sc = this.pending; this.pending = null;
        if (!rt) return;
        this.syncGizmo();
        renderNow(L, app.doc, rt, sc, sc < 1 && (this.dragging || this.live));
        app.requestRender('active');
      });
    },
    snapshot() { return JSON.stringify(this.layer().scene3d); },
    // a model's eye / opacity from the animation timeline: shown at once, one undo step per gesture
    editModelProp(L, id, label, fn) {
      const o = L.scene3d && L.scene3d.objects.find((x) => x.id === id); if (!o) return;
      const key = L.id + ':' + id + ':' + label;
      if (this._mp && this._mp.key !== key) this.flushModelProp();
      if (!this._mp) this._mp = { key, L, label, before: JSON.stringify(L.scene3d) };
      fn(o);
      render3D(L, app.doc, 1).then(() => app.requestRender()).catch(() => {});
      clearTimeout(this._mpT); this._mpT = setTimeout(() => this.flushModelProp(), 450);
    },
    flushModelProp() {
      clearTimeout(this._mpT); const m = this._mp; this._mp = null; if (!m) return;
      const after = JSON.stringify(m.L.scene3d); if (after === m.before) return;
      u3d(m.L).redo.length = 0; app.history.push(this.cmd3d(m.L, m.label, m.before, after, true));
      app.changed('active'); if (this.layer() === m.L && !this.off) this.panelRefresh();
    },
    // tap a model's name in the timeline: pose it with the 3D tool
    selectFromTimeline(L, id) {
      app.doc.last3D = L.id;
      this.sel = id;
      if (app.tool !== '3d') app.setTool('3d'); this.joint = null; this.multi = null; this.highlight(null); this.syncGizmo();
      this.redraw(1); app.updateCtxBar(); this.panelRefresh && this.panelRefresh();
    },
    // several steps (add, fit to size, frame the camera…) recorded as one undo step
    async group(label, fn) {
      if (this.grouping) return fn();
      const b = this.snapshot(); this.grouping = true;
      try { return await fn(); } finally { this.grouping = false; this.commit(label, b); }
    },
    commit(label, before, refresh = true) {
      this.motionHit = false;
      if (this.grouping) { if (refresh) this.panelRefresh(); return; }
      const L = this.layer(); let after = this.snapshot();
      if (before === after) return;
      if (shotsOn(L, app.doc) && L._sc && JSON.stringify(L.scene3d.camera) !== L._sc.cam && this.ownShot(L)) {
        const st = u3d(L); st.redo.length = 0; after = this.snapshot(); app.history.push(this.cmd3d(L, label, before, after, true)); app.changed('active'); app.timeline.refreshSoon(); if (this.shotRefresh) this.shotRefresh(); this.redraw(1); this.u3dButtons(); return;
      }
      // the 3D layer keeps its own list of model changes too, so the panel's ↶ / ↷ can step
      // through them even after other work on the canvas
      // turning / sliding / zooming the camera: an undo step for the canvas undo (two / three
      // finger taps) that only moves the camera back; the panel's ↶ / ↷ stay for the models
      if (/^(Orbit|Pan|Zoom) camera$/.test(label)) {
        const cb = JSON.parse(before).camera, ca = JSON.parse(after).camera;
        if (JSON.stringify(cb) !== JSON.stringify(ca)) {
          // on the canvas's undo and on the 3D panel's ↶ / ↷ alike (only the camera goes back)
          const st = u3d(L); st.redo.length = 0; st.undo.push({ label, cam: true, before: cb, after: ca }); if (st.undo.length > 200) st.undo.shift();
          app.history.push(this.camCmd(L, label, cb, ca)); this.u3dButtons();
        }
        app.changed('active'); return;
      }
      const st = u3d(L); st.redo.length = 0;
      app.history.push(this.cmd3d(L, label, before, after, true));
      app.changed('active');
      if (refresh) this.panelRefresh();
      this.u3dButtons();
    },
    // a 3D step on the canvas's history; `stack`: also one of the model ↶ / ↷ steps
    camCmd(L, label, before, after) {
      const put = (cam) => { if (!L.scene3d) return; L.scene3d.camera = JSON.parse(JSON.stringify(cam)); return this.redrawLayer(L); };
      return { label, bytes: 200, undo: () => put(before), redo: () => put(after), ser: async () => ({ k: 'cam', lid: L.id, label, before, after }) };
    },
    async redrawLayer(L) { await render3D(L, app.doc, 1); app.changed('active'); if (this.layer() === L && this.handRefresh) this.handRefresh(); },
    cmd3d(L, label, before, after, stack, undone = false) {
      const st = u3d(L), rec = { label, before, after }, camStep = camChanged(before, after, label);
      if (stack) { (undone ? st.redo : st.undo).push(rec); if (st.undo.length > 200) st.undo.shift(); }
      return { label, bytes: after.length,
        undo: () => { if (stack && st.undo[st.undo.length - 1] === rec) st.redo.push(st.undo.pop()); return this.restore3d(L, before, camStep); },
        redo: () => { if (stack && st.redo[st.redo.length - 1] === rec) st.undo.push(st.redo.pop()); return this.restore3d(L, after, camStep); },
        ser: async () => ({ k: '3d', lid: L.id, label, before, after, stack: !!stack }) };
    },
    restore3d(L, json, withCamera = false) {
      // a model step leaves the camera where you're looking from now
      const cam = L.scene3d && L.scene3d.camera, locks = L.scene3d && L.scene3d.locks;
      L.scene3d = JSON.parse(json);
      if (locks) L.scene3d.locks = locks.slice(); else delete L.scene3d.locks; // locks aren't undone
      if (!withCamera && cam) L.scene3d.camera = JSON.parse(JSON.stringify(cam));
      L._sc = null; L._mf = null; if (this.shotRefresh) setTimeout(() => this.shotRefresh && this.shotRefresh(), 0);
      const rt = runtimes.get(L);
      return (async () => {
        if (rt) await reconcile(L, rt);
        if (this.sel && !L.scene3d.objects.some((o) => o.id === this.sel)) { this.sel = null; this.joint = null; }
        await render3D(L, app.doc, 1); app.changed('active'); app.updateCtxBar && app.updateCtxBar();
        if (this.layer() === L) this.panelRefresh();
        if (this.handRefresh) this.handRefresh();
        this.u3dButtons();
      })();
    },
    // ↶ / ↷ in the 3D panel: the last change to the models, whatever happened on the canvas since
    model3dUndo(redo = false) {
      const L = this.layer(); if (!L) return;
      const st = u3d(L), from = redo ? st.redo : st.undo, to = redo ? st.undo : st.redo;
      const rec = from.pop(); if (!rec) { toast(redo ? 'Nothing to redo on the models' : 'Nothing to undo on the models', 1200); return; }
      to.push(rec);
      const a = redo ? rec.after : rec.before, b = redo ? rec.before : rec.after;
      if (rec.cam) {
        const put = (cam) => { if (!L.scene3d) return; L.scene3d.camera = JSON.parse(JSON.stringify(cam)); return this.redrawLayer(L); };
        put(a); app.history.push({ label: (redo ? 'Redo ' : 'Undo ') + rec.label, bytes: 200, undo: () => put(b), redo: () => put(a), ser: async () => ({ k: 'cam', lid: L.id, label: rec.label, before: b, after: a }) });
        toast((redo ? 'Redo: ' : 'Undo: ') + rec.label, 1000); this.u3dButtons(); return;
      }
      this.restore3d(L, a, camChanged(rec.before, rec.after, rec.label));
      // it is an action of its own on the canvas's history too
      app.history.push(this.cmd3d(L, (redo ? 'Redo ' : 'Undo ') + rec.label, b, a, false));
      toast((redo ? 'Redo: ' : 'Undo: ') + rec.label, 1000);
    },
    u3dButtons() {
      const L = this.layer(), st = L && u3d(L);
      for (const [id, n] of [['u3d-undo', st ? st.undo.length : 0], ['u3d-redo', st ? st.redo.length : 0]]) { const b = document.getElementById(id); if (b) b.disabled = !n; }
    },
    // panel controls: one undo step per gesture (committed once the control rests)
    edit(label, fn, rebuild = false) {
      if (!this.editBefore) this.editBefore = this.snapshot();
      fn();
      // planar figures reshape live while a slider moves (once per frame), no rebuild
      const le = rebuild && this.selEntry();
      if (le && liveOK(le, le.data.body)) {
        if (!this.bodyRaf) this.bodyRaf = requestAnimationFrame(() => {
          this.bodyRaf = 0; const e2 = this.selEntry(); if (!e2 || !e2.fig || !e2.fig.reshape) return;
          try { e2.fig.reshape(bodyOf(e2.data)); } catch (err) { console.warn('reshape', err); }
          syncObject(e2); attachAll(runtimes.get(this.layer())); this.redraw(this.previewScale());
        });
        clearTimeout(this.editT);
        this.editT = setTimeout(() => { const b = this.editBefore; this.editBefore = null; this.commit(label, b, false); this.redraw(1); }, 300);
        return;
      }
      if (!rebuild) { this.live = true; this.redraw(this.previewScale()); }
      clearTimeout(this.editT);
      this.editT = setTimeout(async () => {
        const b = this.editBefore; this.editBefore = null; this.live = false;
        if (rebuild && this.selEntry()) await this.rebuild(this.selEntry());
        this.commit(label, b, false); this.redraw(1);
      }, rebuild ? 250 : 350);
    },
    ndc(p) {
      const v = new T.Vector2((p.x / app.doc.width) * 2 - 1, -(p.y / app.doc.height) * 2 + 1);
      const rt = this.layer() && runtimes.get(this.layer());
      if (rt && rt.lens) { const [x, y] = lensInv(rt.lens, v.x, v.y); v.set(x, y); } // through the fish-eye
      return v;
    },
    pick(p) {
      const rt = runtimes.get(this.layer()); if (!rt) return null;
      const ray = new T.Raycaster(); ray.setFromCamera(this.ndc(p), rt.camera);
      // posed / resized figures: their bounds are measured again (a stale bound from the rest pose
      // made raised or outstretched limbs impossible to tap)
      rt.scene.traverse((o) => { if (o.isSkinnedMesh && !o.userData.outline) { o.boundingSphere = null; o.boundingBox = null; } });
      const hits = ray.intersectObjects(rt.scene.children, true).filter((i) => i.object.visible && !i.object.userData.outline && !i.object.userData.handle && i.object.userData.objId != null);
      // a locked model keeps the canvas to itself: taps go through every other model
      const lk = this.selLocked();
      const hit = lk ? hits.find((i) => i.object.userData.objId === this.sel) : hits[0];
      if (lk && !hit && hits.length) this.lockHint();
      if (!hit) return null;
      // one skinned body: the joint is the one that vertex follows most
      const joint = hit.object.userData.joint || (hit.object.userData.boneOf && hit.face ? hit.object.userData.boneOf(hit.face.a) : null);
      return { objId: hit.object.userData.objId, joint };
    },
    highlight(jointName) {
      const rt = runtimes.get(this.layer()); if (!rt) return;
      { const m = this.handPick && /^(hand|thumb|index|middle|ring|pinky)([LR])\d?$/.exec(jointName || ''); if (m) this.handPick(m[2]); }
      for (const e of rt.objs.values()) if (e.figMat) {
        // skinned body: a blue overlay on the triangles that follow the selected joint
        const body = e.fig && e.fig.mesh;
        if (body) {
          if (e.hl) { e.hl.parent && e.hl.parent.remove(e.hl); e.hl.geometry.dispose(); e.hl = null; }
          if (jointName && e.data.id === this.sel) {
            hlMat ||= new T.MeshStandardMaterial({ color: '#4d93ff', roughness: 0.6, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
            e.hl = SC.boneOverlay(body, jointName, hlMat);
            // (an overlay: lines drawn on the model are stored per mesh, so it mustn't count as one)
            if (e.hl) { e.hl.userData.overlay = true; body.parent.add(e.hl); }
          }
        }
        e.node.traverse((m) => {
          if (!m.isMesh || m.userData.outline) return;
          const on = jointName && m.userData.joint === jointName && e.data.id === this.sel;
          if (on && !m.userData.hl) { m.userData.base = m.material; m.material = m.material.clone(); m.material.color.set('#4d93ff'); m.userData.hl = true; }
          else if (!on && m.userData.hl) { m.material = m.userData.base; m.userData.hl = false; }
        });
      }
    },
    down(p, ev) {
      const L = this.layer(); if (!L) { toast('Select a 3D layer'); return false; }
      if (!runtimes.get(L)) { this.enter(); return false; }
      this.p0 = p; this.last = p; this.moved = false; this.ptype = ev && ev.pointerType; this.before = this.snapshot(); this.jointBefore = this.joint; this.selBefore = this.sel; this.dragIK = false; this.dragPose = false; this.dragTurn = false;
      // Draw on the model: the pencil (or mouse; a finger too when fingers draw) puts lines on the
      // model's surface; other fingers still turn the camera
      const ptp = ev && ev.pointerType;
      if (this.armFix) { const hit = this.pickSurface(p); if (hit && hit.e === this.armFix.e) this.armFixTap(hit); else toast('Tap on the model itself'); return; }
      if (this.drawOn && (ptp !== 'touch' || app.fingerDraws())) { this.drawing = { mark: null, objId: null }; this.dragging = true; this.drawAt(p); return; }
      // the camera hand (Settings › 3D camera): fingers (or the pencil) always turn the camera,
      // in any mode; a tap still selects
      const camWith = app.settings.cam3d || 'touch', pt = ev && ev.pointerType;
      // the rings / arrows come first, whichever hand (pencil or finger) touches them
      // (a tap that lands on a body part still picks that part: the rings only take a drag)
      let gh = this.gizmoHit(p);
      this.tapBody = gh ? this.pick(p) : null;
      // touching a posable model's body poses that part: the whole-model rings (and near misses)
      // drawn over the body don't take it. Exact hits on an arrow or the scale handle still do
      if (gh && this.tapBody && this.tapBody.joint && !(this.joint && this.tapBody.objId === this.sel)) {
        const rt0 = runtimes.get(L), eb = rt0 && rt0.objs.get(this.tapBody.objId);
        if (eb && eb.joints && (gh[0] === 'r' || !this.gizmoHit(p, true))) { gh = null; this.tapBody = null; }
      }
      if (gh && this.startGizmo(gh, p)) { this.camDrag = false; this.dragging = true; return; }
      // a part locked in the Position tab: touching the model elsewhere neither picks another part
      // nor poses it; a drag just turns the camera
      if (this.lock && this.lock.id === this.sel) { this.tapBody = null; this.tapHit = null; this.locked = true; this.camDrag = true; this.dragging = true; return; }
      this.locked = false;
      this.camDrag = camWith !== 'none' && ((camWith === 'touch' && pt === 'touch') || (camWith === 'pen' && (pt === 'pen' || pt === 'mouse')));
      if (this.camDrag) { this.tapHit = this.pick(p); this.dragging = true; return; }
      if (this.mode === 'object') {
        const hit = this.pick(p), e = hit && runtimes.get(L).objs.get(hit.objId);
        this.tapHit = hit;
        // the selected figure: drag a hand / foot (or its fingers / toes) and the arm / leg follows (IK)
        const eff = hit && hit.joint && (hit.joint.replace(/^(thumb|index|middle|ring|pinky)([LR])\d$/, 'hand$2').replace(/^toe([LR])$/, 'foot$1'));
        const grab = e && e.joints && app.settings.dragPose3d !== false;
        if (grab && hit.joint && this.sel !== hit.objId) { this.sel = hit.objId; app.updateCtxBar(); } // any figure: no need to select it first
        if (e && hit.objId === this.sel && e.rig === 'human' && this.ik && M.IK_CHAINS[eff]) { this.joint = eff; this.dragIK = true; this.highlight(this.joint); }
        // any other part of the selected figure: drag it to pose it (no need to switch to Pose);
        // the hips / root and empty space turn the camera
        else if (e && hit.objId === this.sel && e.joints && hit.joint && !/^(hips|root|pelvis)$/i.test(hit.joint) && app.settings.dragPose3d !== false) { this.joint = hit.joint; this.dragPose = true; this.highlight(this.joint); }
        // the selected model's hips / body (or a selected prop): drag to turn it — sideways spins
        // it round, up / down tilts it (only the model touched)
        else if (e && hit.objId === this.selBefore) { this.dragTurn = true; }
        if ((this.dragIK || this.dragPose) && e && e.data.motion) { this.dragIK = this.dragPose = false; this.joint = this.jointBefore; this.motionHit = true; this.highlight(this.joint); } // it plays a motion: the drag turns the camera
        this.dragging = true; return;
      }
      if (this.mode === 'pose' || this.mode === 'move' || this.mode === 'rotate' || this.mode === 'scale') {
        const hit = this.pick(p);
        if (hit) {
          this.sel = hit.objId;
          if (this.mode === 'pose') { const e = runtimes.get(L).objs.get(hit.objId); this.joint = e && e.joints && hit.joint ? hit.joint : null; this.highlight(this.joint); }
          this.dragging = true;
        } else if (this.mode === 'pose') { this.tapHit = null; this.camDrag = true; this.dragging = true; return; } // empty space turns the camera
        else this.dragging = !!this.sel;
        app.updateCtxBar();
      } else this.dragging = true;
    },
    move(p) {
      if (!this.dragging) return;
      if (this.drawing) { this.drawAt(p); return; }
      const L = this.layer(), rt = runtimes.get(L); if (!rt) return;
      // a tap wobbles a few pixels (more with a finger): nothing moves until the pencil has really
      // travelled, so picking a body part doesn't turn the model or pull the limb along; the drag
      // then starts from where the pencil is (no jump)
      if (!this.moved) {
        const z = (app.view && app.view.zoom) || 1, slop = this.ptype === 'touch' ? 14 : 9;
        if (Math.hypot(p.x - this.p0.x, p.y - this.p0.y) * z <= slop) { this.last = p; if (this.gz) { this.gz.last = this.gizmoParam(p); if (this.gz.pp) this.gz.pp = new T.Vector2(p.x, p.y); } return; }
        this.moved = true; if (this.motionHit) this.motionNote();
      }
      const dx = p.x - this.last.x, dy = p.y - this.last.y; this.last = p;
      if (this.gz) { this.gizmoMove(p, dx, dy); this.redraw(this.previewScale()); return; }
      const s = L.scene3d, cam = rt.camera;
      if (this.camDrag) {
        if (!this.moved) return;
        const pos = new T.Vector3(...s.camera.pos), tgt = new T.Vector3(...s.camera.target);
        this.lockPivot(s.camera, tgt);
        const off = pos.clone().sub(tgt), sph = new T.Spherical().setFromVector3(off);
        const ka = 0.006 * this.gain(); sph.theta -= this.scr(dx) * ka; sph.phi = clamp(sph.phi - this.scr(dy) * ka, 0.05, Math.PI - 0.05);
        off.setFromSpherical(sph); s.camera.pos = tgt.clone().add(off).toArray();
        this.redraw(this.previewScale()); return;
      }
      const pos = new T.Vector3(...s.camera.pos), tgt = new T.Vector3(...s.camera.target);
      const right = new T.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), up = new T.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
      const unit = (dist) => (2 * Math.tan((cam.fov * Math.PI / 180) / 2) * dist) / app.doc.height;
      if (this.mode === 'object' && this.dragTurn) {
        if (!this.moved) return;
        const e = rt.objs.get(this.sel); if (!e) return;
        const ka = 0.008 * this.gain(), o = e.data;
        const qy = new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), this.scr(dx) * ka);
        const qx = new T.Quaternion().setFromAxisAngle(right, this.scr(dy) * ka);
        const qt = qy.multiply(qx), c0 = e.node.position.clone();
        for (const x of this.movingEntries()) if (x !== e && x.node.parent === e.node.parent) { x.data.quat = qt.clone().multiply(x.node.quaternion).toArray(); x.data.pos = x.node.position.clone().sub(c0).applyQuaternion(qt).add(c0).toArray(); syncObject(x); } // (a pair turns as one)
        o.quat = qt.multiply(e.node.quaternion).toArray();
        syncObject(e);
      } else if (this.mode === 'orbit' || (this.mode === 'object' && !this.dragIK && !this.dragPose)) {
        if (this.mode === 'object' && !this.moved) return; // a tap selects (on release)
        this.lockPivot(s.camera, tgt);
        const off = pos.clone().sub(tgt), sph = new T.Spherical().setFromVector3(off);
        const ka = 0.006 * this.gain(); sph.theta -= this.scr(dx) * ka; sph.phi = clamp(sph.phi - this.scr(dy) * ka, 0.05, Math.PI - 0.05);
        off.setFromSpherical(sph); s.camera.pos = tgt.clone().add(off).toArray();
      } else if (this.mode === 'pan') {
        const k = unit(pos.distanceTo(tgt)), d = right.multiplyScalar(-dx * k).add(up.multiplyScalar(dy * k));
        s.camera.pos = pos.add(d).toArray(); s.camera.target = tgt.add(d).toArray();
      } else if (this.mode === 'zoom') {
        const off = pos.clone().sub(tgt).multiplyScalar(Math.exp(dy * 0.004));
        if (off.length() > 0.2 && off.length() < 80) s.camera.pos = tgt.clone().add(off).toArray();
      } else {
        const e = rt.objs.get(this.sel); if (!e) return;
        const o = e.data;
        const ka = 0.008 * this.gain(), qd = new T.Quaternion().setFromAxisAngle(up, this.scr(dx) * ka).multiply(new T.Quaternion().setFromAxisAngle(right, this.scr(dy) * ka));
        const grp = ['move', 'rotate', 'scale'].includes(this.mode) ? this.movingEntries() : [e];
        if (this.mode === 'move') {
          const k = unit(cam.position.distanceTo(e.node.position)), dv = right.clone().multiplyScalar(dx * k).add(up.clone().multiplyScalar(-dy * k));
          for (const x of grp) { x.data.pos = x.node.position.clone().add(dv).toArray(); if (x !== e) syncObject(x); }
        } else if (this.mode === 'rotate') {
          // turns about the model's middle (its hips; a group: their common centre), like the
          // rings — turning about the feet swung a model that was moved up off the floor away
          if (!this.rotC) this.rotC = grp.reduce((a, x) => a.add(gizmoCenter(x, null)), new T.Vector3()).divideScalar(grp.length);
          for (const x of grp) {
            const nd = x.node, pq = nd.parent.getWorldQuaternion(new T.Quaternion());
            x.data.quat = pq.clone().invert().multiply(qd).multiply(pq).multiply(nd.quaternion).toArray();
            x.data.pos = nd.parent.worldToLocal(nd.getWorldPosition(new T.Vector3()).sub(this.rotC).applyQuaternion(qd).add(this.rotC)).toArray();
            if (x !== e) syncObject(x);
          }
        } else if (this.mode === 'scale') {
          for (const x of grp) { x.data.scale = clamp((x.data.scale || 1) * Math.exp(-dy * 0.005), 0.05, 50); if (x !== e) syncObject(x); }
        } else if ((this.mode === 'pose' || this.dragIK) && this.joint && e.joints && e.rig === 'human' && this.ik && M.IK_CHAINS[this.joint]) {
          // drag a hand / foot: the arm / leg follows (two-bone IK), like Clip Studio
          const j = e.joints[this.joint], at = j.getWorldPosition(new T.Vector3());
          const k = unit(cam.position.distanceTo(at));
          const g = this.pp(); const target = at.add(right.clone().multiplyScalar(dx * k * g)).add(up.clone().multiplyScalar(-dy * k * g));
          for (const n of M.solveIK(e.joints, this.joint, target)) o.pose[n] = e.joints[n].quaternion.toArray();
        } else if ((this.mode === 'pose' || this.dragPose) && this.joint && e.joints) {
          // Clip Studio-style: the dragged part follows the pencil — the joint turns so the end of
          // its bone (the next joint along) stays under the pencil, 1:1 at any zoom / distance
          const j = e.joints[this.joint];
          const tip = this.poseTip(e, this.joint);
          const pq = j.parent.getWorldQuaternion(new T.Quaternion());
          let local = null;
          if (tip) {
            // relative: the bone's end moves by how far the pencil moved (no jump to the pencil),
            // scaled by the sensitivity
            const at = j.getWorldPosition(new T.Vector3());
            const plane = new T.Plane().setFromNormalAndCoplanarPoint(cam.getWorldDirection(new T.Vector3()), tip);
            const h1 = this.rayAt(p, cam).ray.intersectPlane(plane, new T.Vector3());
            const h0 = this.rayAt({ x: p.x - dx, y: p.y - dy }, cam).ray.intersectPlane(plane, new T.Vector3());
            if (h1 && h0 && tip.distanceTo(at) > 1e-4) {
              const to = tip.clone().add(h1.sub(h0).multiplyScalar(this.pp()));
              if (to.distanceTo(at) > 1e-4) {
                const w = new T.Quaternion().setFromUnitVectors(tip.clone().sub(at).normalize(), to.sub(at).normalize());
                local = pq.clone().invert().multiply(w).multiply(pq).multiply(j.quaternion);
              }
            }
          }
          if (!local) local = pq.clone().invert().multiply(qd).multiply(pq).multiply(j.quaternion);
          o.pose[this.joint] = local.toArray();
        }
        syncObject(e);
      }
      this.redraw(this.previewScale());
    },
    up() {
      this.rotC = null;
      if (!this.dragging) return;
      this.dragging = false;
      if (this.drawing) { this.drawing = null; this.commit(this.drawErase ? 'Erase on model' : 'Draw on model', this.before); this.redraw(1); return; }
      if (this.camDrag) {
        this.camDrag = false;
        if (!this.moved && this.locked) { this.locked = false; this.commit('Orbit camera', this.before); this.redraw(1); return; }
        if (!this.moved) {
          // a tap: select (in Pose mode, the body part too)
          const hit = this.tapHit;
          if (!hit && this.p0) { const p0 = this.p0; this.tapOtherLayer(p0).then((ok) => { if (!ok) this.tapSelect(null); }); }
          else if (this.mode === 'pose' && hit) { const e = runtimes.get(this.layer()).objs.get(hit.objId); this.sel = hit.objId; this.joint = e && e.joints && hit.joint ? hit.joint : null; this.highlight(this.joint); app.updateCtxBar(); this.panelRefresh(); }
          else this.tapSelect(hit);
        }
        this.commit('Orbit camera', this.before); this.redraw(1); return;
      }
      if (this.gz) {
        const g = this.gz; this.gz = null;
        if (!this.moved && this.tapBody) { const hit = this.tapBody; this.tapBody = null; this.selBefore = this.sel; this.tapSelect(hit); this.syncGizmo && this.syncGizmo(); this.redraw(1); return; }
        this.commit(g.joint ? 'Pose' : g.handle === 'sc' ? 'Scale object' : g.handle[0] === 'r' ? 'Rotate object' : 'Move object', this.before);
        this.redraw(1); return;
      }
      if (this.mode === 'object') {
        if (!this.moved && !this.tapHit && this.p0) { const p0 = this.p0; this.tapOtherLayer(p0).then((ok) => { if (!ok) this.tapSelect(null); }); this.commit('Orbit camera', this.before); this.redraw(1); return; }
        if (!this.moved) this.tapSelect(this.tapHit);
        this.commit(this.dragIK || this.dragPose ? 'Pose' : this.dragTurn ? 'Rotate object' : 'Orbit camera', this.before);
        this.dragIK = false; this.dragPose = false; this.dragTurn = false; this.redraw(1); return;
      }
      if (!this.moved && (this.mode === 'move' || this.mode === 'rotate' || this.mode === 'scale') && !this.pick(this.p0)) { this.sel = null; app.updateCtxBar(); }
      this.commit({ orbit: 'Orbit camera', pan: 'Pan camera', zoom: 'Zoom camera', move: 'Move object', rotate: 'Rotate object', scale: 'Scale object', pose: 'Pose' }[this.mode], this.before);
      this.redraw(1);
    },
    cancel() { this.dragging = false; this.gz = null; this.redraw(1); },
    // ── manipulator ──
    rayAt(p, cam) { const r = new T.Raycaster(); r.setFromCamera(this.ndc(p), cam); return r; },
    gizmoHit(p, exact = false) {
      const rt = runtimes.get(this.layer()); if (!rt || !rt.gizmo || !rt.gizmo.visible) return null;
      rt.gizmo.updateMatrixWorld(true);
      const picks = [], view = rt.camera.getWorldDirection(new T.Vector3());
      rt.gizmo.traverse((o) => {
        if (!o.isMesh || !o.userData.handle || !o.parent.visible) return;
        const hd = o.userData.handle;
        // a ring seen side-on (a straight line) can still be grabbed: dragging along the line
        // turns it. Where it crosses other handles, they come first (see below)
        picks.push(o);
      });
      const at = (q) => {
        const hits = this.rayAt(q, rt.camera).intersectObjects(picks, false);
        // arrows, the floor square and the ball win over the rings they cross
        let hit = hits.find((x) => x.object.userData.handle[0] === 'm' || x.object.userData.handle === 'sc');
        if (!hit && hits.length) {
          // rings crossing each other: the one whose line is closest to where you touched (the
          // one facing you wins a tie)
          const axOf = (hd) => new T.Vector3(...{ x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] }[hd[1]]).applyQuaternion(rt.gizmo.quaternion);
          const R = rt.gizmo.scale.x, c0 = rt.gizmo.position;
          const near = (x) => { const a3 = axOf(x.object.userData.handle), l = x.point.clone().sub(c0), h3 = l.dot(a3), pl = l.sub(a3.clone().multiplyScalar(h3)).length(); return Math.hypot(pl - R, h3) - 0.02 * R * Math.abs(view.dot(a3)); };
          hit = hits.slice().sort((u, w) => near(u) - near(w))[0];
        }
        return hit ? hit.object.userData.handle : null;
      };
      let h0 = at(p); if (h0 || exact) return h0;
      // a near miss (a finger is wide): the closest handle within about a fingertip
      const z = (app.view && app.view.zoom) || 1;
      for (const rpx of [12, 22]) for (let k = 0; k < 8; k++) {
        const a = k * Math.PI / 4, hh = at({ x: p.x + Math.cos(a) * rpx / z, y: p.y + Math.sin(a) * rpx / z });
        if (hh) return hh;
      }
      return null;
    },
    startGizmo(handle, p) {
      const rt = runtimes.get(this.layer()), e = this.selEntry(); if (!e || !rt.gizmoTarget) return false;
      if (rt.gizmoTarget.joint && e.data.motion) { this.motionNote(); return false; }
      // where the model is now (the manipulator drawn last frame can lag a move): its rings turn about that
      e.node.updateMatrixWorld(true); placeGizmo(rt);
      const ax = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] }[handle[1]];
      const axis = handle !== 'sc' && ax && new T.Vector3(...ax).applyQuaternion(handle[0] === 'r' ? rt.gizmo.quaternion : new T.Quaternion());
      this.gz = { handle, e, rt, c: rt.gizmo.position.clone(), axis, joint: rt.gizmoTarget.joint, total: 0 };
      this.gz.last = this.gizmoParam(p);
      // rings turn by how far the pencil moves along the ring where it was grabbed (Clip Studio
      // style): steady and 1:1 under the pencil, however close to the centre it is
      if (handle[0] === 'r') {
        const toDoc = (v) => { const q = projOut(rt, v); return new T.Vector2((q.x + 1) / 2 * app.doc.width, (1 - q.y) / 2 * app.doc.height); };
        if (this.gz.last) {
          const p0 = this.gz.c.clone().add(this.gz.last), p1 = this.gz.c.clone().add(this.gz.last.clone().applyAxisAngle(axis, 0.01));
          const ts = toDoc(p1).sub(toDoc(p0)).multiplyScalar(100);
          if (ts.length() > 1) { this.gz.ts = ts.setLength(Math.max(ts.length(), 60)); this.gz.pp = new T.Vector2(p.x, p.y); }
        }
        // a ring that faces you (the blue one, seen from the front) is turned by going round it:
        // the turn follows the pencil round the ring's centre on screen, 1:1
        // seen side-on and grabbed near its ends (no usable direction there): drag along the line
        if (!this.gz.ts) {
          const a2 = toDoc(this.gz.c.clone().add(axis.clone().multiplyScalar(0.05 * rt.gizmo.scale.x))).sub(toDoc(this.gz.c));
          if (a2.length() > 1e-3) { this.gz.ts = new T.Vector2(-a2.y, a2.x).setLength(120); this.gz.pp = new T.Vector2(p.x, p.y); }
          else { this.gz.ts = new T.Vector2(1, 0).setLength(120); this.gz.pp = new T.Vector2(p.x, p.y); }
        }
        const facing = axis.dot(rt.camera.getWorldDirection(new T.Vector3()));
        if (Math.abs(facing) > 0.55) { this.gz.round = { c: toDoc(this.gz.c), sign: facing < 0 ? -1 : 1 }; this.gz.pp = new T.Vector2(p.x, p.y); }
      }
      // arrows: the pencil's movement along the arrow as drawn on screen moves the model exactly
      // along that axis (never off it, and no jumps when an arrow points almost at you)
      if (/^m[xyz]$/.test(handle)) {
        const toDoc = (v) => { const q = projOut(rt, v); return new T.Vector2((q.x + 1) / 2 * app.doc.width, (1 - q.y) / 2 * app.doc.height); };
        const len = rt.gizmo.scale.x, sd = toDoc(this.gz.c.clone().add(axis.clone().multiplyScalar(len))).sub(toDoc(this.gz.c));
        // an arrow pointing (almost) at you: drag up / down moves along it
        const per = len / Math.max(sd.length(), 1e-6);
        this.gz.sdir = sd.length() > 12 ? sd.clone().normalize() : new T.Vector2(0, -1);
        this.gz.per = sd.length() > 12 ? per : rt.camera.position.distanceTo(this.gz.c) * 0.002;
        this.gz.pp = new T.Vector2(p.x, p.y);
      }
      if (!this.gz.joint) { const grp = this.movingEntries(); if (grp.length > 1) this.gz.group = grp.map((x) => ({ e: x, s0: x.data.scale || 1, wp0: x.node.getWorldPosition(new T.Vector3()) })); }
      if (handle === 'sc') { this.gz.d0 = this.gz.last; this.gz.s0 = e.data.scale || 1; this.gz.p0 = e.node.getWorldPosition(new T.Vector3()); }
      return true;
    },
    // ring: the pointer's direction around the axis; arrow: its position along the axis;
    // square / ball: its point on the floor plane / the screen plane through the centre
    gizmoParam(p) {
      const { handle, c, axis, rt } = this.gz, ray = this.rayAt(p, rt.camera).ray;
      if (handle === 'sc') {
        // distance from the centre, measured in the screen plane through it
        const hit = ray.intersectPlane(new T.Plane().setFromNormalAndCoplanarPoint(rt.camera.getWorldDirection(new T.Vector3()), c), new T.Vector3());
        return hit ? Math.max(1e-4, hit.distanceTo(c)) : null;
      }
      if (handle[0] === 'r') {
        if (Math.abs(ray.direction.dot(axis)) < 0.12) return null; // seen edge-on: use the drag distance
        const hit = ray.intersectPlane(new T.Plane().setFromNormalAndCoplanarPoint(axis, c), new T.Vector3());
        return hit && hit.sub(c);
      }
      if (axis) {
        const w = c.clone().sub(ray.origin), b = axis.dot(ray.direction), den = 1 - b * b;
        return den < 1e-3 ? null : (b * ray.direction.dot(w) - axis.dot(w)) / den;
      }
      const n = handle === 'mf' ? new T.Vector3(0, 1, 0) : rt.camera.getWorldDirection(new T.Vector3());
      return ray.intersectPlane(new T.Plane().setFromNormalAndCoplanarPoint(n, c), new T.Vector3());
    },
    gizmoMove(p, dx, dy) {
      const g = this.gz, now = this.gizmoParam(p), o = g.e.data, node = g.e.node;
      if (g.handle === 'sc') {
        if (!now || !g.d0) return;
        if (g.group) {
          // the whole group grows from its centre, keeping the gaps between the models in step
          const k = clamp(now / g.d0, 0.02, 100);
          for (const x of g.group) { x.e.data.scale = clamp(x.s0 * k, 0.02, 100); x.e.data.pos = x.e.node.parent.worldToLocal(x.wp0.clone().sub(g.c).multiplyScalar(k).add(g.c)).toArray(); syncObject(x.e); }
          app.showHud && app.showHud(Math.round(k * 100) + '%');
          return;
        }
        // grows from its base, so anything standing on the floor stays on it
        o.scale = clamp(g.s0 * now / g.d0, 0.02, 100);
        syncObject(g.e); app.showHud && app.showHud(Math.round(o.scale * 100) + '%');
        return;
      }
      if (g.handle[0] === 'r') {
        let ang;
        if (g.round) {
          const a = g.pp.clone().sub(g.round.c), b = new T.Vector2(p.x, p.y).sub(g.round.c); g.pp = new T.Vector2(p.x, p.y);
          ang = a.length() < 2 || b.length() < 2 ? 0 : Math.atan2(a.x * b.y - a.y * b.x, a.dot(b)) * g.round.sign * (this.fineRot ? 0.25 : 1);
        } else if (g.ts) { const d = new T.Vector2(p.x, p.y).sub(g.pp); g.pp = new T.Vector2(p.x, p.y); ang = d.dot(g.ts) / g.ts.lengthSq() * this.pg(); }
        else ang = (now && g.last ? Math.atan2(new T.Vector3().crossVectors(g.last, now).dot(g.axis), g.last.dot(now)) : (dx - dy) * 0.01) * this.pg();
        g.last = now;
        g.total += ang; app.showHud && app.showHud(`${g.total >= 0 ? '+' : ''}${Math.round(g.total * 180 / Math.PI)}°`, 900);
        const q = new T.Quaternion().setFromAxisAngle(g.axis, ang);
        if (g.joint) {
          const j = g.e.joints[g.joint], pq = j.parent.getWorldQuaternion(new T.Quaternion());
          o.pose = { ...(o.pose || {}), [g.joint]: pq.clone().invert().multiply(q).multiply(pq).multiply(j.quaternion).toArray() };
        } else {
          // the group turns together about the manipulator's centre (one model: about its own)
          for (const x of g.group ? g.group.map((y) => y.e) : [g.e]) {
            const nd = x.node, ox = x.data, pq = nd.parent.getWorldQuaternion(new T.Quaternion());
            ox.quat = pq.clone().invert().multiply(q).multiply(pq).multiply(nd.quaternion).toArray();
            const wp = nd.getWorldPosition(new T.Vector3()).sub(g.c).applyQuaternion(q).add(g.c);
            ox.pos = nd.parent.worldToLocal(wp).toArray();
            if (x !== g.e) syncObject(x);
          }
        }
      } else {
        let d;
        if (g.sdir) { const m = new T.Vector2(p.x, p.y).sub(g.pp); g.pp = new T.Vector2(p.x, p.y); d = g.axis.clone().multiplyScalar(m.dot(g.sdir) * g.per); }
        else {
          if (now == null || g.last == null) { g.last = now; return; }
          d = typeof now === 'number' ? g.axis.clone().multiplyScalar(now - g.last) : now.clone().sub(g.last);
        }
        g.last = now;
        if (g.joint && g.e.joints && !/^(pelvis|hips|root)$/i.test(g.joint)) { this.moveJoint(g, d); return; }
        o.pos = node.parent.worldToLocal(node.getWorldPosition(new T.Vector3()).add(d)).toArray();
        if (g.group) for (const x of g.group) if (x.e !== g.e) { x.e.data.pos = x.e.node.parent.worldToLocal(x.e.node.getWorldPosition(new T.Vector3()).add(d)).toArray(); syncObject(x.e); }
      }
      syncObject(g.e);
    },
    // ── Position tab: pick any part from a list (no tapping on the model), lock it so taps on the
    // model can't switch away, and turn / move it with sliders and buttons ──
    positionTab(e, btn, grid) {
      const o = e.data, J = e.joints, id = o.id;
      const NAMES = { pelvis: 'Hips', _back: 'Whole back (bends evenly)', spine: 'Lower back', chest: 'Upper back / chest', neck: 'Neck', head: 'Head', clav: 'collarbone', shoulder: 'upper arm (shoulder)', elbow: 'forearm (elbow)', hand: 'hand (wrist)', hip: 'thigh (hip)', knee: 'lower leg (knee)', foot: 'foot (ankle)', toe: 'toes' };
      const label = (k) => { const m = /^(clav|shoulder|elbow|hand|hip|knee|foot|toe)([LR])$/.exec(k); return m ? (m[2] === 'L' ? 'Left ' : 'Right ') + NAMES[m[1]] : NAMES[k] || k; };
      const groups = [['Body', ['pelvis', '_back', 'spine', 'chest', 'neck', 'head']], ['Left arm', ['clavL', 'shoulderL', 'elbowL', 'handL']], ['Right arm', ['clavR', 'shoulderR', 'elbowR', 'handR']], ['Left leg', ['hipL', 'kneeL', 'footL', 'toeL']], ['Right leg', ['hipR', 'kneeR', 'footR', 'toeR']]]
        .map(([g, ks]) => [g, ks.filter((k) => (k === '_back' ? J.spine && J.chest : J[k]))]).filter(([, ks]) => ks.length);
      const known = new Set(groups.flatMap(([, ks]) => ks));
      const others = Object.keys(J).filter((k) => k !== '_root' && !known.has(k) && !/^(thumb|index|middle|ring|pinky)/.test(k));
      if (others.length) groups.push(['Other', others]);
      const pick = (k) => {
        // the whole back: the chest's rings, with every turn shared by the lower and upper back
        this.posBack = k === '_back'; this.sel = id; this.joint = this.posBack ? 'chest' : k; if (this.lock) this.lock = { id, joint: this.joint };
        this.highlight(this.joint); this.syncGizmo(); app.updateCtxBar(); this.redraw(1); this.panelRefresh();
      };
      const cur0 = () => (this.sel !== id ? undefined : this.posBack && this.joint === 'chest' ? '_back' : this.joint);
      const locked = (k) => this.lock && this.lock.id === id && cur0() === k;
      const row = (k) => h('div', { class: 'p3d-row p3d-prow' + (cur0() === k ? ' on' : '') },
        h('button', { class: 'p3d-name', onclick: () => pick(k) }, k ? label(k) : 'Whole model'),
        h('button', { class: 'p3d-lock' + (locked(k) ? ' on' : ''), title: locked(k) ? 'Unlock: taps on the model pick parts again' : 'Lock: taps on the model won’t switch away from this', 'aria-label': 'Lock', onclick: () => { if (locked(k)) this.lock = null; else { this.lock = { id, joint: k === '_back' ? 'chest' : k }; } pick(k); } }, locked(k) ? '🔒' : '🔓'));
      const out = [];
      // the selected part's controls
      const k = cur0() || null, back = k === '_back', j = back ? J.chest : k && J[k];
      out.push(h('div', { class: 'p3d-title' }, (k ? label(k) : 'Whole model') + (this.lock && this.lock.id === id ? '  · locked' : '')));
      if (j) {
        const eu = (jj) => { const c = new T.Euler().setFromQuaternion(jj.quaternion, 'XYZ'); return [c.x, c.y, c.z].map((v) => v * 180 / Math.PI); };
        const deg = (back ? eu(J.spine).map((v, i) => v + eu(J.chest)[i]) : eu(j)).map(Math.round);
        const quat = (f) => new T.Quaternion().setFromEuler(new T.Euler(deg[0] * f * Math.PI / 180, deg[1] * f * Math.PI / 180, deg[2] * f * Math.PI / 180, 'XYZ')).toArray();
        const setRot = () => this.edit('Pose', () => { const x = this.selEntry(); if (!x) return; x.data.pose = { ...(x.data.pose || {}), ...(back ? { spine: quat(0.5), chest: quat(0.5) } : { [k]: quat(1) }) }; syncObject(x); });
        ['X (red ring)', 'Y (green ring)', 'Z (blue ring)'].forEach((lab, i) => out.push(field('Turn ' + lab, { min: -180, max: 180, step: 1, value: deg[i], fmt: (v) => v + '°', onInput: (v) => { deg[i] = v; setRot(); } })));
      }
      // move buttons: left / right and closer / further as you see it on screen, up / down
      const nudge = (dir) => {
        const x = this.selEntry(), L = this.layer(), rt = runtimes.get(L); if (!x || !rt) return;
        const cam = rt.camera, right = new T.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), fwd = new T.Vector3().setFromMatrixColumn(cam.matrixWorld, 2).negate();
        right.y = 0; right.normalize(); fwd.y = 0; fwd.normalize();
        const step = 0.02 * (x.fig && x.fig.H ? x.fig.H / 1.7 : 1) * (x.data.scale || 1);
        const d = { left: right.clone().multiplyScalar(-step), right: right.clone().multiplyScalar(step), up: new T.Vector3(0, step, 0), down: new T.Vector3(0, -step, 0), closer: fwd.clone().multiplyScalar(-step), further: fwd.clone().multiplyScalar(step) }[dir];
        if (k && !/^(pelvis|hips|root)$/i.test(k)) this.edit('Pose', () => this.moveJoint({ e: x, joint: back ? 'chest' : k }, d));
        else this.edit('Move object', () => { x.node.updateMatrixWorld(true); x.data.pos = x.node.parent.worldToLocal(x.node.getWorldPosition(new T.Vector3()).add(d)).toArray(); syncObject(x); });
        clearTimeout(this.posT); this.posT = setTimeout(() => this.panelRefresh(), 500); // the sliders show the new angles
      };
      const mv = (lab, dir) => { const b = btn(lab, () => nudge(dir)); let t2 = null, r2 = null; const stop = () => { clearTimeout(t2); clearInterval(r2); }; b.addEventListener('pointerdown', () => { t2 = setTimeout(() => { r2 = setInterval(() => nudge(dir), 90); }, 400); }); for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, stop); return b; };
      out.push(h('div', { class: 'p3d-lab' }, k ? 'Move (the joints above it follow)' : 'Move the whole model'),
        h('div', { class: 'p3d-move' }, mv('← Left', 'left'), mv('↑ Up', 'up'), mv('Right →', 'right'), mv('Closer', 'closer'), mv('↓ Down', 'down'), mv('Further', 'further')));
      if (k) out.push(grid(btn('Reset this part', () => this.edit('Pose', () => { const x = this.selEntry(); if (!x) return; const pose = { ...(x.data.pose || {}) }; for (const n of back ? ['spine', 'chest'] : [k]) delete pose[n]; x.data.pose = pose; syncObject(x); setTimeout(() => this.panelRefresh(), 400); }))));
      // the parts
      out.push(h('div', { class: 'menu-section' }, 'Parts'), row(null));
      for (const [g, ks] of groups) {
        out.push(h('div', { class: 'p3d-lab' }, g), ...ks.map(row));
        // the fingers of that hand: the Hand window (open / close, each finger, presets)
        const hs = { 'Left arm': 'L', 'Right arm': 'R' }[g];
        if (hs && e.rig === 'human' && J['index' + hs + 1]) out.push(h('div', { class: 'p3d-row p3d-prow' }, h('button', { class: 'p3d-name', onclick: () => { this.sel = id; this.joint = 'hand' + hs; this.posBack = false; this.handSide = hs; this.highlight(this.joint); this.syncGizmo(); this.redraw(1); this.handMenu(); } }, (hs === 'L' ? 'Left' : 'Right') + ' fingers…')));
      }
      out.push(h('p', { class: 'hint' }, 'Tap a part to work on it here (its rings and arrows show on the model too). Lock it and taps on the model won’t switch to anything else; dragging on the model then just turns the camera.'));
      return out;
    },
    // every figure on every 3D layer takes its pose again (after a setting that changes how poses show)
    resyncFigures() {
      for (const L of layers3D(app.doc)) { const rt = runtimes.get(L); if (!rt) continue; for (const e of rt.objs.values()) if (e.joints) syncObject(e); render3D(L, app.doc, 1).then(() => app.requestRender()).catch(() => {}); }
    },
    // a joint's move arrow: that part is pulled to a new place and the joints above it bend to
    // reach it (hands and feet use the arm / leg IK; others turn up to two joints above them)
    moveJoint(g, d) {
      const e = g.e, o = e.data, J = e.joints, name = g.joint, j = J[name]; if (!j) return;
      e.node.updateMatrixWorld(true);
      g.tgt = (g.tgt || j.getWorldPosition(new T.Vector3())).add(d);
      const changed = new Set();
      if (e.rig === 'human' && M.IK_CHAINS[name]) for (const n of M.solveIK(J, name, g.tgt)) changed.add(n);
      else {
        const byObj = new Map(Object.entries(J).map(([k, v]) => [v, k])), chain = [];
        for (let a = j.parent; a && chain.length < 2; a = a.parent) { const k = byObj.get(a); if (!k) continue; if (/^(pelvis|hips|root|_root)$/i.test(k)) break; chain.push(k); }
        for (let it = 0; it < 6; it++) for (const k of chain) {
          const a = J[k]; a.updateMatrixWorld(true);
          const pa = a.getWorldPosition(new T.Vector3()), v0 = j.getWorldPosition(new T.Vector3()).sub(pa), v1 = g.tgt.clone().sub(pa);
          if (v0.lengthSq() < 1e-10 || v1.lengthSq() < 1e-10) continue;
          const q = new T.Quaternion().setFromUnitVectors(v0.normalize(), v1.normalize());
          const pw = a.parent.getWorldQuaternion(new T.Quaternion()), aw = a.getWorldQuaternion(new T.Quaternion());
          a.quaternion.copy(pw.invert().multiply(q.multiply(aw))); a.updateMatrixWorld(true); changed.add(k);
        }
      }
      o.pose = { ...(o.pose || {}) }; for (const n of changed) o.pose[n] = J[n].quaternion.toArray();
      syncObject(e);
    },
    // another layer picked while a 3D layer showed its manipulator / selection: that layer is
    // drawn again clean (no rings and arrows left in its picture), and the selection resets
    watchLayer() {
      const L = this.layer();
      if (this.shownL && this.shownL !== L) {
        const old = this.shownL; this.shownL = null;
        this.sel = null; this.joint = null;
        const rt = runtimes.get(old);
        if (rt) { rt.gizmoTarget = null; if (rt.gizmo) rt.gizmo.visible = false; this.highlightOn(old, null); render3D(old, app.doc, 1).then(() => app.requestRender('view')).catch(() => {}); }
        this.panelRefresh();
      }
      if (L && !this.off) this.shownL = L;
    },
    highlightOn(L, j) { const keep = this.layer; this.layer = () => L; try { this.highlight(j); } finally { this.layer = keep; } },
    // where a joint's bone ends (the point that follows the pencil when it's dragged): the next
    // joint along the body (spine → chest → neck → head, shoulder → elbow → hand…), or for an
    // end joint (head, hand without fingers, toe) a point along its own axis
    // how strongly a drag turns / poses things (Settings › 3D › Sensitivity, Fine rotation)
    gain() { const g = app.settings.sens3d ?? 0.6; return g * (this.fineRot ? 0.25 : 1); },
    // posing / rings: ¾ of the pencil's movement at the default sensitivity
    pg() { return Math.min(1.25, this.gain() / 0.8); },
    // dragging a body part into a pose (Settings › 3D › Pose drag sensitivity)
    pp() { return this.pg() * (app.settings.sensPose ?? 1); },
    // a drag of doc px in screen px (so turning the model feels the same at any canvas zoom)
    scr(v) { return v * ((app.view && app.view.zoom) || 1); },
    poseTip(e, name) {
      const j = e.joints[name]; if (!j) return null;
      const kids = j.children.filter((c) => c.name && e.joints[c.name] === c);
      const prefer = ['spine', 'chest', 'neck', 'head', 'elbowL', 'elbowR', 'handL', 'handR', 'kneeL', 'kneeR', 'footL', 'footR', 'toeL', 'toeR', 'middleL1', 'middleR1'];
      const next = kids.find((c) => prefer.includes(c.name) && !/^clav/.test(c.name)) || kids.find((c) => !/^(clav|hip)/.test(c.name)) || kids[0];
      if (next) return next.getWorldPosition(new T.Vector3());
      const at = j.getWorldPosition(new T.Vector3()), q = j.getWorldQuaternion(new T.Quaternion());
      const len = 0.1 * (e.fig && e.fig.H ? e.fig.H : 1) * (e.node.scale.x || 1);
      const p = j.parent && j.parent.getWorldPosition ? j.parent.getWorldPosition(new T.Vector3()) : null;
      // continue the bone the joint hangs from (finger tips, toes), else its own up axis (head)
      const dir = p && p.distanceTo(at) > 1e-4 && !/^head|^neck/.test(name) ? at.clone().sub(p).normalize() : new T.Vector3(0, 1, 0).applyQuaternion(q);
      return at.clone().add(dir.multiplyScalar(len));
    },
    // 3D layers set to follow the perspective guide are drawn again when the guide moved
    followGuide() { for (const it of layers3D(app.doc)) if (it.scene3d && it.scene3d.followPersp) render3D(it, app.doc, 1).then(() => app.requestRender()).catch(() => {}); },
    matchPersp(quiet) {
      const L = this.layer(), d = app.doc;
      if (!d.persp) { toast('Add a perspective guide first (the perspective tool in the top bar)', 4000); return false; }
      const c = cameraFromGuide(d, L.scene3d.camera);
      if (!c) { toast(['1pt', '2pt', '3pt'].includes(d.persp.type) ? 'These vanishing points can’t come from one lens (put the canvas centre between them)' : 'Use a 1-, 2- or 3-point guide: curved, fisheye and isometric guides have no matching 3D lens', 5000); return false; }
      if (!quiet) { const b = this.snapshot(); L.scene3d.camera = c; this.commit('Match perspective', b); this.redraw(1); this.panelRefresh(); toast('Camera matched to the perspective guide'); }
      return true;
    },
    // make another 3D layer the one being edited
    activate(L) {
      const d = app.doc;
      if (d.mode === 'animate') { for (const l of layers3D(d)) l._editing = false; L._editing = !this.off; }
      else { const i = d.items.indexOf(L); if (i < 0) return; d.active = i; }
      d.last3D = L.id; this.sel = null; this.joint = null;
      app.changed('layers'); app.updateCtxBar(); this.panelRefresh();
    },
    // a tap on a model of another 3D layer: that layer becomes the one being edited, with the
    // model selected (the layer's own picture says which layer has something there)
    async tapOtherLayer(p) {
      const d = app.doc, cur = this.layer();
      const others = layers3D(d).filter((it) => it !== cur && (it.visible || d.mode === 'animate')).reverse();
      for (const L of others) {
        const x = Math.floor(p.x), y = Math.floor(p.y);
        if (x < 0 || y < 0 || x >= L.canvas.width || y >= L.canvas.height) continue;
        if (!L.canvas.getContext('2d').getImageData(x, y, 1, 1).data[3]) continue;
        if (!runtimes.get(L)) await render3D(L, d, 1);
        this.activate(L);
        // the exact point may be the outline (not pickable): look a few pixels around it
        let hit = this.pick(p);
        for (let r = 4; !hit && r <= 16; r += 4) for (const [ox, oy] of [[r, 0], [-r, 0], [0, r], [0, -r], [r, r], [-r, -r], [r, -r], [-r, r]]) { hit = this.pick({ x: p.x + ox, y: p.y + oy }); if (hit) break; }
        if (hit) { this.sel = hit.objId; this.joint = null; }
        this.highlight(null); app.updateCtxBar(); this.panelRefresh(); this.redraw(1);
        toast('Editing ' + (L.name || '3D layer'), 1500);
        return true;
      }
      return false;
    },
    // tap: select a model; tap the selected one again on a body part for that joint's rings
    // Lock (Objects list in the 3D panel): the model's id is kept in scene3d.locks, outside the
    // undo snapshots, so only tapping the lock again unlocks it
    isLocked(id, L = this.layer()) { return !!(L && L.scene3d && (L.scene3d.locks || []).includes(id)); },
    selLocked() { return !!(this.sel && this.isLocked(this.sel)); },
    toggleLock(id) {
      const L = this.layer(); if (!L || !L.scene3d) return;
      const set = new Set(L.scene3d.locks || []), o = L.scene3d.objects.find((x) => x.id === id);
      if (set.has(id)) { set.delete(id); toast('Unlocked: ' + ((o && o.name) || 'model'), 1800); }
      else { set.add(id); this.sel = id; this.joint = null; this.multi = null; this.multiOn = false; this.highlight(null); this.syncGizmo(); this.redraw(1); toast(`Locked on ${(o && o.name) || 'this model'}: the canvas only reaches it. Pick another model here in the panel, or tap the lock again to unlock`, 4000); }
      L.scene3d.locks = [...set];
      app.changed('active'); app.updateCtxBar(); this.panelRefresh();
    },
    lockHint() { const t = performance.now(); if (t - (this._lkT || 0) < 2500) return; this._lkT = t; app.showHud('🔒 Locked on this model: pick another in the 3D panel or unlock it'); },
    tapSelect(hit) {
      const rt = runtimes.get(this.layer()); this.posBack = false;
      if (this.selLocked() && (!hit || hit.objId !== this.sel)) { if (this.joint) { this.joint = null; this.highlight(null); this.syncGizmo(); this.redraw(1); app.updateCtxBar(); } return; }
      if (this.multiOn && hit) {
        // Select several: a tap adds the model, a second tap takes it out again
        const set = new Set(this.groupIds());
        if (set.has(hit.objId) && set.size > 1) { set.delete(hit.objId); if (this.sel === hit.objId) this.sel = [...set].pop(); }
        else { set.add(hit.objId); this.sel = hit.objId; }
        this.multi = set; this.joint = null;
        this.highlight(null); this.syncGizmo(); app.updateCtxBar(); this.panelRefresh(); this.redraw(1);
        return;
      }
      if (!hit) { this.multi = null; }
      if (!hit) { this.sel = null; this.joint = null; }
      else if (hit.objId === this.sel && this.selBefore === hit.objId) { const e = rt.objs.get(hit.objId); this.joint = e && e.joints && hit.joint && hit.joint !== this.jointBefore ? hit.joint : null; }
      else { this.sel = hit.objId; this.joint = null; this.multi = null; }
      this.highlight(this.joint); app.updateCtxBar(); this.panelRefresh();
    },
    // ── property panel (like Clip Studio's tool property / sub tool detail for 3D) ──
    openPanel() {
      if (isFloating('3d')) { this.panelRefresh(); return; }
      this.panelEl = h('div', { class: 'pop-body p3d' });
      const ub = (id, label, redo) => h('button', { id, class: 'small-btn u3d-btn', title: label, 'aria-label': label, onclick: () => this.model3dUndo(redo), html: redo ? ICON_REDO : ICON_UNDO });
      openFloating('3d', '3D', { width: 330, head: [ub('u3d-undo', 'Undo the last change to the models', false), ub('u3d-redo', 'Redo', true)], body: this.panelEl, onClose: () => { this.panelEl = null; } });
      this.u3dButtons();
      this.panelRefresh();
    },
    panelRefresh() {
      if (!this.panelEl) return;
      const keep = this.panelEl.scrollTop, tab0 = this.panelTab;
      this.panelEl.replaceChildren(...this.panelTabs(this.panelBuild()));
      this.panelEl.scrollTop = tab0 === this.panelTab ? keep : 0;
    },
    // the panel's sections as tabs (one page at a time instead of one long scroll)
    panelTabs(items) {
      const TAB = { Objects: 'Models', Object: 'Models', Body: 'Body', Shape: 'Shape', Position: 'Position', Pose: 'Pose', 'Light source': 'Light', Lines: 'Light', Camera: 'Camera', Lens: 'Lens' };
      const ORDER = ['Models', 'Position', 'Body', 'Shape', 'Pose', 'Light', 'Camera', 'Lens'];
      const pages = new Map();
      for (const el of items) { const t = TAB[el.dataset && el.dataset.sec] || 'Models'; if (!pages.has(t)) pages.set(t, []); pages.get(t).push(el); }
      const tabs = ORDER.filter((t) => pages.has(t));
      if (!tabs.includes(this.panelTab)) this.panelTab = tabs[0];
      const bar = h('div', { class: 'p3d-tabs', role: 'tablist' }, ...tabs.map((t) => h('button', { class: 'p3d-tab' + (t === this.panelTab ? ' on' : ''), role: 'tab', onclick: () => { this.panelTab = t; store.prefs.set('panel3dTab', t); this.panelRefresh(); } }, t)));
      const e = this.selEntry(), name = e && ['Body', 'Shape', 'Pose', 'Position'].includes(this.panelTab) ? h('div', { class: 'p3d-title' }, e.data.name || e.data.kind) : null;
      return [bar, ...(name ? [name] : []), ...pages.get(this.panelTab)];
    },
    panelBuild() {
      const L = this.layer();
      if (!L) return [h('p', { class: 'hint' }, 'Select a 3D layer to edit it.')];
      const s = L.scene3d, e = this.selEntry();
      this.panelTab ||= store.prefs.get('panel3dTab', 'Models');
      const sec = (title, ...kids) => { const d = h('div', { class: 'p3d-sec' }, h('div', { class: 'menu-section' }, title), ...kids); d.dataset.sec = title; return d; };
      const btn = (label, fn) => h('button', { class: 'lib3d-item', onclick: fn }, label);
      const grid = (...b) => h('div', { class: 'lib3d-grid' }, ...b.filter(Boolean));
      const out = [];
      // objects in the layer (adding them: the ＋ Models button above the bar)
      if (app.doc.mode === 'animate') out.push(sec('Objects', switchRow('Show in the animation (frames and export)', !!L.visible, (v) => { L.visible = v; app.changed(); app.requestRender(); this.panelRefresh(); }), switchRow('Hide from the time-lapse', !!L.private, (v) => this.setPrivate(L, v)),
        h('p', { class: 'hint' }, L.visible ? 'These models are part of every frame.' : 'Hidden: you see them only while posing with the 3D tool. Turn this on to show them on every frame.')));
      out.push(sec('Objects', ...(s.objects.length ? s.objects.map((o) => h('div', { class: 'p3d-row' + (o.id === this.sel ? ' on' : '') },
        h('button', { class: 'p3d-name', onclick: () => { this.sel = o.id; this.joint = null; this.highlight(null); this.redraw(1); app.updateCtxBar(); this.panelRefresh(); } }, o.name || o.kind),
        h('button', { class: 'p3d-lock' + (this.isLocked(o.id, L) ? ' on' : ''), title: this.isLocked(o.id, L) ? 'Locked: the canvas only reaches this model. Tap to unlock' : 'Lock: while this model is selected, taps on the canvas can\'t pick another model', 'aria-label': 'Lock', onclick: () => this.toggleLock(o.id), html: this.isLocked(o.id, L) ? LOCK_ON : LOCK_OFF }),
        h('button', { class: 'p3d-x', title: 'Delete', onclick: () => { this.sel = o.id; this.deleteSel(); this.panelRefresh(); } }, '×'))) : [h('p', { class: 'hint' }, 'Nothing here yet: tap ＋ Models above the bar.')])));
      if (e) out.push(...this.panelObject(e, sec, btn, grid));
      // light source
      const lsty = s.light.style || 'studio', dram = lsty !== 'studio';
      out.push(sec('Light source',
        h('div', { class: 'p3d-chips' }, ...LIGHT_STYLES.map(([k, label]) => h('button', { class: 'p3d-chip' + (k === lsty ? ' on' : ''), onclick: () => { this.edit('Lighting', () => { setLightStyle(s, k); }); this.panelRefresh(); } }, label))),
        h('div', { class: 'stack' }, h('label', {}, 'Light comes from'), seg([['above', 'Above'], ['below', 'Below']], lsty === 'below' || s.light.below ? 'below' : 'above', (v) => {
          this.edit('Light direction', () => { s.light.below = v === 'below'; if (v === 'above' && lsty === 'below') setLightStyle(s, 'dramatic'); }); this.panelRefresh();
        })),
        h('p', { class: 'hint' }, s.light.below || lsty === 'below' ? 'Drag the dot: the middle is light from straight below, the edge is light from the side. Bottom = from the front.' : 'Drag the dot: the middle is light from above, the edge is light from the side. Bottom = from the front.'), this.lightPad(),
        dram ? field('Rim light', { min: 0, max: 3, step: 0.05, value: s.light.rim ?? 1, fmt: (v) => v.toFixed(1), onInput: (v) => this.edit('Light', () => { s.light.rim = v; }) }) : null,
        dram ? null : switchRow('Cast shadows', !!s.light.shadows, (v) => this.edit('Shadows', () => { s.light.shadows = v; })),
        field('Strength', { min: 0, max: 6, step: 0.05, value: s.light.intensity, fmt: (v) => v.toFixed(1), onInput: (v) => this.edit('Light', () => { s.light.intensity = v; }) }),
        field('Ambient', { min: 0, max: 3, step: 0.05, value: s.light.ambient, fmt: (v) => v.toFixed(1), onInput: (v) => this.edit('Light', () => { s.light.ambient = v; }) })));
      // lines
      out.push(sec('Lines', switchRow('Outlines', s.outline, (v) => this.edit('Outlines', () => { s.outline = v; })),
        field('Line width', { min: 0.002, max: 0.03, step: 0.001, value: s.outlineWidth, fmt: (v) => v.toFixed(3), onInput: (v) => this.edit('Line width', () => { s.outlineWidth = v; }) })));
      // camera
      out.push(sec('Lens', ...this.lensControls(s).slice(1)));
      out.push(sec('Camera', grid(...CAM_ANGLES.map(([label, ...a]) => btn(label, () => this.camAngle(...a)))),
        grid(btn('Original camera', () => this.resetCamera()),
          btn('Match perspective guide', () => this.matchPersp())),
        switchRow('Follow the perspective guide', !!s.followPersp, (v) => { if (v && !this.matchPersp(true)) { this.panelRefresh(); return; } const b = this.snapshot(); s.followPersp = v; this.commit('Follow perspective', b); this.redraw(1); }),
        h('p', { class: 'hint' }, 'The 3D camera takes the lens, eye level and direction of the canvas’s 1-, 2- or 3-point perspective guide, so models sit in the same space as your drawing. With Follow on, moving the guide moves the camera.')));
      const ras = h('button', { class: 'pill primary p3d-wide', onclick: () => this.rasterize() }, 'Rasterize (make it paintable)'); ras.dataset.sec = 'Object';
      out.push(ras);
      return out;
    },
    panelObject(e, sec, btn, grid) {
      const o = e.data, human = e.rig === 'human', out = [];
      if (e.joints) out.push(sec('Position', ...this.positionTab(e, btn, grid)));
      out.push(h('div', { class: 'p3d-title' }, o.name || o.kind));
      if (o.kind === 'figure' && o.rig === 3) {
        const b = o.body, re = (fn) => this.edit('Body', fn, true);
        const sl = (label, key) => { const b0 = BASE0.has(key) || (noShrink() && MH.CAVE_IN.includes(key)); return field(label, { min: b0 ? 50 : 0, max: BIG.has(key) ? 150 : 100, step: 1, value: Math.max(b0 ? 50 : 0, Math.round((b[key] ?? 0.5) * 100)), fmt: (v) => (v === 50 ? (b0 ? 'base' : 'standard') : (v > 50 ? '+' : '−') + Math.abs(v - 50) * 2 + '%'), onInput: (v) => re(() => { b[key] = v / 100; }) }); };
        out.push(sec('Body',
          h('div', { class: 'stack' }, seg([['female', 'Female'], ['male', 'Male']], b.sex, (v) => re(() => { b.sex = v; b.height = v === 'male' ? 1.75 : 1.62; o.name = o.name.replace(/\((fe)?male\)/, '(' + v + ')'); }))),
          switchRow('Original planar model (as its author made it: no reshaping, refitted hands or pose corrections)', !!b.raw, (v) => { const bf = this.snapshot(); b.raw = v; this.rebuild(e).then(() => { this.commit(v ? 'Original model' : 'Shaped model', bf); this.redraw(1); this.panelRefresh(); }); }),
          b.raw ? h('p', { class: 'hint' }, 'The body sliders don’t act on the original model. Turn this off to shape it.') : null,
          h('div', { class: 'p3d-lab' }, 'Physique — tap or drag'), this.shapePad(o),
          field('Height', { min: 1.2, max: 2.1, step: 0.01, value: b.height, fmt: (v) => v.toFixed(2) + ' m', onInput: (v) => re(() => { b.height = v; }) }),
          switchRow('Nothing caves in (breasts, butt, chest, traps, muscles start at the model\'s shape)', noShrink(), (v) => { app.settings.bodyNoShrink = v; app.applySettings(); refreshBodies(); this.panelRefresh(); }),
          grid(btn('More…', () => this.bodyMore(o)), btn('My bodies…', () => this.libraryMenu('mybodies')), btn('Save body…', () => this.saveBody(o)), btn('Reset body', () => re(() => { Object.assign(b, MH.PLANAR_DEFAULT, { height: b.sex === 'male' ? 1.75 : 1.62 }); setTimeout(() => this.panelRefresh(), 400); })))));
        // the shape sliders on their own tab
        out.push(sec('Shape', sl('Musculature', 'muscle'), sl('Muscle definition', 'define'), sl('Shoulder width', 'shoulders'), sl('Traps', 'traps'), sl('Chest', 'chest'), sl(b.sex === 'male' ? 'Pec volume' : 'Breast volume', 'breast'), sl(b.sex === 'male' ? 'Pec size' : 'Breast size', 'breastSize'), sl('Waist', 'waist'), sl('Hips', 'hips'), sl('Butt volume', 'butt'), sl('Butt size', 'buttSize'),
          sl('Arm length', 'armLen'), sl('Wrist width', 'wrist'), sl('Leg length', 'legLen'), grid(btn('More…', () => this.bodyMore(o)))));
      }
      if (o.kind === 'figure' && o.rig === 2) {
        const b = o.body;
        const rebuildBody = (fn) => this.edit('Body', fn, true);
        out.push(sec('Body',
          h('div', { class: 'stack' }, seg([['female', 'Female'], ['male', 'Male']], b.sex, (v) => rebuildBody(() => { b.sex = v; if (v === 'male' && b.height < 1.68) b.height = 1.75; if (v === 'female' && b.height > 1.7) b.height = 1.62; }))),
          h('div', { class: 'p3d-lab' }, 'Body shape'), this.shapePad(o),
          field('Height', { min: 1.2, max: 2.1, step: 0.01, value: b.height, fmt: (v) => v.toFixed(2) + ' m', onInput: (v) => rebuildBody(() => { b.height = v; }) }),
          field('Head-to-body ratio', { min: 3, max: 9, step: 0.1, value: b.heads, fmt: (v) => v.toFixed(1) + ' heads', onInput: (v) => rebuildBody(() => { b.heads = v; }) }),
          h('div', { class: 'p3d-lab' }, 'Proportions — pick a part, then drag: across = width, up = length'), this.partsEditor(o),
          grid(btn('Body presets…', () => this.bodyPresets(o)), btn('Reset body', () => rebuildBody(() => { delete b.parts; b.muscle = 0.5; b.fat = 0.5; b.heads = b.sex === 'male' ? 7.5 : 7.2; b.height = b.sex === 'male' ? 1.75 : 1.62; }))),
          h('div', { class: 'stack' }, h('label', {}, 'Armour'), seg([['none', 'None'], ['medieval', 'Medieval'], ['scifi', 'Sci-fi']], o.outfit || 'none', (v) => rebuildBody(() => { o.outfit = v; }))),
          switchRow('Guide lines (face & body centre, eye line)', b.guides !== false, (v) => { const m = e.fig && e.fig.mesh; this.edit('Guide lines', () => { b.guides = v; if (m && m.userData.setGuides) m.userData.setGuides(v); }); })));
      }
      if (e.joints) {
        const mo = app.doc.mode === 'animate' && o.motion;
        if (mo) out.push(sec('Motion', h('p', { class: 'hint' }, `Plays “${mo.title}” on the timeline, from frame ${mo.start + 1}.`), grid(btn('Trim, speed…', () => this.motionDialog(L, o.id)), btn('Another motion…', () => this.motionLibrary()), btn('Keep this frame as a pose', () => this.endMotion(L, o.id, true))), ...(mo.duo && mo.duo.mate ? [switchRow('Move both figures together', store.prefs.get('pairMove', true), (v) => { store.prefs.set('pairMove', v); this.syncGizmo(); this.redraw(1); })] : [])));
        out.push(sec('Pose', grid(btn('Poses…', () => this.poseMenu()), btn('Save pose…', () => this.savePose()), human && btn('Hands…', () => this.handMenu()), human && btn('Mirror', () => this.mirrorPose()), human && btn('Motion library…', () => this.motionLibrary()), human && btn('BVH…', () => this.bvhMenu()), btn('Original pose', () => this.resetPose()),
            // an auto-rigged model whose facing was guessed wrong: turn it a quarter and rig it again
            o.kind === 'model' && o.autorig && btn('Fix the arms…', () => this.armFixStart(e)),
            o.kind === 'model' && o.autorig && btn('Turn ¼ to face the front', async () => { const b = this.snapshot(); o.faceTurn = (o.faceTurn || 0) % 360 + 90; delete o.armHints; /* tapped arms belong to the old facing */ /* 360: as modelled, no automatic turn */ await this.rebuild(e); this.commit('Turn to face front', b); this.redraw(1); this.panelRefresh(); })),
          human && switchRow('IK (drag a hand / foot to move the limb)', this.ik, (v) => { this.ik = v; app.updateCtxBar(); }),
          human && switchRow('Hit boxes: body parts touch, never pass through each other', app.settings.hitboxes3d !== false, (v) => { app.settings.hitboxes3d = v; store.prefs.set('settings', app.settings); MH.setHitboxes(v); this.resyncFigures(); }),
          field('Sensitivity', { min: 0.2, max: 1.5, step: 0.05, value: app.settings.sens3d ?? 0.6, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { app.settings.sens3d = v; app.applySettings(); } }),
          field('Pose drag sensitivity', { min: 0.25, max: 2, step: 0.05, value: app.settings.sensPose ?? 1, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { app.settings.sensPose = v; app.applySettings(); } }),
          switchRow('Fine rotation (¼ speed)', !!this.fineRot, (v) => { this.fineRot = v; store.prefs.set('fineRot', v); }),
          h('p', { class: 'hint' }, this.joint ? `${this.jointLabel(this.joint)}: drag it or its rings to turn it. Drag empty space to turn the camera.` : 'Drag a body part of the selected model to pose it, empty space to turn the camera. Tap a part for its rings.')));
      }
      if (human && e.fig && e.fig.jointOfBone && !e.fig.planar) {
        // a rigged model from a file: its own body reshaped (planar figures have the full Body tab)
        const shp = (label, key) => field(label, { min: 0, max: 100, step: 1, value: Math.round(((o.shape || {})[key] ?? 0.5) * 100), fmt: (v) => (v === 50 ? 'as modelled' : (v > 50 ? '+' : '−') + Math.abs(v - 50) * 2 + '%'), onInput: (v) => this.edit('Body shape', () => { (o.shape ||= {})[key] = v / 100; }) });
        out.push(sec('Shape', h('p', { class: 'hint' }, 'Reshapes this model’s own body (50 = as it was modelled). Poses keep the new shape.'),
          e.fig.headBone && field('Head size', { min: 0.6, max: 1.8, step: 0.01, value: o.headSize ?? 1, fmt: (v) => (Math.abs(v - 1) < 0.005 ? 'as modelled' : Math.round(v * 100) + '%'), onInput: (v) => this.edit('Head size', () => { o.headSize = Math.abs(v - 1) < 0.005 ? undefined : v; }) }),
          ...MODEL_SHAPE.map(([k, label]) => shp(label, k)),
          grid(btn('Reset shape', () => { const b = this.snapshot(); delete o.shape; delete o.headSize; this.commit('Reset body shape', b); this.redraw(1); this.panelRefresh(); }))));
      }
      if (o.kind === 'model' && !e.joints) {
        out.push(sec('Pose', h('p', { class: 'hint' }, o.autorig ? 'Auto-rig couldn’t fit a skeleton to this model.' : 'This model has no skeleton. If it’s one standing person (arms out or down, like a base mesh), Inkwell can fit one so it poses like the drawing figure: poses, Clip Studio poses, IK. Works best on plain bodies; capes and very wide clothes may stretch in big poses.'),
          !o.autorig && grid(btn('Make posable (auto-rig)', async () => { const b = this.snapshot(); o.autorig = true; await this.rebuild(e); const ne = this.selEntry(); this.commit('Make posable', b); this.redraw(1); this.panelRefresh(); toast(ne && ne.joints ? 'Posable — tap a body part in Pose mode, or use Poses… / Clip Studio poses…' : 'Couldn’t find a person shape in this model', 4500); }))));
      }
      const color = h('input', { type: 'color', value: o.color || '#cfcac2' });
      color.oninput = () => this.edit('Colour', () => { o.color = color.value; e.node.traverse((m) => { if (m.isMesh && !m.userData.outline && m.material && m.material.color && !m.userData.handle) m.material.color.set(color.value); }); });
      out.push(sec('Object',
        field('Size', { min: 0.05, max: 10, step: 0.01, value: o.scale, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => this.edit('Scale object', () => { o.scale = v; syncObject(e); }) }),
        // its own ink line: on / off (heavy models start without one), and how thick
        (() => { let has = false; e.node.traverse((m) => { if (m.userData.outline) has = true; }); return switchRow('Outline', has, async (v) => { const b = this.snapshot(); o.outline = v; await this.rebuild(e); this.commit(v ? 'Outline on' : 'Outline off', b); this.redraw(1); this.panelRefresh(); if (v && !L.scene3d.outline) toast('Outlines are off for the whole scene — turn them on in Scene › Lines'); }); })(),
        o.kind === 'model' && o.outline !== false && field('Outline width', { min: 0.25, max: 4, step: 0.05, value: o.outlineK ?? 1, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => this.edit('Outline width', () => { o.outlineK = v; }) }),
        (o.marks || []).length ? grid(btn('Clear drawings on it (' + o.marks.length + ')', () => { const b = this.snapshot(); o.marks = []; this.commit('Clear drawings', b); this.redraw(1); this.panelRefresh(); })) : null,
        grid(btn('Stand on floor', () => { const b = this.snapshot(); o.pos = [o.pos[0], 0, o.pos[2]]; syncObject(e); this.commit('Move object', b); this.redraw(1); }),
          btn('Reset rotation', () => { const b = this.snapshot(); o.quat = [0, 0, 0, 1]; syncObject(e); this.commit('Rotate object', b); this.redraw(1); }),
          btn('Frame in view', () => this.frameObject(o.id, o.gen)), btn('Save as my model…', () => this.savePreset(e)), !e.joints && o.kind !== 'figure' && btn(o.attach ? 'Attached…' : 'Attach to body…', () => this.holdMenu()), btn('Material…', () => this.materialDialog())),
        h('div', { class: 'toggle-row' }, h('span', {}, 'Colour'), color)));
      return out;
    },
    // Clip Studio-style part editing: choose a body part, then a pad sets its width (across) and
    // length (up). Left and right change together.
    partsEditor(o) {
      const box = h('div', { class: 'p3d-parts' });
      const chips = h('div', { class: 'p3d-chips' });
      const W = 290, Hh = 150, c = h('canvas', { class: 'p3d-pad', width: W * 2, height: Hh * 2 });
      const val = h('div', { class: 'hint p3d-partval' });
      let cur = this.partSel || 'shoulders';
      const WMIN = 0.5, WMAX = 1.8, LMIN = 0.6, LMAX = 1.6;
      const get = () => (o.body.parts && o.body.parts[cur]) || [1, 1];
      const draw = () => {
        const x = c.getContext('2d'); x.setTransform(2, 0, 0, 2, 0, 0); x.clearRect(0, 0, W, Hh);
        x.fillStyle = 'rgba(0,0,0,0.28)'; x.fillRect(0, 0, W, Hh);
        const cx = (1 - WMIN) / (WMAX - WMIN) * W, cy = (1 - (1 - LMIN) / (LMAX - LMIN)) * Hh;
        x.strokeStyle = 'rgba(255,255,255,0.18)'; x.beginPath(); x.moveTo(cx, 0); x.lineTo(cx, Hh); x.moveTo(0, cy); x.lineTo(W, cy); x.stroke();
        x.fillStyle = 'rgba(255,255,255,0.55)'; x.font = '11px system-ui';
        x.fillText('longer', 6, 13); x.fillText('shorter', 6, Hh - 6); x.textAlign = 'right'; x.fillText('wider', W - 6, cy - 5); x.textAlign = 'left'; x.fillText('narrower', 6, cy - 5);
        const [w, l] = get(), px = (w - WMIN) / (WMAX - WMIN) * W, py = (1 - (l - LMIN) / (LMAX - LMIN)) * Hh;
        x.fillStyle = '#2f7dff'; x.strokeStyle = '#fff'; x.lineWidth = 2; x.beginPath(); x.arc(px, py, 8, 0, Math.PI * 2); x.fill(); x.stroke();
        val.textContent = `${MH.BODY_PARTS.find((p) => p[0] === cur)[1]}: width ${Math.round(w * 100)}% · length ${Math.round(l * 100)}%`;
      };
      const drawChips = () => {
        chips.innerHTML = '';
        for (const [k, label] of MH.BODY_PARTS) {
          const v = o.body.parts && o.body.parts[k], changed = v && (v[0] !== 1 || v[1] !== 1);
          chips.append(h('button', { class: (k === cur ? 'on' : '') + (changed ? ' changed' : ''), onclick: () => { cur = this.partSel = k; drawChips(); draw(); } }, label));
        }
      };
      const setPart = (w, l) => {
        this.edit('Body proportions', () => {
          const parts = o.body.parts = { ...(o.body.parts || {}) };
          if (Math.abs(w - 1) < 0.02 && Math.abs(l - 1) < 0.02) delete parts[cur]; else parts[cur] = [+w.toFixed(3), +l.toFixed(3)];
          if (!Object.keys(parts).length) delete o.body.parts;
        }, true);
        draw(); drawChips();
      };
      const set = (ev) => {
        const r = c.getBoundingClientRect();
        let w = WMIN + clamp((ev.clientX - r.left) / r.width, 0, 1) * (WMAX - WMIN), l = LMIN + clamp(1 - (ev.clientY - r.top) / r.height, 0, 1) * (LMAX - LMIN);
        if (Math.abs(w - 1) < 0.04) w = 1; if (Math.abs(l - 1) < 0.04) l = 1; // snap back to normal
        setPart(w, l);
      };
      padInput(c, set);
      c.addEventListener('dblclick', () => setPart(1, 1));
      box.append(chips, c, h('div', { class: 'p3d-partrow' }, val, h('button', { class: 'pill', onclick: () => setPart(1, 1) }, 'Reset part')));
      drawChips(); draw();
      return box;
    },
    // body shape presets: built-in types plus your own saved shapes (like registering a body as a material)
    bodyPresets(o) {
      const BUILTIN = [
        ['Chibi', { heads: 3.2, parts: { head: [1.05, 1], neck: [0.9, 0.6], upperArms: [0.95, 0.75], forearms: [0.95, 0.75], thighs: [1.05, 0.7], calves: [1.05, 0.7], hands: [1.1, 0.9], feet: [1.1, 0.9] }, muscle: 0.4, fat: 0.6 }],
        ['Child', { heads: 5.2, height: 1.25, parts: { shoulders: [0.95, 0.85], hips: [0.92, 1] }, muscle: 0.35, fat: 0.55 }],
        ['Fashion model', { heads: 8.5, parts: { thighs: [0.92, 1.1], calves: [0.92, 1.12], waist: [0.85, 1.05], neck: [0.9, 1.15] }, muscle: 0.4, fat: 0.25 }],
        ['Heroic', { heads: 8.2, parts: { shoulders: [1.1, 1.25], chest: [1.15, 1], waist: [0.9, 1], upperArms: [1.2, 1], forearms: [1.15, 1], thighs: [1.1, 1.05], neck: [1.25, 1] }, muscle: 0.95, fat: 0.35 }],
        ['Stocky', { heads: 6.4, parts: { shoulders: [1.15, 1.1], chest: [1.15, 1], waist: [1.15, 1], hips: [1.1, 1], thighs: [1.15, 0.9], calves: [1.1, 0.9] }, muscle: 0.6, fat: 0.75 }],
        ['Curvy', { parts: { hips: [1.2, 1], thighs: [1.12, 1], waist: [0.88, 1], chest: [1.08, 1] }, muscle: 0.4, fat: 0.6 }],
      ];
      const mine = store.prefs.get('bodyPresets', []);
      const apply = (p) => this.edit('Body preset', () => { const b = o.body; Object.assign(b, { muscle: 0.5, fat: 0.5 }, JSON.parse(JSON.stringify(p))); if (!p.parts) delete b.parts; b.build = b.muscle; }, true);
      const body = h('div', {}, h('div', { class: 'menu-section' }, 'Body types'),
        h('div', { class: 'p3d-chips' }, ...BUILTIN.map(([n, p]) => h('button', { onclick: () => { apply(p); dlg.close(); } }, n))));
      importedCsp('cspbody').then((list) => {
        const sec = h('div', {}, h('div', { class: 'menu-section' }, 'From Clip Studio'));
        const chips = h('div', { class: 'p3d-chips' }, ...list.map((r) => h('button', { onclick: () => { this.edit('Clip Studio body type', () => { Object.assign(o.body, M.bodyFromCSP(r.data, o.body)); o.body.build = o.body.muscle; }, true); dlg.close(); toast('Body type “' + r.name + '” applied'); } }, r.name)),
          h('button', { onclick: async () => { dlg.close(); await this.importCsp(); this.bodyPresets(o); } }, '＋ Import .bodyproportion / Material zip…'));
        sec.append(chips); body.insertBefore(sec, body.children[2] || null);
      });
      if (mine.length) body.append(h('div', { class: 'menu-section' }, 'Saved'), h('div', { class: 'p3d-chips' }, ...mine.map((m, i) => {
        const bt = h('button', { onclick: () => { apply(m.body); dlg.close(); } }, m.name);
        let t; bt.addEventListener('pointerdown', () => { t = setTimeout(() => { t = null; mine.splice(i, 1); store.prefs.set('bodyPresets', mine); dlg.close(); toast('Removed ' + m.name); }, 700); });
        bt.addEventListener('pointerup', () => clearTimeout(t)); bt.addEventListener('pointerleave', () => clearTimeout(t));
        return bt;
      })), h('p', { class: 'hint' }, 'Hold a saved shape to delete it.'));
      const dlg = dialog({ title: 'Body presets', body, actions: [
        { label: 'Save this body…', onClick: async () => {
          const name = await promptDialog('Name for this body shape', 'My body'); if (!name) return;
          const b = o.body, keep = { sex: b.sex, height: b.height, heads: b.heads, muscle: b.muscle, fat: b.fat, parts: b.parts ? { ...b.parts } : undefined };
          store.prefs.set('bodyPresets', [...store.prefs.get('bodyPresets', []), { name, body: keep }]); toast('Saved "' + name + '"');
        } },
        { label: 'Close', primary: true },
      ] });
    },
    // Clip Studio's body-shape pad: across = body fat (lean → heavy), up = musculature
    // every body setting of a planar figure, grouped (the panel shows the main ones)
    // body shapes you made: saved by name (they travel with backups), put back on any planar figure
    async saveBody(o) {
      const name = await promptDialog('Name for this body', (o.body.sex === 'male' ? 'Male' : 'Female') + ' body ' + (store.prefs.get('savedBodies', []).length + 1));
      if (!name) return;
      let marks = null;
      if ((o.marks || []).length) { const keepMarks = await askDrawings(o.marks.length); if (keepMarks === null) return; if (keepMarks) marks = JSON.parse(JSON.stringify(o.marks)); }
      const list = store.prefs.get('savedBodies', []).filter((x) => x.name !== name);
      list.push({ name, body: JSON.parse(JSON.stringify(o.body)), color: o.color || null, ...(marks ? { marks } : {}), at: Date.now() });
      store.prefs.set('savedBodies', list); toast('Saved “' + name + '” — it\'s in ＋ Models › My bodies');
    },
    bodyMore(o) {
      // the figure is looked up again on every change: after an undo (or another figure picked and
      // this one picked again) the window still changes the figure on the canvas
      const id = o.id, L0 = this.layer(), live = () => { const rt = runtimes.get(L0), x = rt && rt.objs.get(id); return x ? x.data : o; };
      const b = o.body, re = (fn) => { const cur = live(); if (this.sel !== id) { this.sel = id; app.updateCtxBar(); } this.edit('Body', () => fn(cur.body || (cur.body = {})), true); };
      const sl = (label, key) => { const b0 = BASE0.has(key) || (noShrink() && MH.CAVE_IN.includes(key)); return field(label, { min: b0 ? 50 : 0, max: BIG.has(key) ? 150 : 100, step: 1, value: Math.max(b0 ? 50 : 0, Math.round((b[key] ?? 0.5) * 100)), fmt: (v) => (v === 50 ? (b0 ? 'base' : 'standard') : (v > 50 ? '+' : '−') + Math.abs(v - 50) * 2 + '%'), onInput: (v) => re((bb) => { bb[key] = v / 100; }) }); };
      const group = (t, ...kids) => { const g = h('div', { class: 'p3d-page' }, ...kids); g.dataset.tab = t; return g; };
      const body = h('div', { class: 'p3d' },
        group('Build', sl('Musculature', 'muscle'), sl('Muscle definition', 'define'), sl('Body fat', 'fat')),
        group('Torso', sl('Shoulder width', 'shoulders'), sl('Traps', 'traps'), sl('Chest', 'chest'), sl(b.sex === 'male' ? 'Pec volume' : 'Breast volume', 'breast'), sl(b.sex === 'male' ? 'Pec size' : 'Breast size', 'breastSize'), sl('Waist', 'waist'), sl('Hips', 'hips'), sl('Butt volume', 'butt'), sl('Butt size', 'buttSize')),
        group('Head & neck', sl('Head size', 'head'), sl('Neck', 'neck')),
        group('Arms', sl('Arm length', 'armLen'), sl('Upper arms', 'arms'), sl('Forearms', 'forearms'), sl('Wrist width', 'wrist'), sl('Hands', 'hands')),
        group('Legs', sl('Leg length', 'legLen'), sl('Thighs', 'thighs'), sl('Lower legs', 'calves'), sl('Feet', 'feet')));
      // a side window instead of a dialog over the middle: the canvas slides left so the figure
      // sits in the free space and every change can be watched; it slides back on close
      // one group at a time, picked from tabs
      const pages = [...body.children], tabT = this.bodyTab && pages.some((g) => g.dataset.tab === this.bodyTab) ? this.bodyTab : pages[0].dataset.tab;
      const bar = h('div', { class: 'p3d-tabs' });
      const show = (t) => { this.bodyTab = t; for (const g of pages) g.hidden = g.dataset.tab !== t; for (const x of bar.children) x.classList.toggle('on', x.textContent === t); const sc = body.closest('.pop-body'); if (sc) sc.scrollTop = 0; };
      for (const g of pages) bar.append(h('button', { class: 'p3d-tab', onclick: () => show(g.dataset.tab) }, g.dataset.tab));
      body.prepend(bar); show(tabT);
      if (isFloating('3dbody')) closeFloat('3dbody');
      const v0 = { ...app.view };
      openFloating('3dbody', 'Body — all settings', { width: 330, body: h('div', { class: 'pop-body p3d' }, body), onClose: () => { this.panelRefresh(); this.slideView(v0); } });
      requestAnimationFrame(() => this.figureAside());
    },
    // slide the canvas so the selected model is centred in the space left of the side windows
    figureAside() {
      const e = this.selEntry(), L = this.layer(), rt = L && runtimes.get(L); if (!e || !rt) return;
      const wins = [...document.querySelectorAll('.float-win')].map((w) => w.getBoundingClientRect()).filter((r) => r.width && r.left > innerWidth * 0.3);
      if (!wins.length) return;
      const free = Math.min(...wins.map((r) => r.left)), cr = app.canvas.getBoundingClientRect();
      const c = projOut(rt, new T.Box3().setFromObject(e.node).getCenter(new T.Vector3()));
      const sc = app.docToScreen((c.x + 1) / 2 * app.doc.width, (1 - c.y) / 2 * app.doc.height);
      const x = cr.left + sc.x, side = document.body.classList.contains('right-handed') ? 0 : 70;
      const target = side + (free - side) / 2;
      if (Math.abs(target - x) < 8) return;
      this.slideView({ ...app.view, x: app.view.x + (target - x) });
    },
    slideView(to) {
      const from = { ...app.view }, t0 = performance.now(), ease = (t) => 1 - Math.pow(1 - t, 3);
      cancelAnimationFrame(this.slideRaf);
      const step = (now) => {
        const t = Math.min(1, (now - t0) / 260), k = ease(t);
        app.view = { ...app.view, x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
        app.requestRender('view');
        if (t < 1) this.slideRaf = requestAnimationFrame(step);
      };
      this.slideRaf = requestAnimationFrame(step);
    },
    shapePad(o) {
      const W = 290, Hh = 150, c = h('canvas', { class: 'p3d-pad', width: W * 2, height: Hh * 2 });
      const { muscle, fat } = MH.bodyShape(o.body);
      let st = { muscle, fat };
      const draw = () => {
        const x = c.getContext('2d'); x.setTransform(2, 0, 0, 2, 0, 0); x.clearRect(0, 0, W, Hh);
        x.fillStyle = 'rgba(0,0,0,0.28)'; x.fillRect(0, 0, W, Hh);
        x.strokeStyle = 'rgba(255,255,255,0.12)'; for (let k = 1; k < 4; k++) { x.beginPath(); x.moveTo(W * k / 4, 0); x.lineTo(W * k / 4, Hh); x.moveTo(0, Hh * k / 4); x.lineTo(W, Hh * k / 4); x.stroke(); }
        // little figures show what each side of the pad means (up = muscular, right = heavy)
        const icon = (cx, cy, mu, ft) => {
          const hh = 34, sh = 5 + 5 * mu + 2 * ft, wa = 3 + 6 * ft + 1.5 * mu, hp = 4.5 + 4 * ft, lg = 2 + 1.6 * ft + 1.2 * mu, ar = 1.4 + 1.6 * mu + 1 * ft, top = cy - hh / 2;
          x.fillStyle = 'rgba(255,255,255,0.5)';
          x.beginPath(); x.arc(cx, top + 3.4, 3.4, 0, Math.PI * 2); x.fill();
          x.beginPath(); x.moveTo(cx - sh, top + 8); x.lineTo(cx + sh, top + 8); x.lineTo(cx + wa, top + 15); x.lineTo(cx + hp, top + 20); x.lineTo(cx - hp, top + 20); x.lineTo(cx - wa, top + 15); x.closePath(); x.fill();
          for (const d of [-1, 1]) { x.fillRect(cx + d * (hp - lg) - lg, top + 20, lg * 2, 14); x.save(); x.translate(cx + d * (sh + ar * 0.6), top + 8.5); x.rotate(d * -0.12); x.fillRect(-ar, 0, ar * 2, 12); x.restore(); }
        };
        for (const [u, w] of [[0.1, 0.12], [0.5, 0.12], [0.9, 0.12], [0.1, 0.88], [0.5, 0.88], [0.9, 0.88]]) icon(u * W, w * Hh + (w < 0.5 ? 8 : -8), 1 - w, u);
        x.fillStyle = 'rgba(255,255,255,0.55)'; x.font = '10px system-ui';
        x.textAlign = 'center'; x.fillText('muscular', W / 2, Hh / 2 - 14); x.fillText('soft', W / 2, Hh / 2 + 22); x.textAlign = 'right'; x.fillText('heavy', W - 6, Hh / 2 + 4); x.textAlign = 'left'; x.fillText('lean', 6, Hh / 2 + 4);
        const px = st.fat * W, py = (1 - st.muscle) * Hh;
        x.fillStyle = '#2f7dff'; x.strokeStyle = '#fff'; x.lineWidth = 2; x.beginPath(); x.arc(px, py, 8, 0, Math.PI * 2); x.fill(); x.stroke();
      };
      const set = (ev) => {
        const r = c.getBoundingClientRect();
        st = { fat: clamp((ev.clientX - r.left) / r.width, 0, 1), muscle: clamp(1 - (ev.clientY - r.top) / r.height, 0, 1) };
        draw();
        this.edit('Body shape', () => { o.body.muscle = +st.muscle.toFixed(3); o.body.fat = +st.fat.toFixed(3); o.body.build = o.body.muscle; }, true);
      };
      padInput(c, set);
      draw();
      return c;
    },
    // light direction: seen from above, the figure facing down the pad
    lightPad() {
      const S = 150, R = S / 2 - 10, c = h('canvas', { class: 'p3d-pad p3d-light', width: S * 2, height: S * 2 }), sc = this.layer().scene3d;
      const draw = () => {
        const x = c.getContext('2d'); x.setTransform(2, 0, 0, 2, 0, 0); x.clearRect(0, 0, S, S);
        const g = x.createRadialGradient(S / 2, S / 2, 4, S / 2, S / 2, R); g.addColorStop(0, '#5a5a62'); g.addColorStop(1, '#202024');
        x.fillStyle = g; x.beginPath(); x.arc(S / 2, S / 2, R, 0, Math.PI * 2); x.fill();
        x.fillStyle = 'rgba(255,255,255,0.5)'; x.font = '10px system-ui'; x.textAlign = 'center'; x.fillText('front', S / 2, S - 2); x.fillText('back', S / 2, 9);
        const az = sc.light.az * Math.PI / 180, r = (1 - sc.light.el / 90) * R, under = sc.light.below || sc.light.style === 'below';
        if (under) { x.fillStyle = 'rgba(255,255,255,0.55)'; x.fillText('below', S / 2, S / 2 + 3); }
        x.fillStyle = under ? '#7fb2ff' : '#ffd34d'; x.strokeStyle = '#fff'; x.lineWidth = 2; x.beginPath(); x.arc(S / 2 + Math.sin(az) * r, S / 2 + Math.cos(az) * r, 8, 0, Math.PI * 2); x.fill(); x.stroke();
      };
      const set = (ev) => {
        const b = c.getBoundingClientRect(), dx = (ev.clientX - b.left) / b.width * S - S / 2, dy = (ev.clientY - b.top) / b.height * S - S / 2;
        const r = Math.min(1, Math.hypot(dx, dy) / R);
        this.edit('Light', () => { sc.light.az = Math.round(Math.atan2(dx, dy) * 180 / Math.PI); sc.light.el = Math.round((1 - r) * 90); });
        draw();
      };
      padInput(c, set);
      draw();
      return c;
    },
    dynAngle(name) {
      const P = DYN_SET[name]; if (!P) return;
      const L = this.layer(), s = L.scene3d, b = this.snapshot();
      if (P.level) {
        // a level camera (no tilt up or down) whose picture is shifted to keep the subject framed
        const t = new T.Vector3(...s.camera.target), p = new T.Vector3(...s.camera.pos), d = Math.max(0.3, Math.hypot(p.x - t.x, p.z - t.z));
        const tanH = Math.tan(((s.camera.fov || 35) * Math.PI / 180) / 2);
        // a camera far above or below comes to within a shift of half the picture of the subject
        const cy = t.y + Math.max(-0.6 * d * tanH, Math.min(0.6 * d * tanH, p.y - t.y)), shift = (t.y - cy) / (d * tanH);
        s.camera = { ...s.camera, pos: [p.x, cy, p.z], target: [t.x, cy, t.z], roll: 0, fish: 0, ortho: false, shift: +shift.toFixed(3) };
        this.commit('Two-point camera', b); this.redraw(1); this.panelRefresh(); return;
      }
      const e = this.poseTarget(); let at = e ? gizmoCenter(e, null) : new T.Vector3(...s.camera.target);
      // aimed at the middle of the whole model (not its hips), sized to fit it
      let size = 1.7; if (e) { const bx = new T.Box3().setFromObject(e.node); if (!bx.isEmpty()) { size = Math.max(0.3, bx.getSize(new T.Vector3()).length() * 0.75); at = bx.getCenter(new T.Vector3()); } }
      // distance that fits the model at this lens, times the preset's closeness
      const dist = (size / 2 / Math.tan((P.fov * Math.PI / 180) / 2)) * 1.15 * P.dk;
      const dir = new T.Vector3(...P.dir).normalize();
      // the presets are written for a camera in front (+Z) of the model: turned to wherever you are looking from
      // (relative to the model's own front, so the same preset always frames it the same way)
      let yaw;
      if (e) { const fw = new T.Vector3(0, 0, 1).applyQuaternion(e.node.getWorldQuaternion(new T.Quaternion())); yaw = Math.atan2(fw.x, fw.z); }
      else { const c0 = new T.Vector3(...s.camera.pos).sub(at); yaw = Math.atan2(c0.x, c0.z); }
      dir.applyAxisAngle(new T.Vector3(0, 1, 0), yaw);
      const tgt = at.clone().add(new T.Vector3(0, (P.dy || 0) * size, 0));
      if (P.side) tgt.add(new T.Vector3(1, 0, 0).applyAxisAngle(new T.Vector3(0, 1, 0), yaw).multiplyScalar(-P.side * size * 0.3));
      s.camera = { ...s.camera, pos: tgt.clone().add(dir.multiplyScalar(dist)).toArray(), target: tgt.toArray(), fov: P.fov, fish: P.fish || 0, roll: P.roll || 0, shift: 0, ortho: false, lensSet: true };
      this.commit(name + ' camera', b); this.redraw(1); this.panelRefresh();
    },
    camAngle(dirv, fov, dk = 1, dy = 0) {
      const L = this.layer(), s = L.scene3d, e = this.poseTarget();
      const at = e ? gizmoCenter(e, null) : new T.Vector3(...s.camera.target);
      const dist = Math.max(1.2, new T.Vector3(...s.camera.pos).distanceTo(new T.Vector3(...s.camera.target)));
      const b = this.snapshot(), d = new T.Vector3(...dirv).normalize().multiplyScalar(dist * dk);
      s.camera = { ...s.camera, pos: at.clone().add(d).toArray(), target: [at.x, at.y + dy, at.z], fov: s.camera.lensSet ? s.camera.fov : fov };
      this.commit('Camera angle', b); this.redraw(1);
    },
    // a point under the pencil on a model: which model, mesh, triangle and where on it
    // Fix the arms: the user taps each elbow and wrist on the model (auto-rigged models), and the
    // skeleton is fitted again with its arms there (for hair or a cape that looked like arms)
    armFixStart(e) {
      if (!e || !e.node.getObjectByName('autorig')) { toast('Only for models made posable by the app'); return; }
      this.armFix = { e, step: 0, pts: {}, pose: e.data.pose, before: this.snapshot() };
      e.data.pose = {}; this.redraw(1); // tapped on the model as it was made
      closeFloat('3d'); app.updateCtxBar();
      toast(ARM_STEPS[0][1], 4000);
    },
    armFixTap(hit) {
      const f = this.armFix; if (!f) return;
      const key = ARM_STEPS[f.step][0];
      if (hit) {
        const holder = f.e.node.getObjectByName('autorig'), rt = runtimes.get(this.layer());
        // the joint is inside the limb: a little way in from the surface that was tapped
        const box = new T.Box3().setFromObject(f.e.node), hgt = box.max.y - box.min.y || 1;
        const dir = hit.point.clone().sub(rt.camera.position).normalize();
        const pt = hit.point.clone().addScaledVector(dir, hgt * 0.025);
        f.pts[key] = holder.worldToLocal(pt).toArray().map((v) => +v.toFixed(4));
      }
      f.step++;
      if (f.step < ARM_STEPS.length) { app.updateCtxBar(); toast(ARM_STEPS[f.step][1], 4000); return; }
      this.armFixEnd(true);
    },
    async armFixEnd(apply) {
      const f = this.armFix; if (!f) return;
      this.armFix = null; f.e.data.pose = f.pose;
      if (apply && Object.keys(f.pts).length) {
        f.e.data.armHints = { ...(f.e.data.armHints || {}), ...f.pts };
        await this.rebuild(f.e); this.commit('Fix the arms', f.before); toast('Arms fitted again', 2500);
      } else this.redraw(1);
      app.updateCtxBar(); this.openPanel();
    },
    pickSurface(p) {
      const L = this.layer(), rt = runtimes.get(L); if (!rt) return null;
      rt.scene.traverse((o) => { if (o.isSkinnedMesh && !o.userData.outline) { o.boundingSphere = null; o.boundingBox = null; } });
      const shown = (o) => { for (let x = o; x; x = x.parent) if (!x.visible) return false; return true; };
      const hit = this.rayAt(p, rt.camera).intersectObjects(rt.scene.children, true).find((i) => !i.object.userData.outline && !i.object.userData.handle && !i.object.userData.overlay && i.object.userData.objId != null && shown(i.object));
      if (!hit || hit.faceIndex == null) return null;
      const e = rt.objs.get(hit.object.userData.objId); if (!e) return null;
      const mi = markMeshes(e).indexOf(hit.object); if (mi < 0) return null;
      const bc = hit.barycoord || new T.Vector3(1, 0, 0);
      return { e, mi, f: hit.faceIndex, u: +bc.y.toFixed(4), v: +bc.z.toFixed(4), point: hit.point, dist: hit.distance };
    },
    drawAt(p) {
      const d = this.drawing, h2 = this.pickSurface(p), rt = runtimes.get(this.layer());
      if (this.drawErase) {
        // the eraser takes away whole lines it touches (like a vector eraser)
        if (!h2) return;
        const o = h2.e.data; if (!o.marks || !o.marks.length) return;
        const meshes = markMeshes(h2.e), r = this.markWidthAt(h2.dist) * 4, before = o.marks.length;
        o.marks = o.marks.filter((mk) => !mk.p.some(([mi, f, u, v]) => { const sp = meshes[mi] && surfPoint(meshes[mi], f, u, v); return sp && sp.p.distanceTo(h2.point) < r; }));
        if (o.marks.length !== before) this.redraw(this.previewScale());
        return;
      }
      // off the model (or onto another one): the line ends, a new one starts where it comes back
      if (!h2 || (d.objId && d.objId !== h2.e.data.id)) { d.mark = null; return; }
      if (d.mark && d.last && Math.hypot(p.x - d.last.x, p.y - d.last.y) < 2 / ((app.view && app.view.zoom) || 1)) return;
      const o = h2.e.data;
      if (!d.mark) { d.objId = o.id; d.mark = { c: app.color || '#111111', w: this.markWidthAt(h2.dist) / h2.e.node.getWorldScale(new T.Vector3()).x, p: [] }; o.marks = [...(o.marks || []), d.mark]; }
      // the pencil's pressure sets the width along the line (a light touch: about a third)
      const k = p.type === 'pen' && p.pressure > 0 ? +(0.3 + 0.7 * Math.min(1, p.pressure)).toFixed(2) : 1;
      d.mark.p.push(k === 1 ? [h2.mi, h2.f, h2.u, h2.v] : [h2.mi, h2.f, h2.u, h2.v, k]); d.last = { x: p.x, y: p.y };
      if (d.mark.p.length > 1) this.redraw(this.previewScale());
    },
    // the line width in the world at that distance, for this.markPx pixels on the canvas
    markWidthAt(dist) {
      const rt = runtimes.get(this.layer()), cam = rt.camera, px = this.markPx || store.prefs.get('markPx', 3);
      return (2 * Math.tan(((cam.fov || 35) * Math.PI / 180) / 2) * dist / app.doc.height) * px;
    },
    bar() {
      const L = this.layer();
      if (!L) { this.showModelsButton(false); return [h('span', { class: 'three-hint' }, 'Select a 3D layer to edit it')]; }
      const cb = (label, fn, on, cls = '') => h('button', { class: 'cb-btn' + (on ? ' on' : '') + (cls ? ' ' + cls : ''), onclick: fn }, label);
      const sep = () => h('span', { class: 'cb-sep' });
      const setMode = (m) => { this.mode = m; if (m !== 'pose' && m !== 'object') { this.joint = null; this.highlight(null); } this.redraw(1); app.updateCtxBar(); };
      this.showModelsButton(true);
      // short enough to fit without scrolling: adding models lives in the ＋ Models pop-up above the
      // bar, everything about the selected model in the 3D panel
      // one everyday mode: drag a body part to pose it, a model's rings / arrows to move it, empty
      // space to turn the camera (fingers or pencil, Settings › 3D). The rest sits under ⋯
      if (this.mode === 'pose') this.mode = 'object';
      const rt = runtimes.get(L), posable = rt && [...rt.objs.values()].some((x) => x.joints);
      const items = [];
      if (this.armFix) {
        const step = ARM_STEPS[this.armFix.step];
        return [h('span', { class: 'cb-label' }, step ? step[1] : ''), cb('Skip', () => this.armFixTap(null)), cb('Cancel', () => this.armFixEnd(false))];
      }
      if (this.drawOn) {
        // drawing on the models: pencil draws on the surface, fingers turn the camera
        const px = this.markPx || store.prefs.get('markPx', 3);
        const w = h('input', { type: 'range', min: 1, max: 20, step: 1, value: String(px), class: 'cb-range', 'data-nostep': '' });
        w.oninput = () => { this.markPx = +w.value; store.prefs.set('markPx', this.markPx); };
        return [cb('✏️ Drawing on model', () => { this.drawOn = false; app.updateCtxBar(); }, true), cb('Draw', () => { this.drawErase = false; app.updateCtxBar(); }, !this.drawErase), cb('Erase', () => { this.drawErase = true; app.updateCtxBar(); }, !!this.drawErase), h('span', { class: 'cb-label' }, 'Width'), w, cb('Done', () => { this.drawOn = false; app.updateCtxBar(); }, false, 'primary')];
      }
      // a body part is picked: one tap back to the whole model (its arrows then move all of it)
      const nSel = this.groupIds().length;
      if (this.sel) {
        const tg = (key, label) => cb(label, () => { store.prefs.set(key, !store.prefs.get(key, true)); this.syncGizmo(); this.redraw(1); app.updateCtxBar(); }, store.prefs.get(key, true));
        items.push(tg('gzRings', 'Rings'), tg('gzArrows', 'Arrows'), Object.assign(tg('orbitSel', 'Orbit on it'), { title: 'Turn the camera round the selected model' }));
      }
      items.push(cb(this.multiOn ? `Select several (${nSel})` : 'Select more', () => { this.multiOn = !this.multiOn; if (!this.multiOn && this.multi) { this.multi = null; this.syncGizmo(); this.redraw(1); } else { this.joint = null; this.highlight(null); this.redraw(1); toast('Tap models to add them (tap again to take one out). The arrows, rings and scale then move them together', 3500); } app.updateCtxBar(); }, this.multiOn));
      if (this.sel && this.joint) items.push(cb('Whole model', () => { this.joint = null; this.highlight(null); this.redraw(1); app.updateCtxBar(); this.panelRefresh && this.panelRefresh(); }));
      if (posable) items.push(cb('Poses', () => this.poseMenu()), Object.assign(cb('Motions', () => { const e = this.poseTarget(); if (e && e.rig === 'human') this.motionLibrary(); else this.addMotion(); }), { title: 'Moving poses: the motion library' }), Object.assign(cb('↺ Pose', () => this.resetPose()), { title: 'Back to the original pose' }));
      items.push(cb('Draw', () => { this.drawOn = true; this.drawErase = false; toast('Draw on the model with the pencil: the lines stay on it when it turns or moves. Fingers turn the camera.', 3500); app.updateCtxBar(); }),
        cb('Camera', () => this.cameraMenu()), Object.assign(cb('↺ Camera', () => this.resetCamera()), { title: 'Back to the original camera position' }), cb('Panel', () => (isFloating('3d') ? closeFloat('3d') : this.openPanel()), isFloating('3d')),
        cb('⋯', (ev) => this.modesMenu(ev.currentTarget, setMode)));
      return items;
    },
    // a pop-up that opens upwards from a button at the bottom of the screen
    popAbove(anchor, opts) {
      const pop = openPopover(anchor, opts);
      if (!pop) return null;
      const r = anchor.getBoundingClientRect(), el = pop.el;
      el.querySelector('.pop-arrow')?.remove();
      el.style.maxHeight = Math.max(200, r.top - 20) + 'px';
      el.style.top = Math.max(8, r.top - el.offsetHeight - 10) + 'px';
      return pop;
    },
    // the 3D modes as little tabs clinging to the size / opacity sidebar; the one in use is lit
    // in the accent colour. Tap the lit one again to go back to Normal.
    modeTabs(on) {
      let el = document.getElementById('tabs3d');
      if (!on) { if (el) el.hidden = true; return; }
      const sb = document.getElementById('sidebar'); if (!sb) return;
      if (!el) { el = h('div', { id: 'tabs3d' }); sb.append(el); }
      el.hidden = false; el.textContent = '';
      const I = (d) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
      const TABS = [
        ['object', 'Normal — drag a part to pose, empty space to turn the camera', I('<circle cx="12" cy="4.5" r="2.3"/><path d="M12 7.5v7M6.5 10.5l5.5-1 5.5 1M8.5 21l3.5-6.5 3.5 6.5"/>')],
        ['orbit', 'Orbit camera', I('<path d="M19.5 13A7.5 7.5 0 1 1 16 5.6"/><path d="M16.5 2v4h4"/>')],
        ['pan', 'Pan camera', I('<path d="M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>')],
        ['zoom', 'Zoom camera', I('<circle cx="10" cy="10" r="6"/><path d="M14.5 14.5 21 21M10 7.5v5M7.5 10h5"/>')],
        ['move', 'Move model', I('<rect x="8" y="8" width="8" height="8" rx="1"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>')],
        ['rotate', 'Rotate model', I('<path d="M4.5 12a7.5 7.5 0 0 1 13.4-4.6"/><path d="M18.5 3v4.5H14"/><path d="M19.5 12a7.5 7.5 0 0 1-13.4 4.6"/><path d="M5.5 21v-4.5H10"/>')],
        ['scale', 'Scale model', I('<rect x="3" y="11" width="10" height="10" rx="1"/><path d="M14 3h7v7M21 3l-8 8"/>')],
      ];
      for (const [m, label, svg] of TABS) {
        const b = h('button', { class: 'tab3d' + (this.mode === m ? ' on' : ''), title: label, 'aria-label': label, html: svg, onclick: () => {
          const next = this.mode === m && m !== 'object' ? 'object' : m;
          this.mode = next; if (next !== 'object') { this.joint = null; this.highlight(null); }
          this.redraw(1); app.updateCtxBar(); toast(TABS.find((t) => t[0] === next)[1].split(' — ')[0], 900);
        } });
        el.append(b);
      }
      // one evenly spaced group; the gap between the 3rd and 4th tab sits level with the eyedropper
      const place = () => {
        const mk = document.getElementById('btn-modify'), t = el.children;
        if (!mk || t.length < 4 || el.hidden) return;
        const sr = sb.getBoundingClientRect(), mr = mk.getBoundingClientRect();
        if (!mr.height) return;
        const gap = (t[2].offsetTop + t[2].offsetHeight + t[3].offsetTop) / 2;
        el.style.transform = 'none'; el.style.top = Math.round(mr.top + mr.height / 2 - sr.top - gap) + 'px';
      };
      requestAnimationFrame(place);
      if (!this._tabsResize) { this._tabsResize = true; addEventListener('resize', () => { const e2 = document.getElementById('tabs3d'); if (e2 && !e2.hidden) this.modeTabs(true); }); }
    },
    showModelsButton(on) {
      this.modeTabs(on);
      let b = document.getElementById('btn-3d-models');
      if (!b && on) {
        b = h('button', { id: 'btn-3d-models', class: 'glass', onclick: () => this.modelsMenu(b) }, '＋ Models');
        document.getElementById('overlay-ui').append(b);
      }
      if (b) b.hidden = !on;
      // the bar can have a second row of buttons: these stay above it
      const bar = document.getElementById('ctxbar');
      if (bar && !this._barSize) { this._barSize = new ResizeObserver(() => document.body.style.setProperty('--ctx-h', Math.max(50, bar.offsetHeight) + 'px')); this._barSize.observe(bar); }
      this.camPad(on);
    },
    // the camera's own axis (like the models' arrows): red slides the camera left / right, green
    // up / down, blue forward / back, the ball in the middle orbits. Each only ever moves that way
    camPad(on) {
      let el = document.getElementById('campad3d');
      if (!on || !store.prefs.get('camPad', true)) { if (el) el.hidden = true; return; }
      if (!el) {
        const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg');
        svg.setAttribute('viewBox', '0 0 120 120');
        const mk = (tag, at) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(at)) n.setAttribute(k, v); svg.append(n); return n; };
        const head = (x, y, ang, c) => mk('path', { d: 'M0 -7 L6 4 L-6 4 Z', fill: c, transform: `translate(${x} ${y}) rotate(${ang})`, 'pointer-events': 'none' });
        const axis = (ax, x0, y0, x1, y1, c) => {
          mk('line', { x1: x0, y1: y0, x2: x1, y2: y1, stroke: c, 'stroke-width': 4, 'stroke-linecap': 'round', 'pointer-events': 'none' });
          const ang = Math.atan2(y1 - y0, x1 - x0) * 180 / Math.PI + 90;
          head(x1, y1, ang, c); head(x0, y0, ang + 180, c);
          mk('line', { x1: x0, y1: y0, x2: x1, y2: y1, stroke: 'transparent', 'stroke-width': 24, 'data-ax': ax, style: 'cursor:grab' });
        };
        axis('z', 30, 90, 90, 30, '#3d7bf2');
        axis('x', 12, 60, 108, 60, '#e5484d');
        axis('y', 60, 108, 60, 12, '#30a46c');
        mk('circle', { cx: 60, cy: 60, r: 12, fill: '#f2f2f5', stroke: '#555', 'stroke-width': 2, 'data-ax': 'o', style: 'cursor:grab' });
        mk('path', { d: 'M54 57a7 7 0 1 1 1 7', fill: 'none', stroke: '#555', 'stroke-width': 1.8, 'pointer-events': 'none' });
        el = h('div', { id: 'campad3d', class: 'glass', title: 'Camera: red left / right · green up / down · blue forward / back · ball orbit' }, svg, h('div', { class: 'campad-label' }, 'Camera'));
        let drag = null;
        el.addEventListener('pointerdown', (ev) => {
          const ax = ev.target.getAttribute && ev.target.getAttribute('data-ax'); if (!ax) return;
          const L = this.layer(); if (!L || !L.scene3d) return;
          ev.preventDefault(); ev.stopPropagation(); el.setPointerCapture(ev.pointerId);
          drag = { ax, x: ev.clientX, y: ev.clientY, before: this.snapshot(), moved: false };
        });
        el.addEventListener('pointermove', (ev) => {
          if (!drag) return; ev.preventDefault();
          const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y; drag.x = ev.clientX; drag.y = ev.clientY;
          if (!dx && !dy) return; drag.moved = true;
          this.camNudge(drag.ax, dx, dy);
        });
        const end = (ev) => { if (!drag) return; const d0 = drag; drag = null; try { el.releasePointerCapture(ev.pointerId); } catch { /* gone */ } if (d0.moved) { this.commit('Move camera', d0.before); this.redraw(1); } };
        el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
        document.getElementById('overlay-ui').append(el);
      }
      el.hidden = false;
    },
    // Orbit on selection: the camera turns round the selected model(s) — the middle of what is
    // selected — instead of wherever it happened to be aimed
    lockPivot(cam, tgt) {
      if (!store.prefs.get('orbitSel', true)) return;
      const grp = this.groupEntries(); if (!grp.length) return;
      const box = new T.Box3(); for (const x of grp) { x.node.updateMatrixWorld(true); box.expandByObject(x.node); }
      if (box.isEmpty()) return;
      const c = box.getCenter(new T.Vector3());
      // Turn round the selection without re-aiming the camera: after a pan the selection is no
      // longer in the middle of the view, and jumping the aim onto it threw the view around. The
      // pivot is the point straight ahead at the selection's depth, so the view stays put and the
      // orbit still stays near the model.
      const pos = new T.Vector3(...cam.pos), fwd = tgt.clone().sub(pos);
      if (fwd.lengthSq() < 1e-12) return;
      fwd.normalize();
      const depth = Math.max(0.05, c.clone().sub(pos).dot(fwd));
      const p = pos.add(fwd.multiplyScalar(depth));
      tgt.copy(p); cam.target = p.toArray();
    },
    // move the camera along one of its pad's axes by a drag of (dx, dy) screen pixels
    camNudge(ax, dx, dy) {
      const L = this.layer(); if (!L || !L.scene3d) return;
      const c = L.scene3d.camera, pos = new T.Vector3(...c.pos), tgt = new T.Vector3(...c.target);
      const dist = Math.max(0.05, pos.distanceTo(tgt)), k = dist * 0.004;
      const fwd = tgt.clone().sub(pos); fwd.y = 0;
      if (fwd.lengthSq() < 1e-8) { const rt = runtimes.get(L); if (rt) { rt.camera.getWorldDirection(fwd); fwd.y = 0; } }
      if (fwd.lengthSq() < 1e-8) fwd.set(0, 0, -1);
      fwd.normalize();
      const right = new T.Vector3().crossVectors(fwd, new T.Vector3(0, 1, 0)).normalize();
      let d = null;
      if (ax === 'x') d = right.multiplyScalar(dx * k);
      else if (ax === 'y') d = new T.Vector3(0, -dy * k, 0);
      else if (ax === 'z') d = fwd.multiplyScalar((dx - dy) * Math.SQRT1_2 * k);
      if (d) { c.pos = pos.add(d).toArray(); c.target = tgt.add(d).toArray(); }
      else {
        this.lockPivot(c, tgt);
        const off = pos.clone().sub(tgt), sph = new T.Spherical().setFromVector3(off);
        sph.theta -= dx * 0.008; sph.phi = clamp(sph.phi - dy * 0.008, 0.05, Math.PI - 0.05);
        off.setFromSpherical(sph); c.pos = tgt.clone().add(off).toArray();
      }
      this.redraw(this.previewScale());
    },
    // everything you can add: figures, the model library, shapes, your own files, free assets
    modelsMenu() { return this.libraryMenu(); },
    modesMenu(anchor, setMode) {
      const row = (m, label, hint) => h('button', { class: 'lib3d-item' + (this.mode === m ? ' on' : ''), onclick: () => { closePopover(); setMode(m); } }, h('b', {}, label), h('div', { class: 'hint' }, hint));
      const act = (label, fn, cls = '') => h('button', { class: 'pill' + (cls ? ' ' + cls : ''), onclick: () => { closePopover(); fn(); } }, label);
      const body = h('div', { class: 'lib3d' },
        h('div', { class: 'row-btns', style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' } },
          this.sel ? act('Delete model', () => this.deleteSel()) : null, act('Rasterize layer', () => this.rasterize())),
        switchRow('Manipulator', this.gizmoOn, (v) => { this.gizmoOn = v; this.syncGizmo(); this.redraw(1); }),
        switchRow('   Rings (turn)', store.prefs.get('gzRings', true), (v) => { store.prefs.set('gzRings', v); this.syncGizmo(); this.redraw(1); app.updateCtxBar(); }),
        switchRow('   Arrows (move)', store.prefs.get('gzArrows', true), (v) => { store.prefs.set('gzArrows', v); this.syncGizmo(); this.redraw(1); app.updateCtxBar(); }),
        switchRow('Orbit on selection (camera turns round the selected models)', store.prefs.get('orbitSel', true), (v) => { store.prefs.set('orbitSel', v); app.updateCtxBar(); }),
        switchRow('   Scale handles', store.prefs.get('gzScale', true), (v) => { store.prefs.set('gzScale', v); this.syncGizmo(); this.redraw(1); app.updateCtxBar(); }),
        switchRow('Camera pad (move the view)', store.prefs.get('camPad', true), (v) => { store.prefs.set('camPad', v); this.camPad(true); }));
      this.popAbove(anchor, { title: '3D', body, width: 420, key: '3d-modes' });
    },
    addShape(k, l) { this.addObject({ id: uid(), kind: 'prim', prim: k, name: l, pos: [0.8, 0, 0], quat: [0, 0, 0, 1], scale: 1, color: '#cfcac2' }, 'Add ' + l); },
    selEntry() { const L = this.layer(), rt = L && runtimes.get(L); return rt && this.sel ? rt.objs.get(this.sel) : null; },
    // several models selected at once (Select several): their ids, the main one included
    groupIds() {
      const rt = runtimes.get(this.layer()); if (!rt || !this.multi || !this.sel) return this.sel ? [this.sel] : [];
      const ids = [...this.multi].filter((id) => rt.objs.has(id)); if (!ids.includes(this.sel)) ids.unshift(this.sel);
      return ids;
    },
    groupEntries() { const rt = runtimes.get(this.layer()); return rt ? this.groupIds().map((id) => rt.objs.get(id)).filter(Boolean) : []; },
    // what a move, a turn or a new size goes for: the selection, and with one of the two in a
    // two-person motion the other as well (or they would no longer hold, hit or face each other)
    movingEntries() {
      const rt = runtimes.get(this.layer()), out = this.groupEntries(); if (!rt || !store.prefs.get('pairMove', true)) return out;
      for (const e of [...out]) { const d = e.data.motion && e.data.motion.duo, x = e._pair ? rt.objs.get(e._pair) : !e._preview && d && d.mate ? rt.objs.get(d.mate) : null; if (x && !out.includes(x) && !x.data.hidden && (e._pair || (x.data.motion && x.data.motion.duo && x.data.motion.duo.mate === e.data.id))) out.push(x); }
      return out;
    },
    jointLabel(j) {
      const side = /L\d?$/.test(j) ? 'left ' : /R\d?$/.test(j) ? 'right ' : '';
      const base = j.replace(/^d_/, '').replace(/(L|R)(\d?)$/, '$2').replace(/(\d)$/, ' $1');
      return side + base;
    },
    // the figure / dragon to pose: the selection, else the first posable object
    poseTarget() {
      const L = this.layer(), rt = L && runtimes.get(L); if (!rt) return null;
      const e = this.selEntry();
      if (e && e.joints) return e;
      for (const x of rt.objs.values()) if (x.joints) { this.sel = x.data.id; return x; }
      return null;
    },
    async libraryMenu(open) {
      const L = this.layer(); if (!L) return;
      if (open) store.prefs.set('libFolder', open);
      let dlg = null;
      const folders = LIBRARY.map(([cat, items]) => ({ key: 'lib:' + cat, label: cat, group: 'Built-in', items: items.map(([gen, label]) => ({ key: gen, label, gen, thumb: () => modelThumb(L, gen) })) }));
      folders.push({ key: 'shapes', label: 'Shapes', group: 'Built-in', items: SHAPES.map(([k, l]) => ({ key: 'shape:' + k, label: l, shape: k, thumb: () => modelThumb(L, 'shape:' + k) })) });
      const all = await store.listAssets().catch(() => []);
      const presets = all.filter((a) => a.kind === 'preset').sort((a, b) => b.added - a.added);
      if (presets.length) folders.unshift({ key: 'mine', label: 'My models', group: 'Mine', items: presets.map((rec) => ({ key: rec.id, label: rec.name, preset: rec, thumb: rec.thumb ? URL.createObjectURL(new Blob([rec.thumb], { type: 'image/png' })) : undefined })) });
      const sbs = savedBodies();
      folders.unshift({ key: 'mybodies', label: 'My bodies', group: 'Mine', items: sbs.map((sb) => ({ key: bodyKey(sb), label: sb.name, body: sb, thumb: () => modelThumb(L, bodyKey(sb)) })) });
      const mine = all.filter((a) => a.kind === 'model' && a.bytes).sort((a, b) => b.added - a.added);
      const posable = mine.filter((a) => AS.modelRigged(a) || a.autorig), stat = mine.filter((a) => !AS.modelRigged(a) && !a.autorig);
      const dl = (list) => list.map((a) => ({ key: a.id, label: a.name, rec: a, thumb: AS.assetThumb(a) || undefined }));
      if (posable.length) folders.push({ key: 'dl-pose', label: 'Posable', sub: 'rigged', group: 'Downloaded', items: dl(posable) });
      if (stat.length) folders.push({ key: 'dl-static', label: 'Not posable', sub: 'Make posable in the panel', group: 'Downloaded', items: dl(stat) });
      const fb = folderBrowser({ title: '3D models', folders, remember: 'libFolder', hint: 'Tap a model to add it to the scene. Hold one of your own to delete it. Save a body from the panel (Body › Save body…) to add it to My bodies.',
        onPick: (it) => { dlg && dlg.close(); if (it.body) this.addSavedBody(it.body); else if (it.rec) this.addAssetModel(it.rec); else if (it.preset) this.addPreset(it.preset); else if (it.shape) this.addShape(it.shape, it.label); else this.addLibrary(it.gen); },
        onHold: (it, gone) => {
          if (it.body) { dialog({ title: it.label, body: h('p', {}, 'Delete this saved body? Figures already using it keep their shape.'), actions: [{ label: 'Cancel' }, { label: 'Delete', primary: true, onClick: () => { store.prefs.set('savedBodies', savedBodies().filter((x) => x.name !== it.body.name)); gone(); } }] }); return; }
          if (!it.preset) return; dialog({ title: it.label, body: h('p', {}, 'Delete this saved model?'), actions: [{ label: 'Cancel' }, { label: 'Delete', primary: true, onClick: async () => { await store.deleteAsset(it.preset.id); gone(); } }] }); } });
      dlg = dialog({ title: '3D models', wide: true, body: fb.body, actions: [
        { label: 'Open a file…', onClick: () => { this.importModel(); } },
        { label: 'Sketchfab & Poly Haven…', onClick: () => { this.assetMenu(); } },
        { label: 'Close', primary: true }], onClose: fb.close });
    },
    addSavedBody(sb) { const n = this.layer().scene3d.objects.filter((o) => o.kind === 'figure').length; return this.addObject(bodyFigure(sb, n * 0.7), 'Add ' + sb.name); },
    async addLibrary(gen) { return this.group('Add model', () => this._addLibrary(gen)); },
    async _addLibrary(gen) {
      const L = this.layer(), n = L.scene3d.objects.length;
      if (gen === 'figure-female' || gen === 'figure-male') return this.addFigure(gen === 'figure-male' ? 'male' : 'female');
      if (gen === 'mannequin-male' || gen === 'mannequin-female') {
        const sex = gen.endsWith('female') ? 'female' : 'male';
        return this.addObject({ id: uid(), kind: 'mannequin', sex, name: sex === 'female' ? 'Mannequin (female)' : 'Mannequin', pos: [n * 0.7, 0, 0], quat: [0, 0, 0, 1], scale: sex === 'female' ? 0.95 : 1, pose: {}, color: '#e2e1dd' }, 'Add mannequin');
      }
      if (gen === 'knight' || gen === 'scifi') { const o = figureObject2(n * 0.7, gen === 'knight' ? 'male' : 'female'); o.outfit = gen === 'knight' ? 'medieval' : 'scifi'; o.name = gen === 'knight' ? 'Knight' : 'Sci-fi armour'; return this.addObject(o, 'Add ' + o.name); }
      if (gen.startsWith('w:')) return this.addWeapon(gen.slice(2));
      const big = ['castle', 'street', 'district', 'cyber', 'ruins', 'mountains', 'forest', 'desert'].includes(gen);
      const o = procObject(gen, big ? 0 : n * 1.2);
      if (gen === 'dragon' || gen === 'kraken') o.pos = [n ? 4 : 0, 0, n ? -4 : 0];
      await this.addObject(o, 'Add ' + o.name);
      this.frameObject(o.id, gen, true);
    },
    // fit the camera to an object (castles, cities and dragons are much bigger than a figure)
    // auto (a model just added): a layer that already has models keeps its camera, so the new one
    // is seen in the same perspective; an empty layer keeps its default camera, unless the model
    // is scenery far bigger than a person (the camera would stand inside it)
    frameObject(id, gen, auto = false) {
      const L = this.layer(), rt = runtimes.get(L), e = rt && rt.objs.get(id); if (!e) return;
      if (auto && L.scene3d.objects.some((o) => o.id !== id)) return;
      const b = this.snapshot(), s = L.scene3d;
      // skinned meshes refresh their inverse bind matrix only in updateMatrixWorld — without it
      // the box would count the object's position twice
      e.node.updateMatrixWorld(true);
      const box = new T.Box3().setFromObject(e.node), c = box.getCenter(new T.Vector3()), size = box.getSize(new T.Vector3());
      if (auto && !['street', 'ruins', 'cyber', 'mountains', 'forest', 'desert', 'district'].includes(gen) && Math.max(size.x, size.y, size.z) < 4) return;
      if (gen === 'street' || gen === 'ruins') { s.camera = { pos: [2, 1.6, -60], target: [0, 4, 0], fov: 40 }; }
      else if (gen === 'cyber') { s.camera = { pos: [1.5, 1.7, -70], target: [0, 9, 0], fov: 50 }; }
      else if (['mountains', 'forest', 'desert'].includes(gen)) { s.camera = { pos: [-40, gen === 'mountains' ? 22 : 12, 120], target: [0, gen === 'mountains' ? 22 : 4, 0], fov: 45 }; }
      else if (gen === 'district') { s.camera = { pos: [-110, 70, 150], target: [0, 15, 0], fov: 40 }; }
      else {
        const r = size.length() / 2, dist = r / Math.sin((s.camera.fov * Math.PI / 180) / 2) * 0.9;
        const dir = new T.Vector3(0.55, 0.32, 1).normalize();
        s.camera = { ...s.camera, target: [c.x, c.y * 0.8, c.z], pos: c.clone().add(dir.multiplyScalar(dist)).toArray() };
      }
      if (auto) s.camHome = JSON.parse(JSON.stringify(s.camera)); // its starting view (Original camera)
      this.commit('Frame model', b); this.redraw(1);
    },
    cameraMenu() {
      const L = this.layer(), s = L.scene3d, e = this.poseTarget();
      const at = e ? e.node.position.clone().add(new T.Vector3(0, (e.rig === 'dragon' || (e.rig === 'creature' && e.data.gen === 'dragon') ? 1.8 : e.rig === 'creature' ? 1.0 : 0.95) * e.data.scale, 0)) : new T.Vector3(...s.camera.target);
      const dist = Math.max(1.2, new T.Vector3(...s.camera.pos).distanceTo(new T.Vector3(...s.camera.target)));
      const set = (dirv, fov, dk = 1, dy = 0) => { const b = this.snapshot(); const d = new T.Vector3(...dirv).normalize().multiplyScalar(dist * dk); s.camera = { pos: at.clone().add(d).toArray(), target: [at.x, at.y + dy, at.z], fov }; this.commit('Camera angle', b); this.redraw(1); };
      dialog({ title: 'Camera angle', body: h('p', { class: 'hint' }, 'Dynamic angles like PoseManiacs. Aims at the selected figure.'), actions: [
        { label: 'Front', onClick: () => set([0, 0.05, 1], 35) }, { label: 'Three-quarter', onClick: () => set([0.7, 0.12, 1], 35) }, { label: 'Side', onClick: () => set([1, 0.05, 0], 35) }, { label: 'Back', onClick: () => set([-0.4, 0.1, -1], 35) },
        { label: 'High angle', onClick: () => set([0.45, 1.3, 1], 40) }, { label: 'Low angle', onClick: () => set([0.4, -0.55, 1], 45, 0.85, 0.3) }, { label: 'Dramatic (wide, low)', onClick: () => set([0.8, -0.35, 0.9], 70, 0.55, 0.25) }, { label: 'Top down', onClick: () => set([0.01, 1, 0.02], 40, 1.2) },
        ...(app.doc.mode === 'animate' ? [{ label: 'Camera shots…', onClick: () => { this.shotsDialog(this.layer()); } }] : []),
        { label: 'Cancel', primary: true },
      ] });
    },
    async poseMenu(open) {
      if (!(await this.motionFree())) return;
      const stills = await stillPoses();
      const e = this.poseTarget();
      if (!e) { toast('Add a figure or a creature first'); return; }
      const cname = e.rig === 'creature' ? e.data.name : 'Dragon';
      const lib = e.rig === 'dragon' ? { Dragon: M.DRAGON_POSES } : e.rig === 'creature' ? { [cname]: C.creaturePoses(e.data.gen) } : e.rig === 'human' ? M.HUMAN_POSES : null;
      if (!lib) { toast('This older figure has no pose library — add a new figure'); return; }
      const snap = this.snapshot(), rigKey = e.rig === 'creature' ? 'creature:' + e.data.gen : e.rig;
      const rest = e.rig === 'dragon' ? M.DRAGON_REST : e.rig === 'creature' ? C.creatureRest(e.data.gen) : e.fig.rest || M.HUMAN_REST, H = e.rig === 'human' ? e.fig.H : 1;
      let mirror = !!store.prefs.get('cspMirror', false), last = null;
      const keepHands = () => Object.fromEntries(Object.entries(e.data.pose || {}).filter(([k]) => /^(thumb|index|middle|ring|pinky)[LR]\d$/.test(k)));
      // each item knows how to make its pose; thumbnails show it on this very figure
      const make = (it) => (it.def ? M.tuckThumbs(e.rig === 'human' ? e.fig : null, { ...(e.rig === 'human' ? keepHands() : {}), ...M.poseFromDegrees(e.fig && e.fig.planarHands ? M.planarizeHands(it.def) : it.def) }) : it.pose ? JSON.parse(JSON.stringify(it.pose)) : it.csp ? M.retargetCSP(it.csp, e.fig) : it.still ? stillPose(it.still, stills, e.fig) : {});
      const put = (it) => { try { const ps = make(it); if (it.sp && it.sp.hand) e.data.hand = JSON.parse(JSON.stringify(it.sp.hand)); e.data.pose = mirror && e.rig === 'human' ? M.mirrorStored(ps) : ps; settlePose(e); this.redraw(this.previewScale()); last = it; } catch (err) { console.error(err); toast('Could not apply that pose: ' + err.message, 4000); } };
      const thumbOf = (key, it) => () => {
        const k = 'pose:' + e.data.id + ':' + key; if (thumbMem.has(k)) return thumbMem.get(k);
        const was = e.data.pose; try { e.data.pose = make(it); settlePose(e); const url = snapNode(e.node, { dir: [0.4, 0.14, 1], fig: e.rig === 'human' ? e.fig : null, joints: e.joints }); thumbMem.set(k, url); return url; }
        finally { e.data.pose = was; syncObject(e); }
      };
      const folders = [];
      const saved = store.prefs.get('savedPoses', []).filter((x) => x.rig === rigKey);
      folders.push({ key: 'mine', label: 'My poses', group: 'Mine', items: saved.map((sp, i) => ({ key: 'my' + i + sp.name, label: sp.name, pose: sp.pose, sp })) });
      if (e.rig === 'human' && stills) {
        const by = new Map(); for (const p of stills.poses) { if (!by.has(p.g)) by.set(p.g, []); by.get(p.g).push(p); }
        for (const [g, ps] of by) folders.push({ key: 's:' + g, label: g, group: 'Pose library', items: ps.map((p, i) => ({ key: 's' + g + i, label: p.n, still: p })) });
      }
      for (const [cat, poses] of Object.entries(lib)) folders.push({ key: 'b:' + cat, label: cat, group: 'Built-in', items: Object.entries(poses).map(([name, def]) => ({ key: cat + name, label: name, def })) });
      if (e.rig === 'human') {
        const csp = await importedCsp('csppose'), sets = new Map();
        for (const r of csp) { const k = r.folder ? 'my:' + r.folder : r.set || 'Poses'; if (!sets.has(k)) sets.set(k, []); sets.get(k).push(r); }
        for (const [k, rs] of sets) folders.push({ key: 'csp:' + k, label: k.startsWith('my:') ? k.slice(3) : cspSetTitle(k, rs), sub: !k.startsWith('my:') && cspSetTitle(k, rs) !== k ? k : undefined, group: 'Clip Studio', items: rs.map((r) => ({ key: r.id, label: r.set && r.name.startsWith(r.set + ' · ') ? 'Pose ' + r.name.slice(r.set.length + 3) : r.name, csp: r.data, thumb: r.thumb ? URL.createObjectURL(store.toBlob(r.thumb)) : undefined })) });
      }
      for (const f of folders) for (const it of f.items) if (!it.thumb) it.thumb = thumbOf(it.key, it);
      const extra = e.rig === 'human' ? [switchRow('Mirror (flip left ↔ right)', mirror, (v) => { mirror = v; store.prefs.set('cspMirror', v); if (last) put(last); }),
        switchRow('Keep arms out of the body', store.prefs.get('armsOut', true), (v) => { store.prefs.set('armsOut', v); if (last) put(last); })] : [];
      const fb = folderBrowser({ title: 'Poses', folders, extra, fav: 'favPoses:' + rigKey, remember: open === 'mine' ? null : 'poseFolder:' + rigKey, startKey: open === 'mine' ? 'mine' : folders[1] && folders[1].key, onPick: put,
        hint: 'Tap a pose to put it on the figure. Hold one of your saved poses to rename or delete it.',
        onHold: (it, gone) => {
          if (!it.sp) return;
          const all = () => store.prefs.get('savedPoses', []), same = (x) => x.name === it.sp.name && x.rig === it.sp.rig;
          dialog({ title: it.sp.name, body: h('div', { class: 'hint' }, 'One of your saved poses.'), actions: [
            { label: 'Rename…', onClick: async () => {
              const name = await promptDialog('New name', it.sp.name); if (!name || name === it.sp.name) return;
              store.prefs.set('savedPoses', all().map((x) => (same(x) ? { ...x, name } : x))); toast('Renamed to "' + name + '"'); closeAll(); this.poseMenu('mine');
            } },
            { label: 'Update to current pose', onClick: () => { store.prefs.set('savedPoses', all().map((x) => (same(x) ? { ...x, pose: JSON.parse(JSON.stringify(e.data.pose || {})), hand: e.data.hand ? JSON.parse(JSON.stringify(e.data.hand)) : undefined } : x))); for (const k of [...thumbMem.keys()]) if (k.includes(it.key)) thumbMem.delete(k); toast('Updated "' + it.sp.name + '"'); } },
            { label: 'Delete', onClick: () => { store.prefs.set('savedPoses', all().filter((x) => !same(x))); gone(); toast('Removed ' + it.sp.name); } },
            { label: 'Cancel', primary: true }] });
        } });
      let closeAll = () => {};
      const dlg = dialog({ title: (e.rig === 'human' ? 'Figure' : cname) + ' poses', wide: true, body: fb.body, actions: [
        { label: 'Save current pose…', onClick: async () => { if (await this.savePose(e)) { closeAll(); this.poseMenu('mine'); } return false; } },
        ...(e.rig === 'human' ? [{ label: 'Moving poses…', onClick: () => { setTimeout(() => this.motionLibrary(), 0); } }, { label: 'Import Clip Studio…', onClick: async () => { if (await this.importCsp()) { this.poseMenu(); } } }] : []),
        { label: 'Done', primary: true }], onClose: () => { fb.close(); this.commit('Pose preset', snap); this.redraw(1); } });
      closeAll = () => { if (dlg && dlg.close) dlg.close(); };
    },
    // Save the selected figure's pose (fingers and hand settings too) under a name, into "My poses".
    // The same name on the same kind of figure replaces the older one.
    async savePose(e = this.poseTarget()) {
      if (!e || !e.rig) { toast('Select a posable figure first'); return false; }
      const rigKey = e.rig === 'creature' ? 'creature:' + e.data.gen : e.rig, all = store.prefs.get('savedPoses', []);
      const n = all.filter((x) => x.rig === rigKey).length + 1;
      const name = await promptDialog('Name for this pose', 'Pose ' + n); if (!name) return false;
      const rec = { name, rig: rigKey, pose: JSON.parse(JSON.stringify(e.data.pose || {})), hand: e.data.hand ? JSON.parse(JSON.stringify(e.data.hand)) : undefined };
      const had = all.some((x) => x.rig === rigKey && x.name === name);
      store.prefs.set('savedPoses', had ? all.map((x) => (x.rig === rigKey && x.name === name ? rec : x)) : [...all, rec]);
      toast((had ? 'Replaced' : 'Saved') + ' pose "' + name + '" — find it under Poses… › My poses');
      return true;
    },
    // Hand window (like Clip Studio's hand setup): drag the dot in the triangle to blend open /
    // flat / fist, lock fingers so the dot leaves them alone, fine-tune each finger's curl and
    // spread, or start from a preset. Tapping a hand or finger on the figure picks that hand.
    async handMenu() {
      if (!(await this.motionFree())) return;
      const e = this.poseTarget(); if (!e || e.rig !== 'human') return;
      const id = e.data.id, L0 = this.layer(), ent = () => { const rt = runtimes.get(L0); return (rt && rt.objs.get(id)) || e; }, F = M.HAND_FINGERS, NAMES = { thumb: 'Thumb', index: 'Index', middle: 'Middle', ring: 'Ring', pinky: 'Pinky' };
      const locks = (this.handLocks ||= new Set());
      const jSide = /[LR]\d?$/.test(this.joint || '') && /^(hand|thumb|index|middle|ring|pinky)/.test(this.joint) ? this.joint.match(/([LR])\d?$/)[1] : null;
      let side = jSide || this.handSide || 'R';
      const sides = () => (side === 'both' ? ['L', 'R'] : [side]);
      const stOf = (s) => ((ent().data.hand ||= {})[s] ||= { pad: null, f: {} });
      const cur = () => stOf(side === 'both' ? 'L' : side);
      const write = (only) => this.edit('Hand', () => {
        const x = ent(), pose = { ...x.data.pose };
        for (const s of sides()) Object.assign(pose, M.handFromState(s, stOf(s).f, only, !!(x.fig && x.fig.planarHands)));
        x.data.pose = pose; syncObject(x);
      });
      // triangle: open at the top, flat bottom-left, fist bottom-right
      const W = 290, Hh = 190, A = [W / 2, 20], B = [28, Hh - 22], C = [W - 28, Hh - 22];
      const pad = h('canvas', { class: 'p3d-pad p3d-hand', width: W * 2, height: Hh * 2 });
      const bary = (x, y) => {
        const d = (B[1] - C[1]) * (A[0] - C[0]) + (C[0] - B[0]) * (A[1] - C[1]);
        let a = ((B[1] - C[1]) * (x - C[0]) + (C[0] - B[0]) * (y - C[1])) / d, b = ((C[1] - A[1]) * (x - C[0]) + (A[0] - C[0]) * (y - C[1])) / d;
        a = Math.max(0, a); b = Math.max(0, b); let c = Math.max(0, 1 - a - b); const t = a + b + c; return [a / t, b / t, c / t];
      };
      const draw = () => {
        const x = pad.getContext('2d'); x.setTransform(2, 0, 0, 2, 0, 0); x.clearRect(0, 0, W, Hh);
        x.fillStyle = 'rgba(0,0,0,0.28)'; x.fillRect(0, 0, W, Hh);
        const g = x.createLinearGradient(0, A[1], 0, B[1]); g.addColorStop(0, 'rgba(120,150,255,0.30)'); g.addColorStop(1, 'rgba(120,150,255,0.10)');
        x.fillStyle = g; x.strokeStyle = 'rgba(255,255,255,0.35)'; x.lineWidth = 1.5;
        x.beginPath(); x.moveTo(...A); x.lineTo(...B); x.lineTo(...C); x.closePath(); x.fill(); x.stroke();
        x.fillStyle = 'rgba(255,255,255,0.7)'; x.font = '11px system-ui'; x.textAlign = 'center';
        x.fillText('Open', A[0], A[1] - 7); x.fillText('Flat', B[0] + 6, B[1] + 16); x.fillText('Fist', C[0] - 6, C[1] + 16);
        const p = cur().pad;
        if (p) {
          const px = p[0] * A[0] + p[1] * B[0] + p[2] * C[0], py = p[0] * A[1] + p[1] * B[1] + p[2] * C[1];
          x.fillStyle = '#2f7dff'; x.strokeStyle = '#fff'; x.lineWidth = 2; x.beginPath(); x.arc(px, py, 8, 0, Math.PI * 2); x.fill(); x.stroke();
        }
      };
      const fromPad = (ev) => {
        const r = pad.getBoundingClientRect(), w = bary((ev.clientX - r.left) / r.width * W, (ev.clientY - r.top) / r.height * Hh).map((v) => +v.toFixed(3));
        const free = F.filter((f) => !locks.has(f)); if (!free.length) { toast('Every finger is locked'); return; }
        for (const s of sides()) { const st = stOf(s); st.pad = w; for (const f of free) st.f[f] = { c: 0, s: 0, ...st.f[f], w }; }
        draw(); write(free); refresh();
      };
      padInput(pad, fromPad);
      // locks
      const lockRow = h('div', { class: 'hand-locks' }, ...F.map((f) => {
        const b = h('button', { class: 'chip' + (locks.has(f) ? ' on' : ''), title: 'Lock ' + NAMES[f] + ': the triangle leaves it as it is', onclick: () => { locks.has(f) ? locks.delete(f) : locks.add(f); b.classList.toggle('on', locks.has(f)); b.firstChild.textContent = locks.has(f) ? '🔒 ' : ''; } }, locks.has(f) ? '🔒 ' : '', NAMES[f]);
        return b;
      }));
      // per finger fine-tuning
      const sliders = {};
      const fineSet = (f, key, v) => {
        for (const s of sides()) { const st = stOf(s); st.f[f] = { w: st.pad || [0, 1, 0], c: 0, s: 0, ...st.f[f], [key]: v }; }
        write([f]);
      };
      const pct = (v) => (v === 0 ? '0' : (v > 0 ? '+' : '−') + Math.abs(v) + '%');
      const fine = h('div', {}, ...F.map((f) => {
        const c = field(NAMES[f] + ' curl', { min: -100, max: 100, step: 1, value: 0, fmt: pct, onInput: (v) => fineSet(f, 'c', v / 100) });
        const s = field(NAMES[f] + (f === 'thumb' ? ' out' : ' spread'), { min: -100, max: 100, step: 1, value: 0, fmt: pct, onInput: (v) => fineSet(f, 's', v / 100) });
        sliders[f] = { c, s };
        return h('div', { class: 'hand-finger' }, c, s);
      }));
      const refresh = () => { const st = cur(); for (const f of F) { const v = st.f[f] || {}; sliders[f].c.set(Math.round((v.c || 0) * 100)); sliders[f].s.set(Math.round((v.s || 0) * 100)); } };
      // presets: the whole hand (locked fingers too, they're a starting point)
      const presets = h('div', { class: 'lib3d-grid' }, ...Object.keys(M.HAND_SHAPES).map((name) => h('button', { class: 'lib3d-item', onclick: () => this.edit('Hand shape', () => {
        const x = ent(), pose = { ...x.data.pose };
        for (const s of sides()) {
          for (const k of Object.keys(pose)) if (/^(thumb|index|middle|ring|pinky)[LR]\d$/.test(k) && k.includes(s)) delete pose[k];
          if (name !== 'Relaxed') Object.assign(pose, M.poseFromDegrees(M.handPose(name, s, !!(x.fig && x.fig.planarHands)))), M.tuckThumbs(x.fig, pose);
          (x.data.hand ||= {})[s] = { pad: null, f: {} };
        }
        x.data.pose = pose; syncObject(x); draw(); refresh();
      }) }, name)));
      // a close look at the hand (the camera is put back with the second tap or on close);
      // camera moves aren't undo steps
      let camBack = null;
      const aim = () => {
        const x = ent(), L = this.layer(), sc = L.scene3d, s = side === 'both' ? 'R' : side, jh = x.joints && x.joints['hand' + s], jm = x.joints && x.joints['middle' + s + 1];
        if (!jh) return;
        x.node.updateMatrixWorld(true);
        const c = jh.getWorldPosition(new T.Vector3()); if (jm) c.lerp(jm.getWorldPosition(new T.Vector3()), 0.6);
        const pos = new T.Vector3(...sc.camera.pos), dir = pos.sub(new T.Vector3(...sc.camera.target)).normalize();
        const dist = 0.26 * (x.fig && x.fig.H ? x.fig.H / 1.7 : 1) * (x.data.scale || 1) / Math.tan((sc.camera.fov * Math.PI / 180) / 2);
        const b = this.snapshot(); sc.camera = { ...sc.camera, target: c.toArray(), pos: c.clone().add(dir.multiplyScalar(dist)).toArray() };
        this.commit('Zoom camera', b); this.redraw(1);
      };
      const zoomBtn = h('button', { class: 'small-btn', onclick: () => {
        const sc = this.layer().scene3d;
        if (camBack) { const b = this.snapshot(); sc.camera = camBack; camBack = null; this.commit('Zoom camera', b); this.redraw(1); zoomBtn.textContent = 'Zoom to hand'; return; }
        camBack = JSON.parse(JSON.stringify(sc.camera)); aim(); zoomBtn.textContent = 'Show whole figure';
      } }, 'Zoom to hand');
      const sideSeg = seg([['L', 'Left hand'], ['R', 'Right hand'], ['both', 'Both']], side, (v) => { side = this.handSide = v; draw(); refresh(); if (camBack) aim(); });
      this.handPick = (s) => { if (side === s) return; side = this.handSide = s; for (const [i, b] of [...sideSeg.children].entries()) b.classList.toggle('on', ['L', 'R', 'both'][i] === s); draw(); refresh(); };
      const body = h('div', { class: 'pop-body p3d' },
        sideSeg, h('div', { class: 'hand-zoom' }, zoomBtn), pad,
        h('div', { class: 'menu-section' }, 'Lock fingers'), lockRow,
        h('p', { class: 'hint' }, 'Drag the dot to open or close the hand. Locked fingers stay as they are. Tap a hand on the figure to switch to it (left / right are the figure\'s own).'),
        h('div', { class: 'menu-section' }, 'Each finger'), fine,
        h('div', { class: 'menu-section' }, 'Presets'), presets,
        h('p', { class: 'hint' }, 'For one joint at a time, zoom in and drag a finger\'s rings in Pose mode.'));
      if (isFloating('3dhand')) closeFloat('3dhand');
      const v0 = { ...app.view };
      openFloating('3dhand', 'Hand', { width: 320, body, onClose: () => { this.handPick = null; this.handRefresh = null; if (camBack) { const b = this.snapshot(); this.layer().scene3d.camera = camBack; this.commit('Zoom camera', b); this.redraw(1); } this.slideView(v0); } });
      this.handRefresh = () => { draw(); refresh(); };
      draw(); refresh();
      requestAnimationFrame(() => this.figureAside());
    },
    async mirrorPose() { if (!(await this.motionFree())) return; const e = this.poseTarget(); if (!e || e.rig !== 'human') return; const b = this.snapshot(); e.data.pose = M.mirrorStored(e.data.pose || {}); syncObject(e); this.commit('Mirror pose', b); this.redraw(1); },
    // back to the pose it came in (as modelled, or the figure's standing pose), hands included
    // (for tests) puts a pose on the selected figure the way the pose menus do
    testTrack(track) { return settleTrack(this.selEntry(), track); },
    testPose(pose, raw) { if (raw) { const e = this.selEntry(); e.data.pose = pose; syncObject(e); return null; } const e = this.selEntry(); e.data.pose = pose; return settlePose(e); },
    async resetPose() { if (!(await this.motionFree())) return; const e = this.poseTarget(); if (!e) return; const b = this.snapshot(); e.data.pose = {}; delete e.data.hand; syncObject(e); this.commit('Original pose', b); this.redraw(1); this.panelRefresh && this.panelRefresh(); },
    // back to where this layer's camera started (the default view, or the framing a big scene got)
    resetCamera() { const L = this.layer(); if (!L) return; const s = L.scene3d, b = this.snapshot(); s.camera = JSON.parse(JSON.stringify(s.camHome || defaultScene().camera)); s.followPersp = false; this.commit('Original camera', b); this.redraw(1); this.panelRefresh && this.panelRefresh(); },
    async rebuild(e) {
      const L = this.layer(), rt = runtimes.get(L);
      e.node.removeFromParent();
      e.node.traverse((m) => { if (m.isMesh && m.geometry && !m.userData.outline && m.userData.objId === e.data.id) m.geometry.dispose(); });
      await buildObject(L, rt, e.data);
      attachAll(rt);
      this.highlight(null);
    },
    // Motion library: real motion capture (CMU Graphics Lab, see Credits) put on the figure. Pick a
    // motion, play or scrub it, and keep the frame you want to draw over as the pose.
    // ── camera shots ──
    // the view turned by hand becomes the shot on this frame, following the performer from then on
    ownShot(L) {
      const s = L.scene3d, rt = runtimes.get(L), S = rt && subjectOf(L, app.doc, rt); if (!S) return false;
      const f = app.doc.playhead, i = SH.shotIndex(s.shots, f), a = SH.anchorAt(S, f), c = s.camera, rel = (p) => p.map((v, k) => +(v - a[k]).toFixed(4));
      s.shots = s.shots.map((q, k) => (k === i ? { f: q.f, cam: { ...c, pos: rel(c.pos), target: rel(c.target) } } : q)); L._sc = null; L._mf = null; return true;
    },
    // a change to the shots, as one undo step
    editShots(L, label, fn, before = JSON.stringify(L.scene3d)) {
      const s = L.scene3d; if (!(s.shots || []).length) s.camFree = JSON.parse(JSON.stringify(s.camera));
      s.shots = fn((s.shots || []).map((q) => ({ ...q }))).sort((a, b) => a.f - b.f).filter((q, i, l) => !i || q.f !== l[i - 1].f);
      if (!s.shots.length) { delete s.shots; if (s.camFree) s.camera = s.camFree; delete s.camFree; }
      const after = JSON.stringify(s); if (after !== before) { u3d(L).redo.length = 0; app.history.push(this.cmd3d(L, label, before, after, true)); }
      L._sc = null; L._mf = null; L._shot = null; app.changed(); app.timeline.build(); if (this.layer() === L && !this.off) this.redraw(1); else render3D(L, app.doc, 1).then(() => app.requestRender()); app.requestRender();
    },
    // one movement for the whole length, or a sequence that cuts on the hits
    shotsFor(S, what, from, len, seed, two) {
      if (what === 'cuts') return SH.actionShots(S, from, len, seed, two);
      if (what === 'follow') return [{ f: from, from: two ? 8 + (Math.cos(S.yaw[Math.min(S.yaw.length - 1, Math.round((from + 4) / S.step))]) < 0 ? 180 : 0) : 30, el: 5, fit: 1.05, fov: 32, stay: true, side: 1 }]; // a still camera that holds everybody, or goes along when they travel far
      const l = [...SH.moves.values()].filter((m) => m.g === what), m = l[(seed - 1) % l.length]; return m ? [{ f: from, mv: m.id, from: two ? 16 : 35, el: SH.startAt(m), fit: 1, fov: 35, side: seed % 2 ? 1 : -1 }] : [];
    },
    async shotsDialog(L0, at) {
      const d = app.doc; if (d.mode !== 'animate') { toast('Camera shots play on the timeline: open an animation first', 3500); return; }
      const L = L0 || (app.tool === '3d' && this.layer()) || motionLayers(d)[0] || layers3D(d)[0]; if (!L || !L.scene3d.objects.length) { toast('Add a figure or a motion first (＋ Motion)', 3000); return; }
      try { await SH.loadMoves(); } catch (e) { toast(e.message); return; }
      const rt = await render3D(L, d, 1); app.timeline.stop();
      for (const e of rt.objs.values()) if (e.data.motion && e.fig) { e._rt = rt; motionTrack(e); if (e._mready) await e._mready; }
      const list = () => L.scene3d.shots || [], box = h('div', {}), len = () => Math.max(d.anim.length, motionEnd(d)); let seed = 1 + Math.floor(Math.random() * 900);
      const goTo = (f) => { app.timeline.setFrame(clamp(f, 0, d.anim.length - 1)); L._mf = null; app.requestRender(); draw(); };
      const make = (what) => { const S = subjectOf(L, d, rt); if (!S) { toast('One moment, the motion is loading'); return; } seed++; const two = L.scene3d.objects.filter((o) => o.motion && o.motion.duo).length > 1; this.editShots(L, 'Camera shots', () => this.shotsFor(S, what, 0, len(), seed, two)); goTo(0); app.timeline.play(); };
      const bt = (t, fn, on) => h('button', { class: 'small-btn' + (on ? ' on' : ''), onclick: fn }, t);
      const draw = () => {
        const q = list(), f = d.playhead, i = q.length ? SH.shotIndex(q, f) : -1, cur = q[i], set = (label, o) => { app.timeline.stop(); this.editShots(L, label, (l) => { const x = l[i]; if (x.cam) { l[i] = { f: x.f, from: 35, el: 4, fit: 1, fov: 35, ...o }; } else { Object.assign(x, o); for (const k in x) if (x[k] === undefined) delete x[k]; } return l; }); draw(); };
        const sel = (label, opts, v, fn) => h('label', { class: 'shot-f' }, h('span', {}, label), h('select', { class: 'text-in', onchange: (ev) => fn(ev.target.value) }, ...(cur.cam ? [h('option', { value: '', selected: true }, 'Your own')] : []), ...opts.map(([t, x]) => h('option', { value: x, selected: !cur.cam && x === v }, t))));
        const near = (l, v) => l.reduce((a, b) => (Math.abs(b[1] - v) < Math.abs(a[1] - v) ? b : a))[1];
        box.replaceChildren(
          h('div', { class: 'mocap-ctl' }, bt(q.length ? 'New action cuts' : 'Action cuts', () => make('cuts')), h('select', { class: 'text-in', onchange: (ev) => { if (ev.target.value) make(ev.target.value); } }, h('option', { value: '' }, 'One film move…'), ...SH.moveGroups().map((g) => h('option', { value: g }, g))), q.length ? bt('No shots', () => { this.editShots(L, 'Remove camera shots', () => []); draw(); }) : null),
          q.length ? h('div', { class: 'shot-list' }, ...q.map((x, k) => bt(`${k + 1}  ${SH.shotName(x)}`, () => { app.timeline.stop(); goTo(x.f); }, k === i))) : h('p', { class: 'hint' }, 'Action cuts changes the camera on every hit. A film move is one camera movement taken from a real film scene.'),
          ...(cur ? [
            h('div', { class: 'shot-grid' },
              sel('Movement', [['Still', ''], ...[...SH.moves.values()].map((m) => { const same = [...SH.moves.values()].filter((o) => o.g === m.g); return [`${m.g} ${same.indexOf(m) + 1} (${m.sec} s)`, m.id]; })], cur.mv || '', (v) => set('Shot movement', { mv: v || undefined, ...(v ? { el: Math.max(cur.el ?? 4, SH.startAt(SH.moves.get(v))) } : {}) })),
              sel('Height', SH.HEIGHTS, near(SH.HEIGHTS, cur.el ?? 4), (v) => set('Shot height', { el: +v })),
              sel('Seen from', SH.SIDES, near(SH.SIDES, cur.from ?? 38), (v) => set('Shot side', { from: +v })),
              sel('Closeness', SH.CLOSE, near(SH.CLOSE, cur.fit ?? 1), (v) => set('Shot closeness', { fit: +v })),
              sel('Lens', SH.LENSES, near(SH.LENSES, cur.fov ?? 35), (v) => set('Shot lens', { fov: +v })),
              sel('Tilt', SH.TILTS, near(SH.TILTS, cur.roll ?? 0), (v) => set('Shot tilt', { roll: +v }))),
            h('div', { class: 'mocap-ctl' }, bt('Other side', () => set('Other side', { side: -(cur.side || 1) })), bt('Shake on hits', () => set('Shake on hits', { shake: cur.shake ? undefined : 1 }), !!cur.shake),
              cur.f !== f ? bt(`Cut here (frame ${f + 1})`, () => { this.editShots(L, 'New shot', (l) => { const { cam, mv, ...x } = l[i]; l.push({ from: 35, el: 4, fit: 1, fov: 35, ...x, from: x.from > 60 ? 28 : 88, f }); return l; }); draw(); }) : null,
              q.length > 1 ? bt('Remove shot', () => { this.editShots(L, 'Remove shot', (l) => { l.splice(i, 1); if (!i) l[0].f = 0; return l; }); draw(); }) : null)] : []));
        const on = box.querySelector('.shot-list .on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      };
      if (at != null) app.timeline.setFrame(at); draw(); this.shotRefresh = draw; const un = app.timeline.onFrame; app.timeline.onFrame = () => { if (!app.timeline.playing) draw(); };
      dialog({ title: 'Camera shots', docked: true, body: h('div', {}, box, h('p', { class: 'hint' }, 'Turn the view yourself on any frame and that shot becomes your own. The camera keeps following the figure.')), actions: [{ label: 'Play', onClick: () => { app.timeline.setFrame(0); app.timeline.play(); return false; } }, { label: 'Done', primary: true }], onClose: () => { this.shotRefresh = null; app.timeline.onFrame = un; } });
    },
    async motionLibrary(backTo = null) {
      const e = this.poseTarget(); if (!e || e.rig !== 'human') { toast('Select a human figure first'); return; }
      let man;
      try { man = await (await fetch('vendor/mocap/manifest.json')).json(); } catch { toast('The motion library could not be loaded'); return; }
      const L = this.layer(), anim = app.doc.mode === 'animate'; if (anim) app.timeline.stop();
      const snap = this.snapshot(); e._preview = true;
      const DYN = 'Dynamic action', inGroup = (g) => (g === FAV ? man.filter((x) => favs.has(x.file)) : g === DYN ? man.filter((x) => x.dyn) : man.filter((x) => x.group === g));
      const FAV = '★ Favourites', favs = new Set(store.prefs.get('favMotions', [])), star = (m) => { if (favs.has(m.file)) favs.delete(m.file); else favs.add(m.file); store.prefs.set('favMotions', [...favs]); renderList(); };
      const all = [...new Set(man.map((m) => m.group))], pairs = all.filter((g) => g.startsWith('Two people')), groups = [FAV, DYN, ...pairs, ...all.filter((g) => !pairs.includes(g))]; // the energetic ones of every folder together, first
      let group = store.prefs.get('mocapGroup', DYN); if (!groups.includes(group) || (group === FAV && !favs.size)) group = DYN;
      let cur = null, bvh = null, track = null, ready = null, k = 0, timer = 0, busy = false, closed = false, go = false;
      // the partner in a two-person motion: another figure of this layer, a copy of this one, a
      // mannequin or a saved / downloaded model. `mateSel` says which, `swap` who plays which part
      let raw0 = null, mate = null, duo = null, swap = false, turned = false;
      const near = (x) => x !== e && x.rig === 'human' && x.fig && !x.data.hidden, others = () => [...runtimes.get(L).objs.values()].filter((x) => near(x) && !(mate && mate.made && mate.e === x));
      const stored = await store.listAssets().catch(() => []), presets = stored.filter((a) => a.kind === 'preset' && a.obj), models = stored.filter((a) => a.kind === 'model' && a.bytes && (AS.modelRigged(a) || a.autorig));
      const firstName = (e.data.modelId && L.models.get(e.data.modelId)?.name) || e.data.name || '';
      const usual = () => { const was = e.data.motion && e.data.motion.duo && others().find((x) => x.data.id === e.data.motion.duo.mate), x = was || others()[0]; if (x) return 'o:' + x.data.id; const last = store.prefs.get('mocapMate', ''); if (last && mateList().some(([, l]) => l.some(([v]) => v === last))) return last; const c = Object.entries(COUNTERPART).find(([n]) => firstName.startsWith(n)); return c ? 'f:' + c[1] : 'copy'; };
      const mateList = () => [['In the scene', others().map((x) => ['o:' + x.data.id, x.data.name || 'Figure'])], ['Add', [['copy', 'The same model again'], ...PAIR_FIGURES.map(([t, f]) => ['f:' + f, t])]], ['My models', presets.map((a) => ['p:' + a.id, a.name])], ['Downloaded', models.map((a) => ['a:' + a.id, a.name])]];
      let mateSel = null;
      // the new partner's data; a model's file goes into the layer (and out again when it isn't kept)
      const newMate = async () => {
        const id = uid(), [kind, key] = [mateSel.slice(0, 1), mateSel.slice(2)], files = [], file = (k, f) => { if (!L.models.has(k)) { L.models.set(k, { id: k, ...f }); files.push(k); } };
        if (mateSel !== 'copy' && kind === 'p') {
          const rec = presets.find((a) => a.id === key), o = JSON.parse(JSON.stringify(rec.obj)); for (const [k, f] of Object.entries(rec.files || {})) { const nk = o.modelId === k ? uid() : k; if (o.modelId === k) o.modelId = nk; file(nk, { ext: f.ext, name: f.name, real: f.real, fit: f.fit, blob: new Blob([f.bytes], { type: f.type || '' }) }); }
          return [Object.assign(o, { id, name: rec.name, motion: undefined }), files, false];
        }
        if (mateSel !== 'copy') {
          let rec = models.find((a) => kind === 'a' && a.id === key); if (!rec) { const lib = await (await fetch('vendor/lookalikes/manifest.json')).json(), q = lib.find((x) => x.file === key), res = await fetch('vendor/lookalikes/' + key); if (!q || !res.ok) throw new Error('model not found'); rec = { ...q, ext: 'glb', bytes: await res.arrayBuffer() }; }
          const mid = uid(); file(mid, { ext: rec.ext || 'glb', name: rec.name, real: true, ...(rec.fit ? { fit: rec.fit } : {}), blob: new Blob([rec.bytes]) });
          const o = { id, kind: 'model', modelId: mid, name: rec.name, pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1 }; for (const k of ['autorig', 'parts', 'faceTurn', 'armHints']) if (rec[k]) o[k] = rec[k];
          return [o, files, true];
        }
        const o = JSON.parse(JSON.stringify(e.data)); o.id = id; o.name = (o.name || 'Figure') + ' 2'; delete o.motion; delete o.attach; if (!o.color || o.color === e.data.color) o.color = '#a9bfe6'; return [o, files, false]; // (a little blue, so the two can be told apart)
      };
      const mateIn = async () => {
        if (mate) return; const rt = runtimes.get(L); if (!mateSel) mateSel = usual();
        let x = mateSel.startsWith('o:') ? rt.objs.get(mateSel.slice(2)) : null, made = false, files = [], fit = false; if (x && !near(x)) x = null;
        if (!x) {
          if (mateSel.startsWith('o:')) mateSel = 'copy'; let o; [o, files, fit] = await newMate(); made = true;
          L.scene3d.objects.push(o); try { await buildObject(L, rt, o); } catch (err) { gone(o.id, files); throw err; } attachAll(rt); x = rt.objs.get(o.id);
          if (!x || !x.fig || x.rig !== 'human') { gone(o.id, files); if (mateSel === 'copy') throw new Error('no partner figure'); toast('That model has no human skeleton, so it can’t play a motion', 4000); mateSel = 'copy'; return mateIn(); }
          if (fit) { x.node.updateMatrixWorld(true); const z = new T.Box3().setFromObject(x.node).getSize(new T.Vector3()), big = Math.max(z.x, z.y, z.z); if (big > 0 && (big > 6 || big < 0.25)) { o.scale = +(1.8 / big).toPrecision(4); syncObject(x); } }
        }
        mate = { e: x, made, files, old: JSON.stringify({ pos: x.data.pos, quat: x.data.quat, pose: x.data.pose }), fits: {}, track: null, ready: null }; x._preview = true;
        x.data.pos = e.data.pos.slice(); x.data.quat = e.data.quat.slice(); e._pair = x.data.id; x._pair = e.data.id;
      };
      const gone = (id, files = []) => { for (const k of files) L.models.delete(k); const rt = runtimes.get(L), x = rt.objs.get(id); if (x) { x.node.removeFromParent(); rt.objs.delete(id); } L.scene3d.objects = L.scene3d.objects.filter((o) => o.id !== id); };
      // fists in a fight, hands closed round the hilt in a sword fight
      const holds = (m) => m.hand || (m.group === 'Two people: fights' ? 'Fist' : m.group === SWORDS || m.prop ? 'Grip' : undefined), SWORDS = 'Two people: sword fights';
      // what a motion is done with, hand by hand (a figure that already holds something there keeps it)
      const PROPS = { sword: [['sword', 'R']], shield: [['roundshield', 'L'], ['sword', 'R']], shieldL: [['roundshield', 'L']], shieldR: [['roundshield', 'R']], pistol: [['pistol', 'R']], rifle: [['rifle', 'R']], bow: [['bow', 'L']], axe: [['axe', 'R']], hammer: [['hammer', 'R']], katana: [['katana', 'R']], twin: [['sword', 'R'], ['sword', 'L']] }, propOf = (m) => PROPS[m.prop || (m.group === SWORDS ? 'sword' : '')];
      let blades = [], bladeSel = store.prefs.get('mocapSwords', 'fit');
      let bladeRun = 0;
      const bladesOut = () => { bladeRun++; for (const id of blades) gone(id); blades = []; };
      const bladesIn = async () => {
        bladesOut(); const want = cur && propOf(cur); if (!want || (cur.duo && !mate) || bladeSel === 'none') return; const run = bladeRun, rt = runtimes.get(L), blade = bladeSel === 'fit' ? (cur.duo && /^sword |^struck|^cut down|^pushed|^low dodge/i.test(cur.title) ? 'katana' : 'longsword') : bladeSel;
        for (const x of cur.duo ? [e, mate.e] : [e]) for (const [what, side] of want) {
          if (L.scene3d.objects.some((o) => o.attach && o.attach.to === x.data.id && (o.attach.side === side || o.attach.part === 'hand' + side))) continue;
          const kind = what === 'sword' || (what === 'katana' && bladeSel !== 'fit') ? blade : what, W = WD.WEAPONS[kind], o = { id: uid(), kind: 'weapon', weapon: kind, name: W.label, scale: +(x.fig.H / 1.72).toPrecision(4), color: '#cccccc', attach: { to: x.data.id, side }, ...gripIn(x.fig, side, kind) };
          L.scene3d.objects.push(o); blades.push(o.id); await buildObject(L, rt, o);
          if (run !== bladeRun) { gone(o.id); return; } // another choice came in meanwhile
        }
        attachAll(rt);
      };
      const mateOut = () => { bladesOut(); const q = mate; mate = null; duo = null; delete e._pair; if (!q) return; q.e._preview = false; delete q.e._pair; if (q.made) gone(q.e.data.id, q.files); else { Object.assign(q.e.data, JSON.parse(q.old)); syncObject(q.e); } };
      // each figure's share of the frame of the pair: scale and middle in its own heights
      const share = (x) => { const k = realSize(e) / realSize(x), g = x === e ? -1 : 1, f = duo.meet || [0, 0]; return { yaw: duo.yaw, s: duo.s * k, place: [(duo.mid[0] + g * f[0]) * k / x.fig.H, (duo.mid[1] + g * f[1]) * k / x.fig.H], ...(cur && cur.heads ? { heads: 1 } : {}) }; };
      const fits = {}; // what is played: the poses with the path over the floor worked out for them
      const HARD = new Set(['Fighting', 'Acrobatics & parkour', 'Jumping', 'Sports']); let punch = false, beat = null;
      // the clip as it would go on the timeline; the slider and `k` run over its own length
      const cut = () => ({ from: beat ? beat.from : 0, to: beat ? beat.to : bvh.frames.length - 1, ft: bvh.frameTime, ...(punch && beat && beat.tm ? { tm: beat.tm } : {}), ...(duo ? { duo: share(e) } : go ? { travel: true } : {}) });
      const len = () => motionSpan(cut()).n;
      const poseNow = (P = ready || track, F = fits, x = null) => {
        const N = len(), t = F.poses === P ? F.t : (F.poses = P, F.t = { poses: P });
        const m = cut(); if (x) m.duo = share(x); const at = (x) => clipPose(t, m, { i: 0, u: x, k: recorded(m, x) });
        if (k <= N - 1) return at(k); const w = clamp((k - N + 1) / gap(), 0, 1); return mixPose(at(N - 1), at(0), w * w * (3 - 2 * w)); // round again without a jump
      };
      const gap = () => Math.max(1, 0.35 / bvh.frameTime);
      // the camera while it plays here, and what goes on the timeline with it
      const camPref = () => (cur && cur.duo ? 'mocapCam2' : 'mocapCam'), camNow = () => store.prefs.get(camPref(), cur && cur.duo ? 'follow' : 'mine'); let cam = store.prefs.get('mocapCam', 'mine'), seed = 1, pv = null; const V = 24;
      const film = () => {
        L._shotPrev = cam !== 'mine'; L._shot = null; if (!L._shotPrev || !SH.moves.size) return;
        const m = { ...cut(), start: 0, speed: 1 }, n = Math.max(2, Math.round(len() * m.ft * V)), key = [cur.file, turned, mateSel, cam, seed, JSON.stringify([m.from, m.to, !!m.tm, m.travel]), !!duo].join('|');
        if (!pv || pv.key !== key) {
          const part = (x, tr, mm) => ({ e: x, pose: (f) => { const u = Math.min(len() - 1, f / V / m.ft); return clipPose({ poses: tr }, mm, { i: 0, u, k: recorded(mm, u) }); }, hits: hitFrames(x, { poses: tr, ft: m.ft, beats: beat }, mm, V) });
          const S = subjectFrom([part(e, track, m), ...(duo ? [part(mate.e, mate.track, { ...m, duo: share(mate.e) })] : [])], V, n, 130); pv = { key, S, shots: this.shotsFor(S, cam, 0, n, seed, !!duo) };
        }
        if (pv.shots.length) L._shot = SH.shotCamera(pv.S, pv.shots, Math.min(n - 1, k * m.ft * V), app.doc.width / app.doc.height);
      };
      const show = () => {
        if (!bvh || !track || busy) return; busy = true;
        try { film(); e.data.pose = poseNow(); if (ready) syncObject(e); else settlePose(e); if (duo && mate.track) { mate.e.data.pose = poseNow(mate.ready || mate.track, mate.fits, mate.e); syncObject(mate.e); } this.redraw(this.previewScale()); } catch (err) { toast(err.message, 4000); }
        busy = false; const n = Math.ceil(len()), f = Math.min(n - 1, Math.round(k)); slider.max = String(n - 1); slider.value = String(f); label.textContent = `${(f * bvh.frameTime).toFixed(1)} of ${((n - 1) * bvh.frameTime).toFixed(1)} s`;
      };
      const stop = () => { if (timer) cancelAnimationFrame(timer); timer = 0; playBtn.textContent = '▶ Play'; if (bvh && track) k = Math.min(len() - 1, Math.round(k)); };
      const play = () => {
        if (!bvh || !track) return; if (timer) { stop(); show(); return; }
        playBtn.textContent = '❚❚ Pause';
        let last = performance.now();
        const step = (now) => {
          if (closed || !timer) return; timer = requestAnimationFrame(step);
          const dt = Math.min(0.25, Math.max(0, (now - last) / 1000)); last = now; k += dt * (+speed.value || 1) / bvh.frameTime;
          const L2 = len() - 1 + gap(); if (k >= L2) k %= L2; show();
        };
        timer = requestAnimationFrame(step);
      };
      const prepare = async () => { ready = null; const tr = track; const r = await settleTrack(e, tr, () => tr !== track || closed); if (r && tr === track) ready = r; const q = mate; if (duo && q && q.track && tr === track) { const w = q.track, r2 = await settleTrack(q.e, w, () => q !== mate || w !== q.track || closed); if (r2 && q.track === w) q.ready = r2; } };
      const pick = async (m) => { // (the little figures rest while a motion loads)
        pics.hold = m; title.textContent = 'Loading “' + m.title + '”…'; try { await load(m); } finally { if (pics.hold === m) { pics.hold = null; title.textContent = m.title; } }
      };
      const load = async (m) => {
        stop(); cur = m; track = null; ready = null; mark(); cam = camNow(); camSel.value = cam; camAgain();
        const off = () => cur !== m || closed; if (!m.duo) mateOut();
        try {
          let v = await mocapBVH(m.file), v2 = m.duo && await mocapBVH(m.duo); if (off()) return;
          if (m.duo) {
            duo = null; await mateIn(); if (!off()) await bladesIn(); if (off()) { if (closed) mateOut(); return; }
            // the taller figure gets the taller performer's part; "Swap parts" turns that round
            const size = (x) => x.fig.H * realSize(x), by = size(mate.e) / size(e), was = m.tall ? (m.tall === 'a' ? 0.9 : 1.1) : M.bvhHeight(v2) / M.bvhHeight(v);
            turned = swap !== ((by > 1.03 && was < 0.97) || (by < 0.97 && was > 1.03)); if (turned) [v, v2] = [v2, v];
          }
          bvh = v;
          if (m.duo) {
            mate.track = mate.ready = null; mate.bvh = v2; duo = M.duoFrame(v, v2, e.fig, mate.e.fig, { heads: !!m.heads, r: realSize(mate.e) / realSize(e) });
            const w = await M.bvhTrackAsync(v2, mate.e.fig, { hand: holds(m), duo: share(mate.e) }, off); if (!w || off()) return; mate.track = mate.raw = w;
          }
          const had = m.duo ? null : motionTracks.get(motionKey(e, m)), t = had ? had.poses : await M.bvhTrackAsync(bvh, e.fig, { hand: holds(m), noFeet: !!m.noFeet, duo: m.duo ? share(e) : null }, off); if (!t || off()) return;
          track = raw0 = t; if (!m.duo) await bladesIn(); if (off()) { if (closed) bladesOut(); return; }
          if (!m.duo && !had && TWO_HANDS.test(m.prop)) { const g = await gripBoth(e, t, v.frameTime, off); if (!g || off()) return; track = g; }
          if (m.duo) {
            const C = await touchesOf(...(turned ? [m.duo, m.file] : [m.file, m.duo]), v, v2, e.fig, duo.yaw, off); if (!C || off()) return; const at0 = (x) => share(x).place;
            if (!m.heads) duo.meet = TC.stepIn(C, [asPair(e, t, at0(e)), asPair(mate.e, mate.raw, at0(mate.e))], M.jointsOf);
            duo.meet ||= M.duoMeet(duo, e.fig, t, mate.e.fig, mate.track, realSize(mate.e) / realSize(e));
            const r = await fitPair(C, e, t, at0(e), mate.e, mate.raw, at0(mate.e), v.frameTime, m.heads, off, holds(m) === 'Grip'); if (!r || off()) return; [track, mate.track] = r;
          }
          if (had) ready = t; beat = beatsOf(e, had || { poses: raw0, ft: bvh.frameTime }); punch = !m.duo && !!m.dyn && HARD.has(m.group); if (m.duo) { const b2 = beatsOf(mate.e, { poses: mate.raw, ft: bvh.frameTime }); beat = { from: Math.min(beat.from, b2.from), to: Math.max(beat.to, b2.to), tm: null }; } punchRow.style.display = goRow.style.display = m.duo ? 'none' : ''; punchRow.querySelector('.switch').classList.toggle('on', punch);
        } catch (err) { console.warn('motion', err); toast('Could not load this motion: ' + err.message, 4000); return; }
        go = false; if (!m.duo) go = pathOf({ poses: track }, cut()).size < 1.3; goRow.querySelector('.switch').classList.toggle('on', go);
        mateRow.style.display = m.duo ? '' : 'none'; bladeRow.style.display = propOf(m) ? '' : 'none'; if (m.duo) mateMenu();
        k = 0; player.style.display = ''; title.textContent = m.title; show();
        // plays as soon as the arms are sorted out, which is a moment; a slow device starts without
        if (!ready) await Promise.race([prepare(), new Promise((r) => setTimeout(r, 900))]); if (!off() && !timer) { show(); play(); }
      };
      let typing = false;
      const find = h('input', { class: 'text-in', type: 'search', placeholder: 'Search all motions', autocapitalize: 'off' });
      find.oninput = () => { typing = true; renderList(); typing = false; list.scrollTop = 0; };
      const tabs = h('div', { class: 'mocap-tabs' }), list = h('div', { class: 'mocap-list' }), pics = new Previews(list); loadPreviews();
      const mark = () => { for (const x of list.children) x.classList.toggle('on', !!cur && x.dataset.file === cur.file); };
      const renderList = () => {
        tabs.innerHTML = ''; const keepY = list.scrollTop; pics.clear(); list.innerHTML = '';
        const words = find.value.toLowerCase().split(/\s+/).filter(Boolean);
        const sel = h('select', { class: 'text-in' }, ...groups.map((g) => h('option', { value: g, selected: g === group }, `${g} (${inGroup(g).length})`)));
        sel.onchange = () => { group = sel.value; find.value = ''; store.prefs.set('mocapGroup', group); renderList(); list.scrollTop = 0; };
        tabs.append(sel, find);
        const hits = words.length ? man.filter((x) => words.every((w) => (x.title + ' ' + x.group + (x.dyn ? ' dynamic action' : '')).toLowerCase().includes(w))) : inGroup(group);
        for (const m of hits) list.append(h('div', { class: 'mocap-item' + (cur === m ? ' on' : ''), 'data-file': m.file }, h('button', { class: 'mocap-go', onclick: () => pick(m) }, pics.canvas(m), h('span', {}, m.title, h('small', {}, words.length ? m.group : m.seconds + ' s'))), h('button', { class: 'mocap-star' + (favs.has(m.file) ? ' on' : ''), title: 'Favourite', 'aria-label': 'Favourite ' + m.title, 'aria-pressed': String(favs.has(m.file)), onclick: () => star(m) }, favs.has(m.file) ? '★' : '☆')));
        if (!hits.length) list.append(h('p', { class: 'hint' }, words.length ? 'No motion with that name.' : 'Tap the ☆ next to a motion to keep it here.'));
        list.scrollTop = keepY; if (typing) find.focus({ preventScroll: true });
      };
      const title = h('b', {}, ''), label = h('span', { class: 'hint' }, '');
      const slider = h('input', { type: 'range', min: 0, max: 1, step: 1, value: '0', style: { width: '100%' } });
      slider.oninput = () => { stop(); k = +slider.value; show(); };
      const playBtn = h('button', { class: 'small-btn on', onclick: play }, '▶ Play');
      const speed = h('select', { class: 'text-in', style: { width: 'auto' } }, ...[['0.25', '¼ speed'], ['0.5', '½ speed'], ['1', 'Normal speed']].map(([v, t]) => h('option', { value: v, selected: v === '1' }, t)));
      const goRow = switchRow('Move across the floor', false, (v) => { go = v; show(); });
      const camSel = h('select', { class: 'text-in', title: 'Camera', style: { flex: 1 } }), camRow = h('div', { class: 'mocap-ctl' }, h('span', {}, 'Camera'), camSel, h('button', { class: 'small-btn', title: 'Another version of these shots', onclick: () => { seed++; if (timer) k = 0; show(); } }, 'Another take'));
      const camAgain = () => { camRow.lastChild.style.display = cam === 'mine' || cam === 'follow' ? 'none' : ''; };
      SH.loadMoves().catch(() => {}).then(() => { camSel.replaceChildren(...[['mine', 'As it is now'], ['follow', 'Keep it all in view'], ['cuts', 'Action cuts (a new angle on each hit)'], ...SH.moveGroups().map((g) => [g, g + ' (film move)'])].map(([v, t]) => h('option', { value: v, selected: v === cam }, t))); camAgain(); if (track) show(); });
      camSel.onchange = () => { cam = camSel.value; seed = 1; store.prefs.set(camPref(), cam); camAgain(); k = 0; show(); if (track && !timer) play(); };
      const punchRow = switchRow('Impact timing (no pauses, hits hold)', false, (v) => { const w = k / Math.max(1, len() - 1); punch = v; k = w * (len() - 1); show(); });
      const mateSelect = h('select', { class: 'text-in', title: 'Who plays the second part', 'aria-label': 'Second figure', style: { flex: 1 } });
      const mateMenu = () => mateSelect.replaceChildren(...mateList().filter(([, l]) => l.length).map(([g, l]) => h('optgroup', { label: g }, ...l.map(([v, t]) => h('option', { value: v, selected: v === mateSel }, t)))));
      const again = async (fn) => { if (!cur || !cur.duo || changing) return; changing = true; mateRow.classList.add('busy'); stop(); fn(); try { await pick(cur); } finally { changing = false; mateRow.classList.remove('busy'); } }; let changing = false;
      mateSelect.onchange = () => again(() => { mateOut(); mateSel = mateSelect.value; if (!mateSel.startsWith('o:')) store.prefs.set('mocapMate', mateSel); });
      const mateRow = h('div', { class: 'mocap-ctl mocap-mate', style: { display: 'none' } }, h('span', {}, 'Second figure'), mateSelect, h('button', { class: 'small-btn', title: 'The two figures trade parts', onclick: () => again(() => { swap = !swap; }) }, '⇄ Swap parts'));
      const bladeSelect = h('select', { class: 'text-in', title: 'What they fight with', style: { flex: 1 } }, ...[['fit', 'What suits the motion'], ['katana', 'Katana'], ['longsword', 'Longsword'], ['energysword', 'Energy sword'], ['none', 'Empty hands']].map(([v, t]) => h('option', { value: v, selected: v === bladeSel }, t)));
      bladeSelect.onchange = async () => { bladeSel = bladeSelect.value; store.prefs.set('mocapSwords', bladeSel); try { await bladesIn(); } catch (err) { console.warn('swords', err); } show(); };
      const bladeRow = h('div', { class: 'mocap-ctl', style: { display: 'none' } }, h('span', {}, 'Weapons'), bladeSelect);
      const player = h('div', { class: 'mocap-player', style: { display: 'none' } }, title, slider, h('div', { class: 'mocap-ctl' }, playBtn, speed, label), mateRow, bladeRow, camRow, punchRow, goRow);
      renderList();
      let hide = store.prefs.get('motionPrivate', true);
      const back = (keepMate = false) => { stop(); closed = true; L._shotPrev = false; L._shot = null; e._preview = false; if (!keepMate) mateOut(); const s0 = JSON.parse(snap); e.data.pose = s0.objects.find((x) => x.id === e.data.id)?.pose || {}; syncObject(e); };
      const clip = (start) => ({ file: duo && turned ? cur.duo : cur.file, title: cur.title, start, ...cut(), speed: +speed.value || 1, n: bvh.frames.length, ...(holds(cur) ? { hand: holds(cur) } : {}), ...(cur.noFeet ? { noFeet: true } : {}), ...(!cur.duo && TWO_HANDS.test(cur.prop) ? { hilt: 1 } : {}) });
      const toTimeline = async () => {
        if (!cur || !bvh || !track) { toast(cur ? 'One moment, the motion is loading' : 'Pick a motion first'); return false; }
        const done = ready, raw = track, q = duo ? mate : null, start = !anim ? 0 : e.data.motion ? e.data.motion.start : app.doc.playhead, m = clip(start), m2 = q ? { ...m, file: turned ? cur.file : cur.duo, duo: share(q.e) } : null;
        // the shots, timed for the timeline they go on
        const fps = anim ? app.doc.anim.fps : 24, total = motionLen(m, fps); let shots = null;
        if (cam !== 'mine' && SH.moves.size) { const part = (x, tr, mm) => ({ e: x, pose: (f) => clipPose({ poses: tr }, mm, motionAt(mm, f, fps)), hits: hitFrames(x, { poses: tr, ft: m.ft, beats: beat }, mm, fps) }); shots = this.shotsFor(subjectFrom([part(e, raw, m), ...(q ? [part(q.e, q.track, m2)] : [])], fps, start + total, 130), cam, start, total, seed, !!q); }
        if (q) { m.duo.mate = q.e.data.id; m2.duo.mate = e.data.id; } back(true);
        if (!anim) { const scene = JSON.parse(JSON.stringify(L.scene3d)); delete scene.shots; if (shots) { scene.camFree = scene.camera; scene.shots = shots; } const put = [[e.data.id, m]], lent = q && q.made ? q.files.map((k) => [k, L.models.get(k)]) : []; if (q) put.push([q.e.data.id, m2]); mateOut(); for (const [k, f] of lent) L.models.set(k, f); try { await motionCanvas(app, L, scene, put, hide); } finally { for (const [k] of lent) L.models.delete(k); } return; }
        e.data.motion = m; e.data.hidden = false; delete e._pair; if (q) { q.e._preview = false; delete q.e._pair; q.e.data.motion = m2; q.e.data.hidden = false; q.e._mt = null; q.e._mkey = motionKey(q.e); if (q.ready) keepTrack(q.e._mkey, { file: m2.file, poses: q.ready, ft: m.ft, raw: q.raw, fitted: true }); else q.e._mkey = null; }
        // what was fitted for the preview is what plays
        if (raw) { e._mkey = motionKey(e); e._mt = null; if (done) keepTrack(e._mkey, { file: m.file, poses: done, ft: m.ft, ...(q ? { raw: raw0, fitted: true } : {}) }); else e._mkey = null; }
        const a = app.doc.anim, end = m.start + motionLen(m, a.fps); if (end > a.length) a.length = end;
        if (shots) { const s = L.scene3d; if (!(s.shots || []).length) s.camFree = JSON.parse(JSON.stringify(s.camera)); s.shots = [...(s.shots || []).filter((x) => x.f < start || x.f >= end), ...shots].sort((x, y) => x.f - y.f); L._sc = null; }
        if (hide !== !!L.private) this.setPrivate(L, hide, true);
        L.visible = true; app.doc.playhead = m.start;
        this.commit('Motion: ' + m.title, snap); app.changed(); this.panelRefresh(); app.timeline.build(); app.timeline.scrollIntoView();
        this.redraw(1); if (backTo) app.setTool(backTo); app.requestRender(); app.timeline.play();
        toast(`“${m.title}” is on the timeline (${motionLen(m, a.fps)} frames). Draw over it on a track above; tap its clip for trim and speed.`, 5000);
      };
      dialog({ title: `Motion library (${man.length} motions)`, docked: true, body: h('div', {}, h('p', { class: 'hint' }, anim ? 'Add a motion and it plays on the timeline like a video to draw over.' : 'Play a motion as an animation to draw over, or stop on a frame and keep the pose.'), tabs, list, player, switchRow('Hide it from the time-lapse', hide, (v) => { hide = v; store.prefs.set('motionPrivate', v); }), switchRow('Keep arms out of the body', store.prefs.get('armsOut', true), (v) => { store.prefs.set('armsOut', v); ready = null; if (track) { show(); prepare(); } }), h('button', { class: 'link-btn', onclick: async () => { const L2 = await import('./learn/learn.js'); L2.creditsDialog(); } }, 'Where the motions come from')), actions: [
        { label: 'Cancel', onClick: () => { back(); this.redraw(1); if (backTo) app.setTool(backTo); } },
        { label: 'Keep pose', onClick: () => { if (!bvh || !track) { toast('Pick a motion first'); return false; } stop(); show(); closed = true; if (L._shot && !anim) L.scene3d.camera = { ...L._shot }; L._shotPrev = false; L._shot = null; e._preview = false; delete e.data.motion; delete e._pair; if (duo) { mate.e._preview = false; delete mate.e._pair; delete mate.e.data.motion; } this.syncGizmo(); this.commit(cur ? 'Pose from ' + cur.title : 'Motion', snap); this.redraw(1); if (anim) app.timeline.refresh(); } },
        { label: anim ? 'Add to timeline' : 'Play in an animation', primary: true, onClick: toTimeline },
      ], onClose: () => { if (!closed) { back(); this.redraw(1); } } });
    },
    // ── motions on the timeline ──
    // ＋ Motion on the timeline: a figure (one is added when there is none), then the library
    async addMotion() {
      const d = app.doc, was = app.tool; app.timeline.stop();
      if (!layers3D(d).length) await add3DLayer(app, true); else if (app.tool !== '3d') app.setTool('3d');
      const L = this.layer(); if (!L) return; await render3D(L, d, 1);
      const human = () => [...runtimes.get(L).objs.values()].filter((x) => x.rig === 'human' && x.fig);
      if (!human().length) {
        const ok = await new Promise((res) => {
          const pickOne = async (file) => { dlg.close('ok'); try { const man = await (await fetch('vendor/lookalikes/manifest.json')).json(), rec = man.find((x) => x.file === file); await this.addAssetModel({ ...rec, ext: 'glb', bytes: await (await fetch('vendor/lookalikes/' + file)).arrayBuffer() }); res(true); } catch (err) { toast('Could not add the figure: ' + err.message, 4000); res(false); } };
          const dlg = dialog({ title: 'Who plays the motion?', body: h('div', { class: 'lib3d-grid' }, ...PAIR_FIGURES.map(([t, f]) => h('button', { class: 'lib3d-item', onclick: () => pickOne(f) }, t))), actions: [{ label: 'Cancel' }], onClose: (v) => { if (v !== 'ok') res(false); } });
        });
        if (!ok || !human().length) return;
      }
      const s = this.selEntry(); if (!s || s.rig !== 'human') this.sel = human()[0].data.id;
      if (was !== '3d') closeFloat('3d'); // more room; afterwards you are back with the tool you were drawing with
      this.motionLibrary(was === '3d' ? null : was);
    },
    setPrivate(L, v, quiet) {
      L.private = !!v; if (L.private && app.tlapse) app.tlapse.privatized(L);
      app.changed(); app.timeline.refresh(); if (this.layer() === L && !this.off) this.panelRefresh();
      if (!quiet) toast(v ? 'Hidden from the time-lapse' : 'Recorded in the time-lapse again');
    },
    motionNote() { const e = this.selEntry(); this.motionHit = false; toast(`This figure plays “${e && e.data.motion ? e.data.motion.title : 'a motion'}”. To pose it by hand: 3D panel › Pose › Keep this frame as a pose.`, 4500); },
    // before posing by hand: a figure that plays a motion keeps the pose on screen and stops playing
    async motionFree() {
      const e = this.poseTarget(), L = this.layer(); if (!e || !e.data.motion) return true;
      const ok = await new Promise((res) => dialog({ title: `Stop “${e.data.motion.title}”?`, body: h('p', { class: 'hint' }, 'This figure plays a motion on the timeline. To pose it by hand, its motion is taken off and the pose on screen is kept. Undo brings it back.'), actions: [{ label: 'Cancel', value: false }, { label: 'Stop and pose', primary: true, value: true }], onClose: (v) => res(v === true) }));
      if (ok) this.endMotion(L, e.data.id, true); return ok;
    },
    // a change to a clip as one undo step (from the timeline too, whatever tool is in use)
    editMotion(L, id, label, fn, before = JSON.stringify(L.scene3d)) {
      const o = L.scene3d.objects.find((x) => x.id === id); if (!o) return;
      const m9 = o.motion; const o2 = o.motion && o.motion.duo && L.scene3d.objects.find((x) => x.id === o.motion.duo.mate), two = o2 && o2.motion && o2.motion.duo; // a partner goes along
      if (o.motion) { o.motion = { ...o.motion }; fn(o.motion, o); if (two) { if (!o.motion) { fn(o2.motion, o2); const e2 = runtimes.get(L) && runtimes.get(L).objs.get(o2.id); if (e2) { e2._mkey = null; syncObject(e2); } } else { o2.motion = { ...o2.motion }; for (const k of DUO_SAME) if (o.motion[k] === undefined) delete o2.motion[k]; else o2.motion[k] = o.motion[k]; } } if (o.motion) { const a = app.doc.anim, end = o.motion.start + motionLen(o.motion, a.fps); if (end > a.length) a.length = end; } }
      if (m9 && o.motion && (L.scene3d.shots || []).length && o.motion.start !== m9.start) { const n9 = m9.start + motionLen(m9, app.doc.anim.fps), by = o.motion.start - m9.start; L.scene3d.shots = L.scene3d.shots.map((q) => (q.f >= m9.start && q.f < n9 ? { ...q, f: q.f + by } : q)).sort((x, y) => x.f - y.f); L._sc = null; } // its shots go along
      const after = JSON.stringify(L.scene3d); if (after !== before) { u3d(L).redo.length = 0; app.history.push(this.cmd3d(L, label, before, after, true)); }
      L._mf = null; app.changed(); app.timeline.build(); app.requestRender(); if (this.layer() === L && !this.off) { this.panelRefresh(); this.redraw(1); }
    },
    endMotion(L, id, keep) {
      this.editMotion(L, id, keep ? 'Keep frame as pose' : 'Remove motion', (m, o) => { delete o.motion; if (!keep) o.pose = {}; });
      const rt = runtimes.get(L), e = rt && rt.objs.get(id); if (e) { e._mkey = null; syncObject(e); render3D(L, app.doc, 1).then(() => app.requestRender()); }
    },
    motionDialog(L, id) {
      const o = L.scene3d.objects.find((x) => x.id === id); if (!o || !o.motion) return;
      const a = app.doc.anim, before = JSON.stringify(L.scene3d), m0 = o.motion, m = { ...m0 }, total = m.n * m.ft, sec = (v) => v.toFixed(1) + ' s';
      const info = h('p', { class: 'hint' });
      const pair = () => { const o2 = m0.duo && L.scene3d.objects.find((x) => x.id === m0.duo.mate); if (o2 && o2.motion && o2.motion.duo) { o2.motion = { ...o2.motion }; for (const k of DUO_SAME) if (o.motion[k] === undefined) delete o2.motion[k]; else o2.motion[k] = o.motion[k]; } };
      const show = (end) => { o.motion = { ...m }; pair(); info.textContent = `Plays on frames ${m.start + 1}–${m.start + motionLen(m, a.fps)} (${(motionLen(m, a.fps) / a.fps).toFixed(1)} s at ${a.fps} fps).`; app.timeline.stop(); app.doc.playhead = clamp(end ? m.start + motionLen(m, a.fps) - 1 : m.start, 0, a.length - 1); L._mf = null; app.timeline.refreshSoon(); app.requestRender(); };
      show(false);
      let done = false; const put = () => { done = true; o.motion = m0; pair(); };
      const dlg = dialog({ title: m.title, docked: true, body: h('div', {}, info,
        field('Starts on frame', { min: 1, max: Math.max(a.length, m.start + 1), step: 1, value: m.start + 1, fmt: (v) => v, onInput: (v) => { m.start = v - 1; show(false); } }),
        field('Trim the start', { min: 0, max: total, step: 0.1, value: m.from * m.ft, fmt: sec, onInput: (v) => { m.from = clamp(Math.round(v / m.ft), 0, m.to); show(false); } }),
        field('Trim the end', { min: 0, max: total, step: 0.1, value: (m.to + 1) * m.ft, fmt: sec, onInput: (v) => { m.to = clamp(Math.round(v / m.ft) - 1, m.from, m.n - 1); show(true); } }),
        field('Repeat', { min: 1, max: 20, step: 1, value: m.repeat || 1, fmt: (v) => v + '×', onInput: (v) => { m.repeat = v; show(false); } }),
        field('Speed', { min: 0.1, max: 2, step: 0.05, value: m.speed || 1, fmt: (v) => v.toFixed(2) + '×', onInput: (v) => { m.speed = v; show(false); } }),
        m0.duo ? null : switchRow('Impact timing (no pauses, hits hold)', !!m.tm, (v) => {
          if (!v) { delete m.tm; show(false); return; }
          const rt = runtimes.get(L), e = rt && rt.objs.get(id), t = e && e.fig && motionTrack(e); if (!t) { toast('One moment, the motion is loading'); return; } m.tm = beatsOf(e, t).tm; if (!m.tm) delete m.tm; show(false); }),
        m0.duo ? null : switchRow('Move across the floor', !!m.travel, (v) => { if (v) m.travel = true; else delete m.travel; show(false); }),
        switchRow('Smooth playback (moves between the frames)', store.prefs.get('motionSmooth', true), (v) => store.prefs.set('motionSmooth', v)),
        switchRow('Hide from the time-lapse', !!L.private, (v) => { store.prefs.set('motionPrivate', v); this.setPrivate(L, v, true); }),
        switchRow('Leave out of exports (GIF, video, frames)', !!L.draft, (v) => { L.draft = v; app.changed(); app.timeline.refresh(); }),
        h('div', { class: 'lib3d-grid' },
          h('button', { class: 'lib3d-item', onclick: async () => { put(); dlg.close(); this.selectFromTimeline(L, id); await render3D(L, app.doc, 1); this.motionLibrary(); } }, 'Another motion…'),
          h('button', { class: 'lib3d-item', onclick: () => { put(); dlg.close(); this.endMotion(L, id, true); } }, 'Keep this frame as a pose'),
          h('button', { class: 'lib3d-item', onclick: () => { put(); dlg.close(); this.endMotion(L, id, false); } }, 'Remove the motion'))),
      actions: [{ label: 'Cancel', onClick: () => { put(); L._mf = null; app.timeline.refresh(); app.requestRender(); } }, { label: 'Done', primary: true, onClick: () => { put(); this.editMotion(L, id, 'Edit motion', (x) => { delete x.travel; delete x.tm; Object.assign(x, m); }, before); } }],
      onClose: () => { if (!done) { put(); L._mf = null; app.timeline.refresh(); app.requestRender(); } } });
    },
    bvhMenu() {
      const e = this.poseTarget(); if (!e || e.rig !== 'human') return;
      dialog({ title: 'BVH poses', body: h('p', { class: 'hint' }, 'BVH is the open pose format Clip Studio Paint imports (File › Import › 3D data), and Mixamo, Blender and most pose libraries export. Multi-frame files become numbered poses to choose from.'), actions: [
        { label: 'Cancel' },
        { label: 'Export pose (.bvh)', onClick: async () => { const { download } = await import('./util.js'); download(new Blob([M.exportBVH(e.fig, e.data.pose || {})], { type: 'text/plain' }), (e.data.name || 'pose').replace(/[^\w -]+/g, '') + '.bvh'); } },
        { label: 'Import BVH…', primary: true, onClick: () => this.importBVH(e) },
      ] });
    },
    // Clip Studio poses: the pose materials of a Material folder zip (or loose .pose files),
    // fitted joint by joint onto the selected figure
    async importCsp() {
      const files = await pickFile('.zip,.pose,.bodyproportion', true);
      if (!files.length) return 0;
      toast('Reading Clip Studio materials…', 60000);
      try {
        const r = await importCspFiles(files, (n, total) => { if (n % 10 === 0 || n === total) toast(`Reading Clip Studio materials… ${n} / ${total}`, 60000); });
        toast(r.poses || r.bodies ? `Imported ${r.poses} pose${r.poses === 1 ? '' : 's'}${r.bodies ? ` and ${r.bodies} body type${r.bodies === 1 ? '' : 's'}` : ''}` : 'No Clip Studio poses or body types found in that file', 4500);
        return r.poses + r.bodies;
      } catch (e) { console.error(e); toast('Could not read that: ' + e.message, 5000); return 0; }
    },
    // the Clip Studio pose library, laid out like Clip Studio's Material panel: a folder tree
    // (All poses · your folders · Download › one folder per downloaded set) beside the poses
    async cspPoseMenu() {
      if (!(await this.motionFree())) return;
      const e = this.poseTarget();
      if (!e || e.rig !== 'human') {
        const sel = this.selEntry();
        toast(sel && sel.data.kind === 'model' && !sel.joints ? 'This model has no skeleton yet: 3D panel › Pose › Make posable (auto-rig), then try again' : 'Select a figure or a posable model first (＋ Models › Female / Male figure)', 5000);
        return;
      }
      const list = await importedCsp('csppose');
      const snap = this.snapshot(), urls = [], thumbs = new Map();
      const thumbUrl = (r) => { if (!r.thumb) return null; if (!thumbs.has(r.id)) { const u = URL.createObjectURL(store.toBlob(r.thumb)); urls.push(u); thumbs.set(r.id, u); } return thumbs.get(r.id); };
      let mirror = !!store.prefs.get('cspMirror', false), curRec = null, query = '';
      let where = store.prefs.get('cspFolder', 'all');
      const myFolders = () => [...new Set([...store.prefs.get('cspFolders', []), ...list.map((r) => r.folder).filter(Boolean)])];
      const setOf = (r) => r.set || 'Poses';
      const inFolder = (r, f) => f === 'all' || (f.startsWith('my:') ? r.folder === f.slice(3) : !r.folder && 'dl:' + setOf(r) === f);
      // a short English gloss for Japanese pack names (Clip Studio Assets packs are often Japanese)
      const gloss = cspGloss;
      const label = (r) => (r.set && r.name.startsWith(r.set + ' · ') ? 'Pose ' + r.name.slice(r.set.length + 3) : r.name);
      const put = (r) => {
        try { const ps = M.retargetCSP(r.data, e.fig); e.data.pose = mirror ? M.mirrorStored(ps) : ps; settlePose(e); this.redraw(this.previewScale()); return true; }
        catch (err) { console.error(err); toast('Could not apply that pose: ' + err.message, 4000); return false; }
      };
      const save = (r) => store.putAsset(r);
      const side = h('div', { class: 'csp-tree' }), main = h('div', { class: 'csp-main' }), grid = h('div', { class: 'lib3d-grid' });
      const head = h('div', { class: 'csp-head' });
      const search = h('input', { type: 'search', placeholder: 'Search all poses', class: 'csp-search' });
      search.oninput = () => { query = search.value.trim().toLowerCase(); drawGrid(); };
      main.append(search, switchRow('Mirror (flip left ↔ right)', mirror, (v) => { mirror = v; store.prefs.set('cspMirror', v); if (curRec) put(curRec); }), head, grid);
      const choose = (f) => { where = f; store.prefs.set('cspFolder', f); search.value = ''; query = ''; drawTree(); drawGrid(); };
      const holdable = (el, fn) => { let t; el.addEventListener('pointerdown', () => { t = setTimeout(() => { t = null; el.dataset.held = '1'; fn(); }, 600); }); const stop = () => clearTimeout(t); el.addEventListener('pointerup', stop); el.addEventListener('pointerleave', stop); el.addEventListener('pointercancel', stop); };
      const node = (f, text, n, depth = 0, hold, orig) => {
        const bt = h('button', { class: 'csp-node' + (where === f ? ' on' : ''), style: `padding-left:${10 + depth * 14}px`, onclick: () => { if (bt.dataset.held) { delete bt.dataset.held; return; } choose(f); } },
          h('span', { class: 'csp-ico' }, f === 'all' ? '▦' : '📁'), h('span', { class: 'csp-name', title: orig || text }, text, orig && orig !== text ? h('small', {}, orig) : null), h('span', { class: 'csp-count' }, String(n)));
        if (hold) holdable(bt, hold);
        return bt;
      };
      const drawTree = () => {
        side.replaceChildren(node('all', 'All poses', list.length));
        const mine = myFolders();
        side.append(h('div', { class: 'csp-group' }, 'My folders'));
        for (const name of mine) side.append(node('my:' + name, name, list.filter((r) => r.folder === name).length, 1, () => folderMenu(name)));
        side.append(h('button', { class: 'csp-node csp-add', style: 'padding-left:24px', onclick: () => newFolder() }, '＋ New folder'));
        const sets = [...new Set(list.filter((r) => !r.folder).map(setOf))];
        if (sets.length) {
          side.append(h('div', { class: 'csp-group' }, 'Download'));
          for (const st of sets) { const rs = list.filter((r) => !r.folder && setOf(r) === st); side.append(node('dl:' + st, cspSetTitle(st, rs), rs.length, 1, null, st)); }
        }
      };
      const drawGrid = () => {
        const rs = query ? list.filter((r) => (r.name + ' ' + (r.set || '') + ' ' + gloss(r.set || '') + ' ' + (r.folder || '')).toLowerCase().includes(query)) : list.filter((r) => inFolder(r, where));
        const title = query ? `Search “${query}”` : where === 'all' ? 'All poses' : where.startsWith('dl:') ? cspSetTitle(where.slice(3), list.filter((r) => !r.folder && 'dl:' + setOf(r) === where)) : where.slice(3);
        head.replaceChildren(h('b', {}, title), h('span', { class: 'hint' }, `${gloss(title) ? ' · ' + gloss(title) : ''} · ${rs.length} pose${rs.length === 1 ? '' : 's'}`));
        grid.replaceChildren(...rs.map((r) => {
          const u = thumbUrl(r);
          const bt = h('button', { class: 'lib3d-item my-model' + (curRec === r ? ' on' : ''), onclick: () => {
            if (bt.dataset.held) { delete bt.dataset.held; return; }
            if (!put(r)) return; curRec = r; grid.querySelectorAll('.on').forEach((x) => x.classList.remove('on')); bt.classList.add('on');
          } }, u ? h('img', { src: u, alt: '' }) : null, h('span', {}, where === 'all' || query || r.folder ? r.name : label(r)));
          holdable(bt, () => poseMenu(r));
          return bt;
        }));
        if (!rs.length) grid.append(h('p', { class: 'hint' }, query ? 'No pose matches.' : where.startsWith('my:') ? 'Empty folder. Hold a pose anywhere and choose “Move to folder…”.' : 'Nothing here.'));
      };
      const newFolder = async (then) => {
        const name = (await promptDialog('New folder', 'My poses') || '').trim(); if (!name) return null;
        store.prefs.set('cspFolders', [...new Set([...store.prefs.get('cspFolders', []), name])]);
        if (then) await then(name); drawTree(); return name;
      };
      const moveTo = async (r, name) => { r.folder = name || null; await save(r); drawTree(); drawGrid(); toast(name ? `Moved to “${name}”` : `Back in “${setOf(r)}”`); };
      const poseMenu = (r) => {
        const mine = myFolders().filter((f) => f !== r.folder);
        const d = dialog({ title: r.name, body: h('div', { class: 'stack' },
          h('div', { class: 'menu-section' }, 'Move to folder'),
          h('div', { class: 'p3d-chips' }, ...mine.map((f) => h('button', { onclick: () => { d.close(); moveTo(r, f); } }, '📁 ' + f)),
            r.folder ? h('button', { onclick: () => { d.close(); moveTo(r, null); } }, '↩ Back to ' + setOf(r)) : null,
            h('button', { onclick: async () => { d.close(); await newFolder((n) => moveTo(r, n)); } }, '＋ New folder…'))),
          actions: [
            { label: 'Rename…', onClick: async () => { const n = (await promptDialog('Rename pose', r.name) || '').trim(); if (n) { r.name = n; await save(r); drawGrid(); } } },
            { label: 'Delete', danger: true, onClick: async () => { await store.deleteAsset(r.id); list.splice(list.indexOf(r), 1); drawTree(); drawGrid(); toast('Removed ' + r.name); } },
            { label: 'Cancel', primary: true }] });
      };
      const folderMenu = (name) => {
        dialog({ title: '📁 ' + name, body: h('p', { class: 'hint' }, 'Deleting a folder keeps its poses: they go back to their Download folders.'), actions: [
          { label: 'Rename…', onClick: async () => {
            const n = (await promptDialog('Rename folder', name) || '').trim(); if (!n || n === name) return;
            store.prefs.set('cspFolders', [...new Set(store.prefs.get('cspFolders', []).map((f) => (f === name ? n : f)))]);
            for (const r of list.filter((x) => x.folder === name)) { r.folder = n; await save(r); }
            if (where === 'my:' + name) where = 'my:' + n; drawTree(); drawGrid();
          } },
          { label: 'Delete folder', danger: true, onClick: async () => {
            store.prefs.set('cspFolders', store.prefs.get('cspFolders', []).filter((f) => f !== name));
            for (const r of list.filter((x) => x.folder === name)) { r.folder = null; await save(r); }
            if (where === 'my:' + name) where = 'all'; drawTree(); drawGrid();
          } },
          { label: 'Cancel', primary: true }] });
      };
      // a folder that no longer exists (deleted, or a fresh library) falls back to All poses
      const valid = where === 'all' || (where.startsWith('my:') && myFolders().includes(where.slice(3))) || (where.startsWith('dl:') && list.some((r) => !r.folder && 'dl:' + setOf(r) === where));
      if (!valid) where = 'all';
      const body = h('div', {});
      if (!list.length) body.append(h('p', {}, 'No Clip Studio poses yet. Import your Clip Studio Material folder as a .zip (or single .pose files): every pose in it is added here with its thumbnail, one folder per set, like Clip Studio’s Material panel.'),
        h('p', { class: 'hint' }, 'On a PC the folder is %APPDATA%\\CELSYSUserData\\CELSYS\\CLIPStudioCommon\\Material (right-click › Send to › Compressed folder). Downloaded 3D models stay encrypted by Clip Studio, but poses and body types are read exactly.'));
      else { drawTree(); drawGrid(); body.append(h('div', { class: 'csp-lib' }, side, main), h('p', { class: 'hint' }, 'Tap a pose to put it on the figure. Hold a pose to move, rename or delete it; hold one of your folders to rename or delete it.')); }
      dialog({ title: `Clip Studio poses (${list.length})`, wide: true, body, actions: [
        { label: 'Credits', onClick: async () => { const L = await import('./learn/learn.js'); L.creditsDialog(); return false; } },
        { label: 'Import…', onClick: async () => { if (await this.importCsp()) this.cspPoseMenu(); } },
        { label: 'Done', primary: true }], onClose: () => { urls.forEach((u) => URL.revokeObjectURL(u)); this.commit('Clip Studio pose', snap); this.redraw(1); } });
    },
    async importBVH(e) {
      if (!(await this.motionFree())) return;
      const [f] = await pickFile('.bvh,text/plain');
      if (!f) return;
      let bvh;
      try { bvh = M.parseBVH(await f.text()); } catch (err) { toast('Could not read this BVH: ' + err.message, 4000); return; }
      const info = M.bvhInfo(bvh);
      if (!info.hasBody) { toast(`Only ${info.mapped} joints matched a human skeleton — this BVH may use unusual joint names`, 5000); if (!info.mapped) return; }
      const b = this.snapshot();
      let track = null; if (bvh.frames.length > 1 && bvh.frames.length <= 3000) { try { track = M.bvhTrack(bvh, e.fig); } catch (err) { console.warn('bvh track', err); } }
      const show = (k) => { try { e.data.pose = track ? { ...track[k] } : M.retargetBVH(bvh, k, e.fig, { ground: true }); settlePose(e); this.redraw(this.previewScale()); } catch (err) { toast(err.message, 4000); } };
      show(0);
      if (bvh.frames.length === 1) { this.commit('Import BVH pose', b); this.redraw(1); toast(`Pose imported (${info.mapped} joints matched)`); return; }
      let k = 0;
      const label = h('span', { class: 'hint' }, `Pose 1 of ${bvh.frames.length}`);
      const slider = h('input', { type: 'range', min: 0, max: bvh.frames.length - 1, step: 1, value: '0' });
      slider.oninput = () => { k = +slider.value; label.textContent = `Pose ${k + 1} of ${bvh.frames.length}`; show(k); };
      dialog({ title: f.name, body: h('div', {}, h('p', { class: 'hint' }, `${bvh.frames.length} poses · ${info.mapped} joints matched. Scrub to pick one.`), slider, label), actions: [{ label: 'Cancel', onClick: () => { const s0 = JSON.parse(b); e.data.pose = s0.objects.find((x) => x.id === e.data.id)?.pose || {}; syncObject(e); this.redraw(1); } }, { label: 'Use this pose', primary: true, onClick: () => { this.commit('Import BVH pose', b); this.redraw(1); } }] });
    },
    // weapons go into a figure's hand (shields on the left) with a closed grip; else stand alone
    async addWeapon(kind) {
      const L = this.layer(), rt = await runtimeFor(L), def = WD.WEAPONS[kind];
      const sel = this.selEntry(), host = sel && sel.rig === 'human' ? sel : [...rt.objs.values()].find((x) => x.rig === 'human');
      const o = { id: uid(), kind: 'weapon', weapon: kind, name: def.label, pos: [L.scene3d.objects.length * 0.5, 0.9, 0], quat: [0, 0, 0, 1], scale: 1, color: '#cccccc' };
      if (host) {
        const side = def.grip === 'shield' ? 'L' : 'R';
        Object.assign(o, { attach: { to: host.data.id, side } }, gripIn(host.fig, side, kind));
        host.data.pose = M.tuckThumbs(host.fig, { ...host.data.pose, ...M.poseFromDegrees(M.handPose('Grip', side, !!(host.fig && host.fig.planarHands))) });
      }
      await this.addObject(o, 'Add ' + def.label);
    },
    // lock an object (weapon, prop, any model) onto a body part of a figure: it then follows that
    // part through every pose, pointing the way the part points. Hands grip weapons properly.
    holdMenu() {
      const e = this.selEntry(); if (!e || e.joints) return;
      const L = this.layer(), rt = runtimes.get(L), def = e.data.kind === 'weapon' ? WD.WEAPONS[e.data.weapon] : null;
      const figs = [...rt.objs.values()].filter((x) => x.rig === 'human' && x.joints);
      let fig = (e.data.attach && rt.objs.get(e.data.attach.to)) || figs[0];
      const PARTS = [['handR', 'Right hand'], ['handL', 'Left hand'], ['elbowR', 'Right forearm'], ['elbowL', 'Left forearm'], ['shoulderR', 'Right upper arm'], ['shoulderL', 'Left upper arm'],
        ['head', 'Head'], ['neck', 'Neck'], ['chest', 'Chest / back'], ['spine', 'Waist'], ['pelvis', 'Hips'], ['hipR', 'Right thigh'], ['hipL', 'Left thigh'], ['kneeR', 'Right lower leg'], ['kneeL', 'Left lower leg'], ['footR', 'Right foot'], ['footL', 'Left foot']];
      let dlg = null;
      const put = (part) => {
        const b = this.snapshot();
        if (!part || !fig) {
          // let go: stays where it is in the scene
          const wp = e.node.getWorldPosition(new T.Vector3()), wq = e.node.getWorldQuaternion(new T.Quaternion());
          delete e.data.attach; e.data.pos = wp.toArray(); e.data.quat = wq.toArray();
        } else {
          const m = /^hand([LR])$/.exec(part), j = fig.joints[part];
          if (!j) { toast('This figure has no such part'); return; }
          e.data.attach = { to: fig.data.id, part, side: m ? m[1] : undefined };
          if (m && def) { Object.assign(e.data, gripIn(fig.fig, m[1], e.data.weapon)); fig.data.pose = M.tuckThumbs(fig.fig, { ...fig.data.pose, ...M.poseFromDegrees(M.handPose('Grip', m[1], !!(fig.fig && fig.fig.planarHands))) }); }
          else if (m) { e.data.pos = [(m[1] === 'L' ? 1 : -1) * fig.fig.H * 0.045, 0, 0]; e.data.quat = [0, 0, 0, 1]; } // in the palm, pointing with the hand
          else {
            // on the part, a little outside it, keeping the way it is turned in the scene
            const wq = e.node.getWorldQuaternion(new T.Quaternion()), jq = j.getWorldQuaternion(new T.Quaternion());
            e.data.pos = part === 'chest' ? [0, fig.fig.H * 0.08, -fig.fig.H * 0.08] : part === 'head' ? [0, fig.fig.H * 0.07, 0] : part === 'pelvis' ? [fig.fig.H * 0.09, 0, 0] : [0, 0, 0];
            e.data.quat = jq.invert().multiply(wq).toArray();
          }
          e.data.scale = (e.data.scale || 1) / (e.node.parent && e.node.parent !== rt.scene ? 1 : (fig.node.scale.x || 1));
        }
        attachAll(rt); syncAll(rt); this.commit(part ? 'Attach to body' : 'Detach', b); this.redraw(1); this.panelRefresh();
        dlg && dlg.close();
        if (part) toast('Locked to ' + PARTS.find((x) => x[0] === part)[1].toLowerCase() + ' — Move / Rotate adjust how it sits', 3500);
      };
      const body = h('div', {});
      if (!figs.length) body.append(h('p', { class: 'hint' }, 'Add a figure first: the object locks onto one of its body parts.'));
      else {
        if (figs.length > 1) body.append(h('div', { class: 'stack' }, h('label', {}, 'Figure'), seg(figs.map((f) => [f.data.id, (f.data.name || 'Figure').slice(0, 18)]), fig.data.id, (v) => { fig = rt.objs.get(v); })));
        body.append(h('p', { class: 'hint' }, 'Pick the body part. The object follows it through every pose and turns with it.'),
          h('div', { class: 'p3d-chips' }, ...PARTS.filter(([k]) => fig.joints[k]).map(([k, l]) => h('button', { class: e.data.attach && (e.data.attach.part || 'hand' + e.data.attach.side) === k ? 'on' : '', onclick: () => put(k) }, l))));
      }
      dlg = dialog({ title: 'Attach ' + (e.data.name || 'object'), body, actions: [...(e.data.attach ? [{ label: 'Detach', onClick: () => put(null) }] : []), { label: 'Cancel', primary: true }] });
    },
    async addObject(o, label) {
      const L = this.layer(); const b = this.snapshot();
      L.scene3d.objects.push(o);
      const rt = await runtimeFor(L); await buildObject(L, rt, o); attachAll(rt); syncAll(rt);
      this.sel = o.id; this.commit(label, b); this.redraw(1); app.updateCtxBar();
    },
    addFigure(sex = 'female') { const n = this.layer().scene3d.objects.filter((o) => o.kind === 'figure').length; this.addObject(figureObject(n * 0.7, sex), 'Add figure'); },
    async importModel() {
      const picked = await pickFile('.glb,.gltf,.bin,.png,.jpg,.jpeg,.webp,.zip,.blend,.vrm,.fbx,.obj,.clip,.cs3c,.cs3o,.cs3s,.cmo,.csmf,.c2fc', true);
      if (!picked.length) return;
      // Blender's own .blend, or an export: .glb, .gltf with its .bin / textures, a .zip of the folder
      let f = picked[0];
      if (/\.clip$/i.test(f.name)) return this.importClip(f);
      if (picked.length > 1 || /\.(gltf|zip)$/i.test(f.name)) {
        try {
          const r = await AS.modelFromFiles(picked);
          if (!r) { toast('No 3D model among those files', 4000); return; }
          f = new File([r.blob], r.name);
        } catch (e) { toast('Could not read that model: ' + e.message, 6000); return; }
      }
      let ext = f.name.split('.').pop().toLowerCase().replace(/^blend\d+$/, 'blend'), blob = f, note = '';
      if (!['glb', 'gltf', 'vrm', 'fbx', 'obj', 'blend'].includes(ext)) {
        // Clip Studio (or unknown) file: look for a standard model embedded inside it
        toast('Looking inside ' + f.name + '…', 6000);
        const found = await extractEmbeddedModel(new Uint8Array(await f.arrayBuffer()));
        if (!found) {
          // Clip Studio's own 3D formats are closed: offer the same model from an open source instead
          const guess = f.name.replace(/\.[^.]+$/, '').replace(/[_\-]+/g, ' ').replace(/\b(ver|v)\s*\d+(\.\d+)*\b/ig, '').trim();
          dialog({ title: 'Clip Studio 3D file', body: h('div', {},
            h('p', {}, `“${f.name}” is in Clip Studio’s own 3D format, which only Clip Studio can open (there is no standard 3D data inside it).`),
            h('p', {}, 'What works instead: many CSP Assets creators also share their models as FBX, OBJ, glTF or VRM (check the asset’s page or the creator’s BOOTH / website), and Sketchfab has a large free library of downloadable models.')),
            actions: [{ label: 'Close' }, { label: 'Download from a link…', onClick: () => this.assetMenu() }, { label: `Search Sketchfab for “${guess.slice(0, 24)}”`, primary: true, onClick: () => this.assetMenu(guess) }] });
          return;
        }
        ext = found.ext; blob = new Blob([found.bytes]); note = ` (${found.ext.toUpperCase()} found inside ${f.name})`;
      }
      const L = this.layer();
      const id = uid();
      L.models.set(id, { id, ext, name: f.name, blob });
      toast('Loading ' + f.name + '…', 6000);
      try { await this.addObject({ id: uid(), kind: 'model', modelId: id, name: f.name, pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1 }, 'Import model'); toast('Model added' + note + ' — use Move / Rotate / Scale', 4000); }
      catch (e) { console.error(e); L.models.delete(id); toast('Could not read that model: ' + e.message, 4500); }
    },
    // Clip Studio .clip: rebuild its 3D layer from what the file keeps readable. The models, pose
    // and body shape are encrypted by Clip Studio, so each object is matched to Inkwell's own
    // models by type and name, the camera is copied exactly, and the Clip Studio render goes on
    // a reference layer above to match the look and pose against.
    async importClip(f) { return this.group('Import from Clip Studio', () => this._importClip(f)); },
    async _importClip(f) {
      toast('Reading ' + f.name + '…', 6000);
      let info;
      try { const CF = await import('./clipfile.js'); info = await CF.readClip(new Uint8Array(await f.arrayBuffer())); this._CF = CF; }
      catch (e) { console.error(e); toast('Could not read that .clip: ' + e.message, 6000); return; }
      const sc = info.scenes[0];
      if (!sc) { toast('That .clip has no 3D layer', 4000); return; }
      const L = this.layer(), s = L.scene3d, b = this.snapshot(), added = [], missing = [];
      let nFig = 0, nSmall = 0;
      for (const ob of sc.objects) {
        if (ob.type === 'light' || ob.type === 'other') continue;
        const gen = this._CF.matchBuiltin(ob.name);
        let o = null;
        if (ob.type === 'figure' || gen === 'figure-male') {
          o = figureObject(nFig * 0.7, gen === 'figure-male' ? 'male' : 'female'); nFig++;
        } else if (gen === 'mannequin-male' || gen === 'mannequin-female') {
          const sex = gen.endsWith('female') ? 'female' : 'male';
          o = { id: uid(), kind: 'mannequin', sex, pos: [-0.8 - nSmall * 0.5, 0, 0], quat: [0, 0, 0, 1], scale: sex === 'female' ? 0.95 : 1, pose: {}, color: '#e2e1dd' }; nSmall++;
        } else if (gen === 'planarhead') {
          o = procObject('planarhead', -1 - nSmall * 0.6); o.pos[1] = 0.88; o.scale = 1.2; nSmall++;
        } else { missing.push(ob); continue; }
        o.name = ob.name || o.name;
        added.push(o);
      }
      if (sc.camera) s.camera = { pos: sc.camera.pos, target: sc.camera.target, fov: sc.camera.fov };
      s.objects.push(...added);
      const rt = await runtimeFor(L);
      for (const o of added) { try { await buildObject(L, rt, o); } catch (e) { console.warn(o.name, e); } }
      attachAll(rt); syncAll(rt);
      if (added[0]) this.sel = added[0].id;
      this.commit('Import from Clip Studio', b); this.redraw(1); app.updateCtxBar(); this.panelRefresh && this.panelRefresh();
      // the picture as Clip Studio rendered it, to line the pose and body up against
      if (info.preview) {
        try {
          const img = await createImageBitmap(info.preview), d = app.doc;
          const ref = new Layer(d.width, d.height, { name: 'Clip Studio render (' + f.name.replace(/\.clip$/i, '') + ')', opacity: 0.45, reference: true });
          const k = Math.min(d.width / img.width, d.height / img.height), w = img.width * k, hh = img.height * k;
          ref.canvas.getContext('2d').drawImage(img, (d.width - w) / 2, (d.height - hh) / 2, w, hh);
          insertLayer(app, ref, Math.min(d.items.indexOf(L) + 1, d.items.length));
        } catch (e) { console.warn('preview', e); }
      }
      const names = added.map((o) => o.name).join(', ');
      dialog({ title: 'Imported from Clip Studio', body: h('div', {},
        h('p', {}, added.length ? `Rebuilt with Inkwell’s models: ${names}. The camera matches Clip Studio’s.` : 'No object in that 3D layer has an Inkwell match.'),
        h('p', {}, 'Clip Studio encrypts the 3D data in its files, so the exact mesh, pose and body shape can’t be read. The Clip Studio render is on a see-through reference layer above: match the pose with Pose mode and the shape with Body presets… (Curvy, Heroic…) and the proportion sliders, then hide or delete that layer.'),
        missing.length ? h('p', {}, 'Not built in: ' + missing.map((m) => '“' + m.name + '”').join(', ') + '. Search Sketchfab for a free downloadable version, or import the creator’s FBX / OBJ / VRM if they share one.') : null),
        actions: [{ label: 'OK', primary: !missing.length }, ...missing.slice(0, 2).map((m) => ({ label: `Search “${m.name.slice(0, 20)}”`, primary: true, onClick: () => this.assetMenu(m.name) }))] });
    },
    // save the selected model as it is now (body shape, proportions, outfit, colour, material,
    // pose, size) to reuse in any document
    async savePreset(e) {
      e = e || this.selEntry(); if (!e) { toast('Select a model first'); return; }
      const name = await promptDialog('Name for this model', e.data.name || 'My model'); if (!name) return;
      const L = this.layer(), o = JSON.parse(JSON.stringify(e.data));
      delete o.id; delete o.attach; o.pos = [0, 0, 0]; o.name = name;
      if ((o.marks || []).length) { const keepMarks = await askDrawings(o.marks.length); if (keepMarks === null) return; if (!keepMarks) delete o.marks; }
      const files = {};
      const keep = (k) => { const m = L.models.get(k); if (m && m.blob) files[k] = m; };
      if (o.modelId) keep(o.modelId);
      if (o.mat) for (const k of L.models.keys()) if (k.startsWith(o.mat.asset + ':')) keep(k);
      const packed = {};
      for (const [k, m] of Object.entries(files)) packed[k] = { ext: m.ext, name: m.name, real: m.real, fit: m.fit, type: m.blob.type, bytes: await m.blob.arrayBuffer() };
      // thumbnail: the layer's current render, cropped around the model
      let thumb = null;
      try {
        // render once without the manipulator / joint highlight for a clean picture
        const wasOff = this.off; this.off = true; this.highlight(null); this.syncGizmo(); await render3D(L, app.doc, 1);
        const snap = makeCanvas(L.canvas.width, L.canvas.height); snap.getContext('2d').drawImage(L.canvas, 0, 0);
        this.off = wasOff; this.syncGizmo(); this.highlight(this.joint); this.redraw(1);
        const rt = runtimes.get(L), c = snap, box = new T.Box3().setFromObject(e.node);
        const pts = [box.min, box.max, new T.Vector3(box.min.x, box.max.y, box.min.z), new T.Vector3(box.max.x, box.min.y, box.max.z)].map((v) => projOut(rt, v));
        const xs = pts.map((p) => (p.x + 1) / 2 * c.width), ys = pts.map((p) => (1 - p.y) / 2 * c.height);
        let x0 = Math.max(0, Math.min(...xs)), x1 = Math.min(c.width, Math.max(...xs)), y0 = Math.max(0, Math.min(...ys)), y1 = Math.min(c.height, Math.max(...ys));
        const side = Math.max(x1 - x0, y1 - y0, 20) * 1.1, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
        const t = makeCanvas(160, 160), tx = t.getContext('2d');
        tx.fillStyle = '#e9e9ee'; tx.fillRect(0, 0, 160, 160); tx.drawImage(c, cx - side / 2, cy - side / 2, side, side, 0, 0, 160, 160);
        thumb = await (await canvasToBlob(t, 'image/png')).arrayBuffer();
      } catch (err) { console.warn('preset thumbnail', err); }
      await store.putAsset({ id: 'my:' + uid(), kind: 'preset', name, obj: o, files: packed, thumb, added: Date.now() });
      toast(`Saved "${name}" — find it under ＋ Models › My models`, 3500);
    },
    async addPreset(rec) {
      const L = this.layer(); if (!L) { toast('Select a 3D layer'); return; }
      const o = JSON.parse(JSON.stringify(rec.obj));
      const idMap = {};
      for (const [k, f] of Object.entries(rec.files || {})) {
        // material maps keep their key (shared by name); a model file gets a fresh id
        const nk = o.modelId === k ? uid() : k; idMap[k] = nk;
        if (!L.models.has(nk)) L.models.set(nk, { id: nk, ext: f.ext, name: f.name, real: f.real, fit: f.fit, blob: new Blob([f.bytes], { type: f.type || '' }) });
      }
      if (o.modelId) o.modelId = idMap[o.modelId] || o.modelId;
      o.id = uid();
      toast('Adding ' + rec.name + '…', 3000);
      try { await this.addObject(o, 'Add ' + rec.name); }
      catch (err) { console.error(err); toast('Could not add that model: ' + err.message, 4500); }
    },
    async assetMenu(query) {
      await importBundledModels();
      AS.openAssetBrowser({
        query: typeof query === 'string' ? query : undefined,
        onModel: (rec) => this.addAssetModel(rec),
        onMaterial: (rec) => { if (!this.sel) return false; this.setMaterial(rec); return true; },
      });
    },
    async addAssetModel(rec) { return this.group('Add ' + (rec.name || 'model'), () => this._addAssetModel(rec)); },
    async _addAssetModel(rec) {
      const L = this.layer(); if (!L) return;
      const id = uid();
      L.models.set(id, { id, ext: rec.ext || 'glb', name: rec.name, real: true, ...(rec.fit ? { fit: rec.fit } : {}), blob: new Blob([rec.bytes]) });
      toast('Adding ' + rec.name + '…', 5000);
      const oid = uid();
      try {
        // bundled characters known to need it come rigged (and turned to face the front) straight away
        await this.addObject({ id: oid, kind: 'model', modelId: id, name: rec.name, pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: 1, ...(rec.autorig ? { autorig: true } : {}), ...(rec.parts ? { parts: rec.parts } : {}), ...(rec.faceTurn ? { faceTurn: rec.faceTurn } : {}), ...(rec.armHints ? { armHints: rec.armHints } : {}) }, 'Add asset');
        this.fitImported(oid);
        toast(rec.name + ' added' + (rec.author ? ` · by ${rec.author}` : '') + ' — use Move / Rotate / Scale', 3500);
      }
      catch (e) { console.error(e); L.models.delete(id); toast('Could not load that model: ' + e.message, 4500); }
    },
    // Downloaded models come in at whatever size and position their author used (centimetres,
    // kilometres, floating in space…). Bring them to a person-sized scale, standing on the
    // floor at the centre, and frame them.
    fitImported(oid) {
      const L = this.layer(), rt = runtimes.get(L), e = rt && rt.objs.get(oid); if (!e) return;
      e.node.updateMatrixWorld(true);
      const box = new T.Box3().setFromObject(e.node);
      if (box.isEmpty()) return;
      const size = box.getSize(new T.Vector3()), big = Math.max(size.x, size.y, size.z);
      const o = e.data;
      if (big > 0 && (big > 6 || big < 0.25)) o.scale = +(1.8 / big * o.scale).toPrecision(4);
      const k = o.scale, c = box.getCenter(new T.Vector3());
      o.pos = [o.pos[0] - c.x * k + c.x * 0, o.pos[1] - box.min.y * k, o.pos[2] - c.z * k];
      syncObject(e);
      this.redraw(1);
      this.frameObject(oid, undefined, true);
    },
    async setMaterial(rec, tile) {
      const L = this.layer(), rt = runtimes.get(L), e = rt && rt.objs.get(this.sel); if (!e) return;
      const b = this.snapshot();
      // the maps travel with the document (so it opens anywhere, offline)
      for (const [k, bytes] of Object.entries(rec.maps || {})) if (!L.models.has(rec.id + ':' + k)) L.models.set(rec.id + ':' + k, { id: rec.id + ':' + k, ext: 'tex', name: rec.name + ' ' + k, blob: new Blob([bytes], { type: 'image/jpeg' }) });
      e.data.mat = { asset: rec.id, name: rec.name, tile: tile || (e.data.mat && e.data.mat.tile) || 0.5 };
      await this.rebuildSel();
      this.commit('Material', b); toast(rec.name + ' applied — Material… to change tile size or remove', 3500);
    },
    async rebuildSel() {
      const L = this.layer(), rt = runtimes.get(L), e = rt && rt.objs.get(this.sel); if (!e) return;
      e.node.removeFromParent(); rt.objs.delete(this.sel);
      await buildObject(L, rt, e.data);
      attachAll(rt); this.redraw(1);
    },
    materialDialog() {
      const e = this.selEntry(); if (!e) return;
      const m = e.data.mat;
      const body = h('div', {}, h('p', { class: 'hint' }, m ? `Material: ${m.name}` : 'No material yet — pick one from the asset library (wood, metal, fabric, stone, brick…).'));
      if (m) body.append(field('Tile size', { min: 0.05, max: 4, step: 0.05, value: m.tile || 0.5, fmt: (v) => v.toFixed(2) + ' m', onInput: (v) => { m.tile = v; clearTimeout(this._mt); this._mt = setTimeout(() => this.rebuildSel(), 200); } }));
      dialog({ title: 'Material', body, actions: [
        { label: 'Browse materials…', onClick: () => { store.prefs.set('assetTab', 'textures'); this.assetMenu(); } },
        m && { label: 'Remove material', onClick: async () => { const b = this.snapshot(); delete e.data.mat; await this.rebuildSel(); this.commit('Remove material', b); } },
        { label: 'Done', primary: true },
      ].filter(Boolean) });
    },
    deleteSel() {
      const L = this.layer(), rt = runtimes.get(L), e = rt && rt.objs.get(this.sel);
      if (!e) return;
      const b = this.snapshot(), ids = this.groupIds();
      for (const id of ids) { const x = rt.objs.get(id); if (x) { x.node.removeFromParent(); rt.objs.delete(id); } }
      L.scene3d.objects = L.scene3d.objects.filter((o) => !ids.includes(o.id));
      this.sel = null; this.joint = null; this.multi = null;
      // the undo snapshot restores data only, so rebuild the runtime on undo
      const after = this.snapshot();
      app.history.push({ label: 'Delete object', undo: async () => { L.scene3d = JSON.parse(b); runtimes.delete(L); await render3D(L, app.doc, 1); app.changed('active'); }, redo: async () => { L.scene3d = JSON.parse(after); runtimes.delete(L); await render3D(L, app.doc, 1); app.changed('active'); } });
      this.redraw(1); app.updateCtxBar(); this.panelRefresh();
    },
    async rasterize() { return rasterizeLayer(app, this.layer(), false); },
    // Lens: presets like a camera's (telephoto … ultra-wide, fish-eye, flat), the field of view,
    // fish-eye strength and flat (no perspective). Changing the lens keeps the model the same size
    // on the canvas (the camera moves in or out), so only the perspective changes, unless turned off.
    lensControls(s) {
      const btn = (label, fn) => h('button', { class: 'lib3d-item', onclick: fn }, label);
      const grid = (...b) => h('div', { class: 'lib3d-grid' }, ...b.filter(Boolean));
      const mm = (fov) => Math.round(12 / Math.tan((fov * Math.PI / 180) / 2));
      const keep = () => store.prefs.get('lensKeepSize', true);
      const setFov = (cam, fov) => {
        if (keep() && !cam.ortho) {
          const t = new T.Vector3(...cam.target), p = new T.Vector3(...cam.pos), d = p.clone().sub(t), k = Math.tan((cam.fov * Math.PI / 180) / 2) / Math.tan((fov * Math.PI / 180) / 2);
          cam.pos = t.add(d.multiplyScalar(k)).toArray();
        }
        cam.fov = fov; cam.lensSet = true;
      };
      const lens = (label, fn) => this.edit(label, () => { fn(s.camera); });
      const P = [['Telephoto 135 mm', 10, 0], ['Portrait 85 mm', 16, 0], ['Normal 50 mm', 27, 0], ['Wide 24 mm', 53, 0], ['Ultra-wide 14 mm', 81, 0], ['Fish-eye', 100, 1]];
      const cur = s.camera;
      return [
        h('div', { class: 'menu-section' }, 'Lens'),
        grid(...P.map(([label, fov, fish]) => btn(label, () => { lens(label, (c) => { c.ortho = false; setFov(c, fov); c.fish = fish; }); setTimeout(() => this.panelRefresh(), 400); })),
          btn('Flat (no perspective)', () => { lens('Flat', (c) => { c.ortho = true; c.fish = 0; c.lensSet = true; }); setTimeout(() => this.panelRefresh(), 400); })),
        field('Field of view', { min: 6, max: 120, step: 1, value: cur.fov, fmt: (v) => v + '° · ' + mm(v) + ' mm', onInput: (v) => this.edit('Lens', () => setFov(s.camera, v)) }),
        h('div', { class: 'menu-section' }, 'Dynamic angles'),
        grid(...DYN_ANGLES.map(([label, hint]) => { const b = btn(label, () => this.dynAngle(label)); b.title = hint; return b; })),
        field('Dutch tilt', { min: -45, max: 45, step: 1, value: cur.roll || 0, fmt: (v) => (v ? v + '°' : 'level'), onInput: (v) => this.edit('Dutch tilt', () => { s.camera.roll = v; }) }),
        field('Lens shift (straight verticals)', { min: -100, max: 100, step: 1, value: Math.round((cur.shift || 0) * 100), fmt: (v) => (v ? (v > 0 ? 'up ' : 'down ') + Math.abs(v) + '%' : 'off'), onInput: (v) => this.edit('Lens shift', () => { s.camera.shift = v / 100; }) }),
        grid(btn('Straighten verticals (2-point)', () => this.dynAngle('Two-point (straight verticals)'))),
        field('Fish-eye', { min: 0, max: 100, step: 1, value: Math.round((cur.fish || 0) * 100), fmt: (v) => (v ? v + '%' : 'off'), onInput: (v) => this.edit('Fish-eye', () => { s.camera.fish = v / 100; if (v) s.camera.ortho = false; }) }),
        switchRow('Flat (no perspective)', !!cur.ortho, (v) => { this.edit('Lens', () => { s.camera.ortho = v; if (v) s.camera.fish = 0; s.camera.lensSet = true; }); }),
        switchRow('Keep the model\'s size when changing the lens', keep(), (v) => store.prefs.set('lensKeepSize', v)),
        h('p', { class: 'hint' }, 'Wide lenses and fish-eye exaggerate perspective (near parts look bigger, like a dramatic close-up); telephoto and Flat flatten it.'),
      ];
    },
  };
  return t;
}

// a 3D layer's picture (colours, shading, outlines; no manipulator) as a normal paint layer: in its
// place, or as a copy above it with the 3D layer kept
export async function rasterizeLayer(app, L, keep) {
  const d = app.doc, i = d.items.indexOf(L);
  if (d.mode === 'animate') { toast('In an animation the 3D models are a guide to draw over: draw the frames on a track above them'); return; }
  if (i < 0 || !L || L.type !== '3d') { toast('Pick a 3D layer'); return; }
  toast(keep ? 'Making a shaded copy…' : 'Rasterizing…', 4000);
  try {
    // a clean, full-size picture (no rings / highlight); if that can't be made, what's on screen
    const tool = app.tools && app.tools['3d'];
    const off = tool ? tool.off : null;
    // only the shaded models: no outlines, no rings / highlight
    const sc3 = L.scene3d || {}, hadLines = sc3.outline;
    sc3.outline = false;
    try {
      if (tool) { tool.joint = null; tool.highlight && tool.highlight(null); tool.off = true; tool.syncGizmo && tool.syncGizmo(); }
      await render3D(L, d, 1);
    } catch (err) { console.warn('3D render for rasterize', err); }
    finally { if (tool) tool.off = off; }
    let shaded = makeCanvas(d.width, d.height); shaded.getContext('2d').drawImage(L.canvas, 0, 0, d.width, d.height);
    // painted rather than rendered (Settings › 3D › Rasterize style)
    if ((app.settings.rasterStyle || 'paint') === 'paint') { try { shaded = (await import('./painterly.js')).painterly(shaded); } catch (err) { console.warn('painterly', err); } }
    sc3.outline = hadLines;
    if (!L.canvas) throw new Error('the 3D layer has no picture yet');
    if (!keep) {
      L.canvas.getContext('2d').clearRect(0, 0, L.canvas.width, L.canvas.height); L.canvas.getContext('2d').drawImage(shaded, 0, 0); touch(L.canvas);
      structCmd(app, 'Rasterize 3D', () => { L.type = 'raster'; });
      if (app.tool === '3d') app.setTool('brush');
      app.changed(); toast('Now a normal paint layer — draw over it'); return;
    }
    if (!app.canAddRaster()) return;
    const l = new Layer(d.width, d.height, { name: L.name + ' (shaded)', groupId: L.groupId });
    l.canvas.getContext('2d').drawImage(shaded, 0, 0); touch(l.canvas);
    insertLayer(app, l, i + 1);
    render3D(L, d, 1).then(() => app.requestRender()).catch(() => {}); // the 3D layer gets its outlines back
    app.changed(); app.requestRender();
    toast('Shaded copy added above the 3D layer');
  } catch (err) { console.error(err); toast('Could not rasterize: ' + (err.message || err), 5000); }
}

// a motion picked on an Illustrate / Webtoon canvas: a new Animate canvas of the same size with
// the same models, the motion on its timeline
async function motionCanvas(app, L, scene, clips, hide) {
  const m = clips[0][1];
  const d = app.doc, k = Math.min(1, 2400 / Math.max(d.width, d.height));
  const nd = Doc.create({ name: m.title, mode: 'animate', width: Math.round(d.width * k), height: Math.round(d.height * k) }), l = create3DLayer(nd);
  l.name = '3D 1'; l.scene3d = scene; l.models = new Map(L.models); l.visible = true; l.private = hide;
  for (const [id, c] of clips) l.scene3d.objects.find((o) => o.id === id).motion = c;
  nd.layers.push(l); nd.last3D = l.id; nd.folder = d.folder || null; nd.anim.fps = 24; nd.anim.length = motionLen(m, 24);
  await app.closeDoc(); await app.openDoc(nd); app.dirtySave = true; app.saveNow();
  toast('Loading the motion…', 3000);
  try { await render3D(l, nd, 1); } catch (e) { toast('3D failed to start: ' + e.message); return; }
  if (app.doc !== nd) return;
  app.timeline.refresh(); app.timeline.play();
  toast(`“${m.title}” plays on the timeline of a new animation. Draw over it on Track 1; tap its clip for trim and speed.`, 5500);
}

export async function add3DLayer(app, quiet = false) {
  const d = app.doc;
  if (d.mode === 'animate') {
    // an animation's 3D models start hidden (reference for drawing the frames); the 3D window's
    // "Show in the animation" switch puts them on every frame
    const l = create3DLayer(d); l.visible = false; l.name = '3D ' + (layers3D(d).length + 1);
    d.layers.push(l); d.last3D = l.id;
    toast('Loading 3D…', 3000);
    try { await render3D(l, d, 1); } catch (e) { console.error(e); toast('3D failed to start: ' + e.message); return; }
    app.changed(); app.setTool('3d');
    if (!quiet) toast('3D models start hidden in animations: you see them while posing. Show them on every frame with the switch at the top of the Models tab.', 6000);
    return;
  }
  if (!app.canAddRaster()) return;
  const l = create3DLayer(d), cur = d.activeItem, i = d.active;
  // an empty paint layer becomes the 3D layer (undo brings the original back); otherwise a new one
  if (cur && cur.type === 'raster' && !cur.locked && isEmptyCanvas(cur.canvas)) {
    Object.assign(l, { name: cur.name, opacity: cur.opacity, blend: cur.blend, groupId: cur.groupId });
    structCmd(app, 'Make 3D layer', () => { d.layers.splice(i, 1, l); d.active = i; });
  } else insertLayer(app, l);
  toast('Loading 3D…', 3000);
  try { await render3D(l, d, 1); } catch (e) { console.error(e); toast('3D failed to start: ' + e.message); return; }
  app.changed();
  app.setTool('3d');
}
