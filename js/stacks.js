// Colouring stacks: ready-made sets of clipped colour layers (each a solid colour with a blend
// mode and opacity), the way ibis Paint / Procreate artists colour-grade a grayscale or flat
// drawing. Apply them as real clipped layers (editable, re-orderable, hideable) or bake them
// into the layer. With several layers picked in the Layers panel they are grouped and the
// stack clips to the whole folder, so each layer stays separate and editable.
import { h, toast, promptDialog, makeCanvas, field } from './util.js';
import { touch } from './history.js';
import { Layer, BLEND_MODES } from './doc.js';
import { bakeColours, applyStack } from './blendgl.js';
import { structCmd, pickedLayers, membersOf, groupPicked, clearPicked } from './layers.js';
import { openPopover, closePopover, openFilters, cancelEditPopover } from './ui.js';
import * as store from './storage.js';

// layers listed top → bottom, as in the Layers panel: [colour, blend, opacity]
export const STACK_PRESETS = [
  { name: 'Crimson', note: 'for a grayscale base', layers: [['#8E343D', 'color-dodge', 1], ['#B7595B', 'color-dodge', 0.65], ['#B6976C', 'color-burn', 0.65], ['#808080', 'saturation', 1]] },
  { name: 'Lit', layers: [['#000000', 'soft-light', 1], ['#4a1010', 'soft-light', 1], ['#b30000', 'soft-light', 1], ['#ffffff', 'darken', 1]] },
  { name: 'Teal', layers: [['#FAF1CA', 'overlay', 0.81], ['#0F3C66', 'x-vivid-light', 0.64], ['#000000', 'saturation', 0.74]] },
  { name: 'Blue', layers: [['#2D9099', 'color-burn', 0.2], ['#6D558F', 'screen', 0.3], ['#1D3026', 'color-burn', 0.4], ['#494354', 'x-linear-dodge', 0.85]] },
  { name: 'Lavender', layers: [['#ffffff', 'soft-light', 1], ['#8aa6ff', 'saturation', 0.8], ['#c8bcd6', 'color-burn', 0.7], ['#808080', 'x-vivid-light', 0.4], ['#f3ead2', 'lighten', 0.55]] },
  { name: 'Warm tutorial', layers: [['#6b4a3e', 'x-lighter-color', 0.47], ['#ff8c1a', 'color-burn', 0.22], ['#ff9fb5', 'color-burn', 0.39], ['#a58cd6', 'color-burn', 0.47]] },
  { name: 'Neon', layers: [['#7fe6f0', 'saturation', 0.4], ['#f07a6e', 'difference', 0.4], ['#d6f07a', 'x-darker-color', 0.3], ['#ff7ab4', 'color', 0.4], ['#8a96ff', 'x-lighter-color', 0.4]] },
  { name: 'Golden hour', layers: [['#ffd27a', 'soft-light', 0.7], ['#ff9a3c', 'overlay', 0.35], ['#5a3a8a', 'x-linear-burn', 0.18], ['#fff1d6', 'screen', 0.12]] },
  { name: 'Sunset', layers: [['#ff6f61', 'soft-light', 0.75], ['#ffb347', 'color-dodge', 0.25], ['#6a2c70', 'multiply', 0.3], ['#f8c8a0', 'overlay', 0.4]] },
  { name: 'Moonlight', layers: [['#bcd6ff', 'screen', 0.18], ['#2b3a67', 'multiply', 0.45], ['#5f7fbf', 'color', 0.35], ['#000000', 'soft-light', 0.3]] },
  { name: 'Cyberpunk', layers: [['#00f0ff', 'x-linear-dodge', 0.15], ['#ff2bd6', 'overlay', 0.55], ['#3a0ca3', 'x-linear-burn', 0.3]] },
  { name: 'Vintage film', layers: [['#f4e1c1', 'x-lighter-color', 0.25], ['#3b6e6e', 'soft-light', 0.45], ['#d9a066', 'color', 0.25], ['#7a6a5a', 'saturation', 0.4]] },
  { name: 'Sepia', note: 'for a grayscale base', layers: [['#704214', 'color', 0.85], ['#f3e0c0', 'screen', 0.15], ['#2a1a0a', 'soft-light', 0.4]] },
  { name: 'Pastel', layers: [['#ffffff', 'screen', 0.25], ['#ffc8dd', 'soft-light', 0.6], ['#bde0fe', 'color', 0.3], ['#808080', 'saturation', 0.35]] },
  { name: 'Forest', layers: [['#e9f5db', 'screen', 0.1], ['#2d6a4f', 'soft-light', 0.65], ['#95d5b2', 'color', 0.25], ['#1b4332', 'multiply', 0.2]] },
  { name: 'Ocean', layers: [['#caf0f8', 'screen', 0.15], ['#0077b6', 'soft-light', 0.7], ['#00b4d8', 'color', 0.25], ['#03045e', 'multiply', 0.2]] },
  { name: 'Autumn', layers: [['#ffe5b4', 'screen', 0.1], ['#bc4b0b', 'soft-light', 0.65], ['#e09f3e', 'color', 0.25], ['#540b0e', 'multiply', 0.18]] },
  { name: 'Rose gold', layers: [['#f7d1cd', 'screen', 0.18], ['#b76e79', 'soft-light', 0.65], ['#e8b4a0', 'color', 0.3]] },
  { name: 'Cold steel', layers: [['#dfe7ef', 'screen', 0.1], ['#4a6274', 'soft-light', 0.6], ['#708090', 'color', 0.35], ['#808080', 'saturation', 0.4]] },
  { name: 'Candy', layers: [['#ff99c8', 'overlay', 0.45], ['#a9def9', 'soft-light', 0.5], ['#fcf6bd', 'x-lighter-color', 0.15], ['#e4c1f9', 'color', 0.2]] },
  { name: 'Noir', note: 'black & white, deep shadows', layers: [['#000000', 'soft-light', 0.5], ['#808080', 'saturation', 1], ['#ffffff', 'overlay', 0.15]] },
  { name: 'Toxic', layers: [['#ccff00', 'overlay', 0.45], ['#00ff9f', 'soft-light', 0.4], ['#1a0033', 'x-linear-burn', 0.25]] },
  { name: 'Infernal', layers: [['#ff4500', 'overlay', 0.6], ['#ffd000', 'color-dodge', 0.2], ['#2b0000', 'multiply', 0.35], ['#000000', 'soft-light', 0.3]] },
  { name: 'Dreamy', layers: [['#ffffff', 'soft-light', 0.5], ['#c77dff', 'screen', 0.2], ['#ffafcc', 'color', 0.25], ['#a2d2ff', 'overlay', 0.25]] },
  { name: 'Duotone', note: 'two-colour poster look', layers: [['#ffa64d', 'multiply', 1], ['#3c096c', 'screen', 1], ['#808080', 'saturation', 1]] },
];
const modeName = (m) => (BLEND_MODES.find((b) => b[0] === m) || [m, m])[1];
const userPresets = () => store.prefs.get('stacks.user', []);

// draws a stack over a copy of src the same way clipped layers composite (doc.js): each colour
// is blended with what is below, kept only where the base has paint, laid source-atop
// It goes through the same colour lookup the canvas uses for clipped colour layers, so "Onto layer"
// looks exactly like "As layers" (baking straight onto see-through pixels used to mix the stack's
// colours into soft edges and light shading, so the two looked different).
export function bakeStack(src, layers) {
  const c = makeCanvas(src.width, src.height), x = c.getContext('2d'); x.drawImage(src, 0, 0);
  if (applyStack(c, layers)) return c;
  // no WebGL: colour an opaque copy, then give it back the layer's own transparency
  const o = makeCanvas(src.width, src.height), ox = o.getContext('2d');
  ox.fillStyle = '#000'; ox.fillRect(0, 0, o.width, o.height);
  const id = x.getImageData(0, 0, c.width, c.height), od = ox.getImageData(0, 0, o.width, o.height);
  for (let k = 0; k < id.data.length; k += 4) { od.data[k] = id.data[k]; od.data[k + 1] = id.data[k + 1]; od.data[k + 2] = id.data[k + 2]; }
  ox.putImageData(od, 0, 0);
  const b = bakeColours(o, layers), bx = b.getContext('2d');
  bx.globalCompositeOperation = 'destination-in'; bx.drawImage(src, 0, 0);
  return b;
}

// what the stack applies to: the picked layers (if any) or the active layer
function targets(app) {
  const d = app.doc, picked = pickedLayers(app);
  if (picked.length > 1) return { multi: true, list: membersOf(d, picked).filter((x) => x.type === 'raster'), picked };
  const it = d.activeItem;
  if (!it) return { list: [] };
  if (it.type === 'group') return { group: it, list: d.items.filter((x) => x.groupId === it.id && x.type === 'raster') };
  return { list: it.type === 'raster' ? [it] : [] };
}

// ── preview ──
// A small picture of what the target looks like with each stack (cropped to the paint), and a live
// preview on the canvas: tapping a picture puts the stack on as temporary clipped layers (not saved,
// not in the history, not in the Layers panel) until you keep it, pick another or close.
function thumbBase(app, tg, max = 112) {
  const d = app.doc, list = tg.list.filter((l) => l.visible !== false);
  if (!list.length) return null;
  const k = Math.min(1, 256 / Math.max(d.width, d.height)), W = Math.max(1, Math.round(d.width * k)), H = Math.max(1, Math.round(d.height * k));
  const lo = makeCanvas(W, H), x = lo.getContext('2d', { willReadFrequently: true });
  for (const l of [...list].reverse().sort((a, b) => d.items.indexOf(a) - d.items.indexOf(b))) { x.globalAlpha = l.opacity ?? 1; x.drawImage(l.canvas, 0, 0, W, H); }
  x.globalAlpha = 1;
  // crop to where there is paint, so a small drawing still fills the picture
  const px = x.getImageData(0, 0, W, H).data; let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let i = 0; i < W; i++) if (px[(y * W + i) * 4 + 3] > 8) { if (i < x0) x0 = i; if (i > x1) x1 = i; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const pad = 2; x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(W - 1, x1 + pad); y1 = Math.min(H - 1, y1 + pad);
  // crop again from the full-size layers for a sharp picture
  const cw = (x1 - x0 + 1) / k, ch = (y1 - y0 + 1) / k, s2 = Math.min(max * 2 / cw, max * 2 / ch, 1);
  const out = makeCanvas(Math.max(1, Math.round(cw * s2)), Math.max(1, Math.round(ch * s2))), o = out.getContext('2d');
  for (const l of list.sort((a, b) => d.items.indexOf(a) - d.items.indexOf(b))) { o.globalAlpha = l.opacity ?? 1; o.drawImage(l.canvas, x0 / k, y0 / k, cw, ch, 0, 0, out.width, out.height); }
  return out;
}
// The pictures sit on a neutral grey check, not the canvas background: a coloured background (or a
// layer in Multiply over it) made the colours hard to judge. The stack's own colours show as they are.
function thumbOf(base, layers) {
  const c = makeCanvas(base.width, base.height), x = c.getContext('2d');
  const sq = Math.max(4, Math.round(Math.max(c.width, c.height) / 14));
  x.fillStyle = '#d4d4d4'; x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#bdbdbd';
  for (let y = 0; y < c.height; y += sq) for (let i = ((y / sq) & 1) * sq; i < c.width; i += sq * 2) x.fillRect(i, y, sq, sq);
  x.drawImage(layers ? bakeStack(base, layers) : base, 0, 0);
  return c;
}
// the clipped colour layers for a preset, and where they go above the target
// With a selection the colour layers are filled only inside it (so the stack, its preview and
// "Onto layer" change just the selected parts); without one they are solid fills (a fast path)
const selMask = (app) => (app && app.selection && app.selection.active ? app.selection.mask : null);
function fillStackLayer(l, color, mask) {
  const x = l.canvas.getContext('2d'), W = l.canvas.width, H = l.canvas.height;
  x.save(); x.globalCompositeOperation = 'copy'; x.fillStyle = color; x.fillRect(0, 0, W, H);
  if (mask) { x.globalCompositeOperation = 'destination-in'; x.drawImage(mask, 0, 0); }
  x.restore(); touch(l.canvas);
  if (mask) { l.fill = undefined; l._fillOk = false; } else { l.fill = color.toLowerCase(); l._fillVer = l.canvas._ver || 0; l._fillOk = true; } // just filled: no need to read it back
  l._col = color.toLowerCase();
}
function stackLayers(d, preset, gid, mask = null) {
  return [...preset.layers].reverse().map(([color, blend, op]) => {
    const l = new Layer(d.width, d.height, { name: `${preset.name} · ${modeName(blend)}`, blend, opacity: op, clip: true, groupId: gid });
    fillStackLayer(l, color, mask);
    return l;
  });
}
function clipSlot(d, anchor) { let at = d.items.indexOf(anchor) + 1; while (at < d.items.length && d.items[at].clip) at++; return at; }

function startPreview(app, preset) {
  endPreview(app);
  const d = app.doc, tg = targets(app);
  // previewing on several loose picked layers: show it on each (the real one groups them first)
  const anchors = tg.multi ? tg.list : [tg.group || tg.list[0]].filter(Boolean);
  if (!anchors.length) { toast('Pick a paint layer to preview on'); return false; }
  const made = [], active = d.active, activeItem = d.activeItem;
  for (const a of anchors) {
    const ls = stackLayers(d, preset, a.type === 'group' ? null : a.groupId, selMask(app));
    for (const l of ls) l._preview = true;
    d.items.splice(clipSlot(d, a), 0, ...ls); made.push(...ls);
  }
  d.active = Math.max(0, d.items.indexOf(activeItem)); if (d.active < 0) d.active = active;
  app.stackPreview = { preset, made, end: () => endPreview(app) };
  app.requestRender();
  return true;
}
// change the preview's colours / blends / opacities without rebuilding its layers
function updatePreview(app, preset, strength = 1) {
  const pv = app.stackPreview; if (!pv) return false;
  const per = preset.layers.length; if (!per || pv.made.length % per) return false;
  const rev = [...preset.layers].reverse();
  pv.made.forEach((l, k) => {
    const [color, blend, op] = rev[k % per], col = color.toLowerCase();
    l.blend = blend; l.opacity = Math.max(0, Math.min(1, op * strength)); l.name = `${preset.name} · ${modeName(blend)}`;
    if (l._col !== col) fillStackLayer(l, col, selMask(app));
  });
  pv.preset = preset;
  app.requestRender();
  return true;
}
export function endPreview(app) {
  const pv = app.stackPreview; if (!pv) return;
  app.stackPreview = null;
  const d = app.doc, keep = d.activeItem;
  for (let i = d.items.length - 1; i >= 0; i--) if (pv.made.includes(d.items[i]) || d.items[i]._preview) d.items.splice(i, 1);
  if (keep && !pv.made.includes(keep)) d.active = d.items.indexOf(keep);
  d.active = Math.max(0, Math.min(d.active, d.items.length - 1));
  app.requestRender();
}

function addAsLayers(app, preset) {
  // layers switched off (or on) in the Layers panel while previewing stay that way when applied
  const pvm = app.stackPreview && app.stackPreview.made, n0 = preset.layers.length;
  const vis = pvm && pvm.length >= n0 ? pvm.slice(0, n0).map((l) => l.visible) : null;
  endPreview(app);
  const d = app.doc, tg = targets(app);
  if (!tg.list.length && !tg.group) { toast('Pick a paint layer (or several in the Layers panel)'); return; }
  const n = preset.layers.length;
  if (!app.canAddRaster(n)) return;
  // several picked layers: group them first, then clip the stack to the folder
  if (tg.multi) { groupPicked(app, tg.picked); clearPicked(); }
  const anchor = tg.multi ? d.activeItem : tg.group || tg.list[0];
  structCmd(app, 'Colouring stack: ' + preset.name, () => {
    const items = d.items, base = items.indexOf(anchor);
    let at = base + 1;
    while (at < items.length && items[at].clip) at++; // above the base's existing clipping layers
    // a single loose layer: it and its stack go into their own folder, so the stack stays
    // tidy (fold it, hide it or move it as one)
    const folder = anchor.type !== 'group' && !anchor.groupId ? new Layer(d.width, d.height, { type: 'group', name: `${preset.name} stack` }) : null;
    const gid = folder ? folder.id : anchor.type === 'group' ? null : anchor.groupId;
    const made = stackLayers(d, preset, gid, selMask(app));
    if (vis) made.forEach((l, k) => { if (vis[k] === false) l.visible = false; });
    if (folder) for (let k = base; k < at; k++) items[k].groupId = folder.id;
    items.splice(at, 0, ...made);
    if (folder) items.splice(at + made.length, 0, folder);
    d.active = at + made.length - 1;
  });
  if (tg.multi && /^New Group/.test(anchor.name)) anchor.name = `${preset.name} stack`;
  toast(`${preset.name}: ${n} clipped colour layers added${tg.multi || tg.group ? ' above the folder' : anchor.groupId ? ' in the folder' : ''}`);
}

function bakeInto(app, preset) {
  endPreview(app);
  const tg = targets(app);
  const list = tg.list.filter((x) => !app.doc.isLocked(x));
  if (!list.length) { toast('Pick an unlocked paint layer'); return; }
  const before = list.map((l) => { const c = document.createElement('canvas'); c.width = l.canvas.width; c.height = l.canvas.height; c.getContext('2d').drawImage(l.canvas, 0, 0); return c; });
  const mask = selMask(app);
  const after = list.map((l, i) => {
    const b = bakeStack(l.canvas, preset.layers); if (!mask) return b;
    // only the selected parts change: the original outside the selection, the stack inside it
    // (summed, so a soft selection edge blends smoothly)
    const inside = b.getContext('2d'); inside.globalCompositeOperation = 'destination-in'; inside.drawImage(mask, 0, 0);
    const o = makeCanvas(l.canvas.width, l.canvas.height), ox = o.getContext('2d');
    ox.drawImage(before[i], 0, 0); ox.globalCompositeOperation = 'destination-out'; ox.drawImage(mask, 0, 0);
    ox.globalCompositeOperation = 'lighter'; ox.drawImage(b, 0, 0);
    return o;
  });
  const put = (arr) => list.forEach((l, i) => { const x = l.canvas.getContext('2d'); x.save(); x.globalCompositeOperation = 'copy'; x.drawImage(arr[i], 0, 0); x.restore(); touch(l.canvas); });
  put(after);
  app.history.push({ label: 'Colouring stack: ' + preset.name, bytes: list.reduce((a, l) => a + l.canvas.width * l.canvas.height * 8, 0), undo() { put(before); app.changed(); }, redo() { put(after); app.changed(); } });
  app.changed();
  toast(`${preset.name} baked into ${list.length} layer${list.length > 1 ? 's' : ''}`);
}

// save the clipped solid-colour layers above the active base as a new preset
async function saveFromLayers(app) {
  const d = app.doc, items = d.items;
  let i = d.active;
  while (i > 0 && items[i].clip) i--;
  const clips = [];
  for (let j = i + 1; j < items.length && items[j].clip; j++) {
    const l = items[j]; if (l.type !== 'raster') continue;
    const known = l.fill || l._col;
    if (known) { clips.push([known, l.blend, l.opacity]); continue; }
    // its colour: the first solid pixel (a stack filled only inside a selection is see-through elsewhere)
    const x = l.canvas.getContext('2d', { willReadFrequently: true }), W = l.canvas.width, H = l.canvas.height;
    let px = x.getImageData(Math.floor(W / 2), Math.floor(H / 2), 1, 1).data;
    if (px[3] < 128) { const st = Math.max(1, Math.floor(Math.min(W, H) / 64)), all = x.getImageData(0, 0, W, H).data; px = null; for (let y = 0; y < H && !px; y += st) for (let i = 0; i < W; i += st) { const k = (y * W + i) * 4; if (all[k + 3] >= 250) { px = all.slice(k, k + 4); break; } } }
    if (!px || px[3] < 128) continue;
    clips.push(['#' + [px[0], px[1], px[2]].map((v) => v.toString(16).padStart(2, '0')).join(''), l.blend, l.opacity]);
  }
  if (!clips.length) { toast('Select a layer that has solid colour clipping layers above it'); return null; }
  const name = await promptDialog('Name for this colouring stack', 'My stack ' + (userPresets().length + 1));
  if (!name) return null;
  const list = userPresets(); list.push({ name, layers: clips.reverse(), user: true });
  store.prefs.set('stacks.user', list);
  toast(`Saved “${name}” (${clips.length} layers)`);
  return true;
}

// Like the gradient map: the stack is shown on the canvas while you adjust it — each colour, its
// blend mode and opacity, and the overall strength — and only applied when you choose how.
function openStackEditor(app, preset, anchor) {
  endPreview(app);
  const work = { name: preset.name, note: preset.note, layers: preset.layers.map((l) => [...l]) };
  let strength = 1, done = false;
  const scaled = () => ({ ...work, layers: work.layers.map(([c, b, o]) => [c, b, Math.max(0, Math.min(1, o * strength))]) });
  if (!startPreview(app, work)) return;
  updatePreview(app, work, strength);
  const refresh = (rebuild) => { if (done) return; if (rebuild || !updatePreview(app, work, strength)) { startPreview(app, work); updatePreview(app, work, strength); } };
  const finish = (how) => {
    if (done) return; done = true;
    const pr = scaled();
    if (how === 'layers') addAsLayers(app, pr); else if (how === 'onto') bakeInto(app, pr); else endPreview(app);
  };
  const body = h('div', { class: 'stacks stack-edit' });
  const rows = h('div');
  const build = () => {
    rows.innerHTML = '';
    work.layers.forEach((L, i) => {
      const col = h('input', { type: 'color', value: L[0].toLowerCase() });
      col.oninput = () => { L[0] = col.value; refresh(); };
      const sel = h('select', { class: 'stack-blend' }, ...BLEND_MODES.map(([m, n]) => h('option', { value: m, selected: m === L[1] || undefined }, n)));
      sel.onchange = () => { L[1] = sel.value; refresh(); };
      const op = field('Opacity', { min: 0, max: 1, step: 0.01, value: L[2], fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { L[2] = v; refresh(); } });
      const del = h('button', { class: 'icon-btn', title: 'Remove this colour', onclick: () => { if (work.layers.length < 2) return; work.layers.splice(i, 1); build(); refresh(true); } }, '×');
      rows.append(h('div', { class: 'stack-edit-row' }, h('div', { class: 'stack-edit-top' }, col, sel, del), op));
    });
    rows.append(h('button', { class: 'small-btn', onclick: () => { work.layers.unshift(['#ffffff', 'soft-light', 0.5]); build(); refresh(true); } }, '＋ Add a colour layer (on top)'));
  };
  build();
  body.append(
    h('p', { class: 'hint' }, 'Shown on the canvas — nothing is applied until you choose below. Colour layers are listed top to bottom.'),
    field('Strength', { min: 0, max: 1, step: 0.01, value: 1, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { strength = v; refresh(); } }),
    rows,
    h('div', { class: 'stack-edit-acts' },
      h('button', { class: 'small-btn on', onclick: () => { finish('layers'); closePopover(); } }, 'Apply as layers'),
      h('button', { class: 'small-btn', onclick: () => { finish('onto'); closePopover(); } }, 'Apply onto layer'),
      h('button', { class: 'small-btn', onclick: async () => { const name = await promptDialog('Name for this colouring stack', work.name + ' (mine)'); if (!name) return; store.prefs.set('stacks.user', [...userPresets().filter((u) => u.name !== name), { name, layers: scaled().layers, user: true }]); toast(`Saved “${name}”`); } }, 'Save as my stack…'),
      h('button', { class: 'small-btn', onclick: () => { finish('cancel'); closePopover(); setTimeout(() => openStacks(app, anchor), 0); } }, '‹ Other stacks')));
  const head = [h('button', { class: 'small-btn', onclick: () => { finish('cancel'); closePopover(); } }, 'Cancel'), h('button', { class: 'small-btn on', onclick: () => { finish('layers'); closePopover(); } }, 'Apply')];
  // like the gradient map, closing it (tapping outside) keeps what you see, as layers
  openPopover(anchor, { title: 'Stack: ' + preset.name, body, head, width: 360, key: 'stack-edit', sticky: true, onClose: () => finish('layers'), onCancel: () => finish('cancel') });
}

export function openStacks(app, anchor) {
  if (cancelEditPopover()) return;
  const body = h('div', { class: 'stacks' });
  let jobs = [], raf = 0;
  const build = () => {
    body.innerHTML = ''; jobs = []; cancelAnimationFrame(raf);
    const tg = targets(app);
    const who = tg.multi ? `${tg.list.length} picked layers → grouped, stack clips to the folder` : tg.group ? `Folder “${tg.group.name}”` : tg.list[0] ? `Layer “${tg.list[0].name}”` : 'No paint layer selected';
    const base = thumbBase(app, tg);
    const pvBar = h('div', { class: 'stack-pv' });
    const head = h('div', { class: 'stack-head' }, base ? h('div', { class: 'stack-thumb orig', title: 'Without a stack' }, thumbOf(base, null)) : null,
      h('p', { class: 'hint' }, 'Applies to: ' + who, base ? h('br') : null, base ? 'Tap a picture to see that stack on the canvas and adjust it before applying.' : null));
    body.append(head, h('button', { class: 'small-btn', style: { margin: '6px 0' }, onclick: () => { closePopover(); setTimeout(() => openFilters(app, anchor), 0); } }, 'Filters (film, noir, bloom, halftone…) ›'), pvBar);
    const rows = [];
    const showBar = () => {
      const pv = app.stackPreview; pvBar.innerHTML = '';
      for (const r of rows) r.row.classList.toggle('previewing', !!pv && pv.preset === r.pr);
      if (!pv) return;
      pvBar.append(h('b', {}, 'Previewing ' + pv.preset.name),
        h('button', { class: 'small-btn on', onclick: () => { const pr = pv.preset; addAsLayers(app, pr); closePopover(); } }, 'Keep as layers'),
        h('button', { class: 'small-btn', onclick: () => { const pr = pv.preset; bakeInto(app, pr); closePopover(); } }, 'Onto layer'),
        h('button', { class: 'small-btn', onclick: () => { endPreview(app); closePopover(); } }, 'Cancel'));
    };
    for (const pr of [...STACK_PRESETS, ...userPresets()]) {
      const sw = h('div', { class: 'stack-sw' }, ...pr.layers.map(([c, b, o]) => h('span', { title: `${c} · ${modeName(b)} ${Math.round(o * 100)}%`, style: { background: c } })));
      const th = base ? h('button', { class: 'stack-thumb', title: 'Open: see it on the canvas and adjust it', onclick: () => { closePopover(); setTimeout(() => openStackEditor(app, pr, anchor), 0); } }) : null;
      if (th) jobs.push(() => th.append(thumbOf(base, pr.layers)));
      const row = h('div', { class: 'stack-row' }, th,
        h('div', { class: 'stack-info' }, h('b', {}, pr.name), h('small', {}, pr.layers.map(([, b, o]) => `${modeName(b)} ${Math.round(o * 100)}%`).join(' · ') + (pr.note ? ' — ' + pr.note : '')), sw),
        h('div', { class: 'stack-acts' },
          h('button', { class: 'small-btn on', title: 'Add as separate clipped layers', onclick: () => { addAsLayers(app, pr); closePopover(); } }, 'As layers'),
          h('button', { class: 'small-btn', title: 'Bake into the selected layer(s)', onclick: () => { bakeInto(app, pr); closePopover(); } }, 'Onto layer'),
          pr.user ? h('button', { class: 'small-btn', title: 'Delete preset', onclick: () => { store.prefs.set('stacks.user', userPresets().filter((u) => u.name !== pr.name)); build(); } }, '×') : null));
      body.append(row); rows.push({ row, pr });
    }
    // draw the pictures a few per frame so the list opens at once
    const pump = () => { const t0 = performance.now(); while (jobs.length && performance.now() - t0 < 12) jobs.shift()(); if (jobs.length) raf = requestAnimationFrame(pump); };
    raf = requestAnimationFrame(pump);
    showBar();
    body.append(h('button', { class: 'small-btn', style: { marginTop: '8px' }, onclick: async () => { if (await saveFromLayers(app)) build(); } }, '＋ Save the clipping layers above this layer as a preset'));
  };
  build();
  openPopover(anchor, { title: 'Colouring stacks', body, width: 420, key: 'stacks', onClose: () => { cancelAnimationFrame(raf); endPreview(app); } });
}
