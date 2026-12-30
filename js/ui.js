// UI panels: popovers, sliders, color, brushes (+Brush Studio), layers, actions, adjustments,
// gallery, dialogs, and the selection / transform / move / fill tools' context bars.
import {
  $, h, uid, clamp, toast, dialog, confirmDialog, promptDialog, download, downloadMany, pickFile, makeCanvas, cloneCanvas,
  hsvToRgb, rgbToHsv, rgbToHex, hexToRgb, field, switchRow, seg, pct, canvasToBlob, loadImage,
} from './util.js';
import { ICONS } from './icons.js';
import { Doc, Layer, Track, BLEND_MODES, blendShort } from './doc.js';
import { snapshot, pixelCmd, withUndo, touch } from './history.js';
import { StrokeEngine } from './engine.js';
import { DEFAULT_BRUSHES, GRAINS, getTipMask, preloadBrush, newBrushFrom, strokePreviewPoints, rawImageToMaskCanvas } from './brushes.js';
import { importBrushFiles } from './importers.js';
import * as Ibis from './ibis.js';
import * as Media from './media.js';
import * as Pal from './palettes.js';
import * as Backup from './backup.js';
import * as AutoBackup from './autobackup.js';
import * as Platform from './platform.js';
import * as X from './exporters.js';
import { encodeVideo, hevcSupported } from './video.js';
import { hooks } from './motion.js';
import { QUALITIES as TL_QUALITIES } from './timelapse.js';
import { ADJUSTMENTS, FloatingTransform, alphaBounds, wandMask, wandRegion, regionToCanvas, GRADIENT_PRESETS, gaussian, curveLUT } from './tools.js';
import { FILTER_LOOKS, runLook } from './looks.js';
import { parallelAdjust, wandRegionAsync } from './pool.js';
import * as store from './storage.js';
import { VERSION } from './version.js';
import { openStacks } from './stacks.js';
import { openOutline } from './filters.js';
import { pickedLayers, membersOf } from './layers.js';
import * as Toon from './webtoon.js';
import { insertLayer, structCmd, openLayers, onDocChanged, closeLayerSheet } from './layers.js';
export { insertLayer, structCmd, openLayers, onDocChanged, closeLayerSheet };

// ───────── popover / floating windows ─────────
// Any panel opened with `float: true` gets a pin button that turns it into a floating
// window: draggable by its title bar, stays open while you paint, remembers its position.
let pop = null;
const floats = new Map();
// sticky: the popover stays open while the canvas is touched (pinch / pan / zoom the view), e.g.
// adjustments with a live preview — they finish only with their own Apply / Cancel
export const popoverSticky = () => !!(pop && pop.sticky);
export function openPopover(anchor, { title, body, width = 340, head = [], onClose, key, float = false, side = false, sticky = false, onCancel = null }) {
  const k = key || title;
  if (floats.has(k)) { const f = floats.get(k).el; f.classList.remove('flash'); void f.offsetWidth; f.classList.add('flash'); return null; }
  if (pop && pop.key === k) { closePopover(); return null; }
  closePopover();
  const el = $('#popover');
  el.innerHTML = '';
  el.style.width = width + 'px';
  const headBox = h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, ...head);
  if (float) headBox.append(h('button', { class: 'icon-btn', title: 'Float this panel (keeps it open while you draw)', html: PIN_ICON, onclick: () => floatify() }));
  el.append(h('div', { class: 'pop-head' }, h('h3', {}, title), headBox));
  const bodyEl = h('div', { class: 'pop-body' });
  if (body) bodyEl.append(body);
  el.append(bodyEl);
  el.hidden = false;
  const r = anchor.getBoundingClientRect();
  const W = Math.min(width, innerWidth - 16);
  const left = clamp(r.left + r.width / 2 - W / 2, 8, innerWidth - W - 8);
  el.style.left = left + 'px';
  el.style.top = (r.bottom + 12) + 'px';
  if (side) {
    // beside a sidebar button: to its right (left in right-hand mode), vertically kept on screen
    const right = document.body.classList.contains('right-handed');
    const sb = anchor.closest('#sidebar') ? anchor.closest('#sidebar').getBoundingClientRect() : r;
    el.style.left = (right ? Math.max(8, sb.left - W - 12) : Math.min(sb.right + 12, innerWidth - W - 8)) + 'px';
    el.style.maxHeight = innerHeight - 16 + 'px';
    const place = () => { const H = el.offsetHeight; el.style.top = clamp(r.top + r.height / 2 - H / 2, 8, Math.max(8, innerHeight - H - 8)) + 'px'; };
    place();
    // re-place whenever the content grows (e.g. more save points), so it never runs off screen
    if (window.ResizeObserver) { const ro = new ResizeObserver(() => { if (el.hidden) ro.disconnect(); else place(); }); ro.observe(el); }
  } else {
    const arrow = h('div', { class: 'pop-arrow', style: { left: clamp(r.left + r.width / 2 - left, 24, W - 24) + 'px' } });
    el.append(arrow);
    // anchored low on the screen (the bottom context bar): open above it
    if (r.top > innerHeight * 0.6) {
      el.style.maxHeight = Math.max(160, r.top - 28) + 'px';
      el.style.top = Math.max(8, r.top - 12 - el.offsetHeight) + 'px';
      arrow.classList.add('below');
    } else el.style.maxHeight = '';
  }
  pop = { el, anchor, onClose, key: k, body: bodyEl, sticky, onCancel };
  const floatify = () => {
    const rect = el.getBoundingClientRect();
    pop = null; el.hidden = true;
    makeFloat(k, title, width, headBox, bodyEl, onClose, rect);
  };
  return pop;
}
const PIN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="6" width="16" height="13" rx="2"/><path d="M4 10h16M8 3h8"/></svg>';

function makeFloat(key, title, width, headBox, bodyEl, onClose, rect) {
  const saved = store.prefs.get('float:' + key, null);
  for (const b of headBox.querySelectorAll('[title^="Float"]')) b.remove();
  const close = h('button', { class: 'float-close', title: 'Close', onclick: () => closeFloat(key) }, '×');
  const bar = h('div', { class: 'float-head' }, h('span', { class: 'float-grip' }), h('h3', {}, title), headBox, close);
  const win = h('div', { class: 'float-win' }, bar, bodyEl);
  win.dataset.key = key;
  win.style.width = Math.min(width, innerWidth - 16) + 'px';
  const place = (x, y) => {
    const w = win.offsetWidth || width, hh = win.offsetHeight || 200;
    win.style.left = clamp(x, 4, innerWidth - w - 4) + 'px';
    const top = clamp(y, 4, innerHeight - Math.min(hh, 120));
    win.style.top = top + 'px';
    // the whole window stays on screen; its contents scroll inside it
    win.style.maxHeight = document.body.classList.contains('mode-animate') ? `max(260px, calc(${innerHeight - top - 12}px - var(--tl-h, 0px)))` : Math.max(220, innerHeight - top - 12) + 'px';
  };
  $('#overlay-ui').append(win);
  place(saved ? saved.x : rect.left, saved ? saved.y : rect.top);
  let st = null;
  bar.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, input, select')) return;
    if (document.body.classList.contains('classic-ui') && (key === 'layers' || key === 'color')) return; // docked
    e.preventDefault(); bar.setPointerCapture(e.pointerId);
    st = { x: e.clientX, y: e.clientY, l: win.offsetLeft, t: win.offsetTop };
    bringToFront(win);
  });
  bar.addEventListener('pointermove', (e) => { if (st) place(st.l + e.clientX - st.x, st.t + e.clientY - st.y); });
  const end = () => { if (!st) return; st = null; store.prefs.set('float:' + key, { x: win.offsetLeft, y: win.offsetTop }); };
  bar.addEventListener('pointerup', end); bar.addEventListener('pointercancel', end);
  win.addEventListener('pointerdown', () => bringToFront(win));
  floats.set(key, { el: win, onClose });
  bringToFront(win);
}
let zTop = 15;
const bringToFront = (w) => { w.style.zIndex = ++zTop; };
export function closeFloat(key) {
  const f = floats.get(key); if (!f) return;
  floats.delete(key); f.el.remove(); f.onClose && f.onClose();
}
// Classic layout: Colours and Layers sit docked on the right (they are the floating windows,
// placed by css/classic.css). Leaving the layout closes the docked copies again.
export function dockClassic(app) {
  const on = document.body.classList.contains('classic-ui');
  if (!on) { if (dockClassic.made) { closeFloat('layers'); closeFloat('color'); dockClassic.made = false; } return; }
  if (!app.doc || $('#studio').hidden) return;
  const pin = () => { const b = document.querySelector('#popover [title^="Float"]'); if (b) b.click(); else closePopover(); };
  if (!floats.has('color')) { closePopover(); openColor(app, $('#btn-color')); pin(); }
  if (floats.has('layers')) closeFloat('layers'); // rebuilt for the canvas that is open now
  closePopover(); openLayers(app, $('#btn-layers')); pin();
  dockClassic.made = true;
}
export const floatOpen = (key) => floats.has(key);
// open a panel directly as a floating window (e.g. the Reference companion)
export function openFloating(key, title, { width = 320, head = [], body, onClose, at }) {
  if (floats.has(key)) return;
  const headBox = h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } }, ...head);
  makeFloat(key, title, width, headBox, body, onClose, at || { left: innerWidth - width - 90, top: 80 });
}
export const isFloating = (key) => floats.has(key);
// the Cut library in a floating window, over the canvas (to pick a cut to draw over)
export async function openCutLibrary(app, opts = {}) {
  if (floats.has('cuts')) { closeFloat('cuts'); }
  const { sakugaPlayer } = await import('./learn/sakuga.js');
  const body = h('div', { class: 'cut-float' });
  let stop = null;
  openFloating('cuts', 'Cut library', { width: Math.min(640, innerWidth - 40), body, onClose: () => { stop && stop(); } });
  stop = sakugaPlayer(body, { ...opts, onLeave: () => closeFloat('cuts') });
}
export function closeAllFloats() { for (const k of [...floats.keys()]) closeFloat(k); }
// an edit that is previewing (gradient map, filter, colouring stack): backing out of it (its menu
// button tapped again) throws the preview away and closes it, rather than applying it and opening
// the menu over it. Returns true when there was one.
export function cancelEditPopover() {
  if (!pop || !pop.onCancel) return false;
  const p = pop; pop = null;
  $('#popover').hidden = true;
  p.onCancel();
  return true;
}
export function closePopover() {
  if (!pop) return;
  const p = pop; pop = null;
  $('#popover').hidden = true;
  p.onClose && p.onClose();
}
document.addEventListener('pointerdown', (e) => {
  if (!pop) return;
  if (pop.el.contains(e.target) || pop.anchor.contains(e.target) || e.target.closest('.modal-bg, .side-sheet, .blend-pop, .drag-ghost, .float-win')) return;
  if (e.target.id === 'view') return; // handled by the canvas (closes too)
  closePopover();
}, true);

// ───────── sidebar vertical sliders ─────────
export function vslider(app, el, kind) {
  const knob = el.querySelector('.knob'), fill = el.querySelector('.fill');
  const bubble = $('#slider-bubble');
  const get = () => {
    const b = app.brushFor(app.paintToolName());
    if (kind === 'size') return Math.sqrt((app.getSize() - 1) / Math.max(1, b.maxSize - 1));
    return app.getOpacity();
  };
  const set = (v) => {
    const b = app.brushFor(app.paintToolName());
    if (kind === 'size') app.setSize(Math.max(1, 1 + v * v * (b.maxSize - 1)));
    else app.setOpacity(Math.max(0.01, v));
  };
  // Save points of the current brush, shown as bold marks on BOTH sliders (Procreate-style):
  // size marks on the size slider, their opacities on the opacity slider. The knob lights up when
  // it sits on one, dragging snaps onto them, tapping one jumps to it.
  const marks = h('div', { class: 'vs-marks' });
  el.insertBefore(marks, knob);
  let marksKey = '';
  const pointVals = () => {
    const b = app.brushFor(app.paintToolName());
    return (store.prefs.get('brushPoints', {})[app.sizeKey()] || []).map((p) => ({ size: p.size, opacity: p.opacity,
      v: kind === 'size' ? Math.sqrt(Math.max(0, p.size - 1) / Math.max(1, b.maxSize - 1)) : (p.opacity ?? 1) }));
  };
  const onPoint = () => {
    const cur = kind === 'size' ? app.getSize() : app.getOpacity();
    return pointVals().some((p) => Math.abs((kind === 'size' ? p.size : p.opacity) - cur) < (kind === 'size' ? 0.05 : 0.005));
  };
  const drawMarks = () => {
    const pts = pointVals(), key = kind + app.sizeKey() + ':' + pts.map((p) => p.v.toFixed(3)).join(',');
    if (key === marksKey) return;
    marksKey = key; marks.innerHTML = '';
    for (const p of pts) { const v = clamp(p.v, 0, 1); marks.append(h('i', { style: { bottom: `calc(${v * 100}% - ${v * 14}px + 7px)` } })); }
  };
  const sync = () => {
    const v = clamp(get(), 0, 1);
    knob.style.bottom = `calc(${v * 100}% - ${v * 14}px)`;
    fill.style.height = v * 100 + '%';
    drawMarks();
    knob.classList.toggle('on-mark', onPoint());
  };
  const show = () => {
    const r = el.getBoundingClientRect();
    bubble.hidden = false;
    bubble.innerHTML = '';
    if (kind === 'size') {
      const s = app.getSize(), c = makeCanvas(108, 108), x = c.getContext('2d');
      const rr = Math.min(50, (s * app.view.zoom) / 2);
      x.fillStyle = app.color; x.beginPath(); x.arc(54, 54, Math.max(1, rr), 0, Math.PI * 2); x.fill();
      bubble.append(c, h('span', {}, (s >= 10 ? Math.round(s) : Math.round(s * 10) / 10) + ' px'));
    } else bubble.append(h('span', {}, pct(app.getOpacity())));
    const right = document.body.classList.contains('right-handed');
    bubble.style.left = right ? '' : r.right + 10 + 'px';
    bubble.style.right = right ? innerWidth - r.left + 10 + 'px' : '';
    bubble.style.top = r.top + r.height * (1 - clamp(get(), 0, 1)) - 30 + 'px';
  };
  let active = false, snapped = null, hold = null, start = null;
  // the save point whose mark is nearest the finger (within tol px), if any
  const nearMark = (e, tol) => {
    const r = el.getBoundingClientRect(), fromBottom = r.bottom - e.clientY;
    // each mark only pulls within a share of the gap to its neighbours, so the sizes between two
    // close save points can still be reached (they used to swallow the whole space between them)
    const ys = pointVals().map((p) => ({ p, y: clamp(p.v, 0, 1) * (r.height - 14) + 7 }));
    let best = null, bd = Infinity;
    for (const a of ys) {
      let gap = Infinity; for (const b of ys) if (b !== a && Math.abs(b.y - a.y) > 0.5) gap = Math.min(gap, Math.abs(b.y - a.y));
      const d = Math.abs(a.y - fromBottom), t = Math.min(tol, gap * 0.2);
      if (d < t && d < bd) { bd = d; best = a.p; }
    }
    return best;
  };
  const applyPoint = (p, both) => {
    if (kind === 'size' || both) app.setSize(p.size);
    if ((kind !== 'size' || both) && p.opacity != null) app.setOpacity(p.opacity);
    if (both) app.updateSliders();
  };
  const onPos = (e, tap) => {
    const r = el.getBoundingClientRect();
    const v = clamp(1 - (e.clientY - r.top) / r.height, 0, 1);
    // tapping a mark jumps to that save point (size + opacity); dragging snaps onto marks
    snapped = nearMark(e, tap ? 12 : 6);
    if (snapped) applyPoint(snapped, tap); else set(v);
    sync(); show();
    app.onBrushValues && app.onBrushValues();
    if (snapped) bubble.append(h('small', { class: 'vs-snap' }, '★ Save point' + (tap ? ` · ${Math.round(snapped.size)} px · ${Math.round((snapped.opacity ?? 1) * 100)}%` : '')));
  };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); active = true; el.setPointerCapture(e.pointerId); start = { x: e.clientX, y: e.clientY };
    onPos(e, true);
    // hold still: step by 1 or 10 with buttons
    clearTimeout(hold); hold = setTimeout(() => { active = false; bubble.hidden = true; stepper(); }, 480);
  });
  el.addEventListener('pointermove', (e) => {
    if (!active) return;
    if (hold && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6) { clearTimeout(hold); hold = null; }
    onPos(e);
  });
  const end = () => { clearTimeout(hold); hold = null; active = false; bubble.hidden = true; };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  // −10 −1 value +1 +10 panel next to the slider (size in px, opacity in %)
  const stepper = () => {
    document.querySelectorAll('.vs-stepper').forEach((x) => x.remove());
    const r = el.getBoundingClientRect(), right = document.body.classList.contains('right-handed');
    const val = h('b', {});
    const show2 = () => { val.textContent = kind === 'size' ? (app.getSize() >= 10 ? Math.round(app.getSize()) : Math.round(app.getSize() * 10) / 10) + ' px' : Math.round(app.getOpacity() * 100) + '%'; sync(); app.onBrushValues && app.onBrushValues(); };
    const step = (n) => {
      const b = app.brushFor(app.paintToolName());
      if (kind === 'size') app.setSize(clamp(Math.round(app.getSize()) + n, 1, b.maxSize));
      else app.setOpacity(clamp(Math.round(app.getOpacity() * 100 + n) / 100, 0.01, 1));
      show2();
    };
    const btn = (label, n) => {
      const x = h('button', { class: 'rstep-b' + (Math.abs(n) > 1 ? ' big' : '') }, label);
      let t = null, rep = null; const stop = () => { clearTimeout(t); clearInterval(rep); };
      x.addEventListener('pointerdown', (e) => { e.preventDefault(); step(n); t = setTimeout(() => { rep = setInterval(() => step(n), 70); }, 380); });
      for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) x.addEventListener(ev, stop);
      return x;
    };
    const panel = h('div', { class: 'vs-stepper glass' }, h('small', {}, kind === 'size' ? 'Size' : 'Opacity'),
      h('div', { class: 'vs-step-row' }, btn('−10', -10), btn('−1', -1), val, btn('+1', 1), btn('+10', 10)),
      h('button', { class: 'vs-step-save', onclick: () => {
        const all = store.prefs.get('brushPoints', {}), k = app.sizeKey(), list = all[k] || [];
        const cur = { size: Math.round(app.getSize() * 10) / 10, opacity: Math.round(app.getOpacity() * 100) / 100 };
        if (!list.some((p) => p.size === cur.size && p.opacity === cur.opacity)) { list.push(cur); list.sort((a, c) => a.size - c.size || a.opacity - c.opacity); all[k] = list; store.prefs.set('brushPoints', all); }
        app.updateSliders(); toast('★ Saved ' + cur.size + ' px · ' + Math.round(cur.opacity * 100) + '%', 1600);
      } }, '★ Save as a point'));
    panel.style.top = clamp(r.top + r.height * (1 - clamp(get(), 0, 1)) - 40, 8, innerHeight - 120) + 'px';
    if (right) panel.style.right = innerWidth - r.left + 12 + 'px'; else panel.style.left = r.right + 12 + 'px';
    document.body.append(panel);
    show2();
    const away = (e) => { if (!panel.contains(e.target) && !el.contains(e.target)) { panel.remove(); document.removeEventListener('pointerdown', away, true); } };
    setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
  };
  sync();
  return { sync };
}


export function bindColorButton(app, btn) {
  let st = null;
  const dot = h('div', { style: { position: 'fixed', width: '34px', height: '34px', borderRadius: '50%', border: '3px solid #fff', pointerEvents: 'none', zIndex: 40, marginLeft: '-17px', marginTop: '-17px', boxShadow: '0 4px 14px rgba(0,0,0,.5)' } });
  btn.addEventListener('pointerdown', (e) => { st = { x: e.clientX, y: e.clientY, drag: false }; btn.setPointerCapture(e.pointerId); });
  btn.addEventListener('pointermove', (e) => {
    if (!st) return;
    if (!st.drag && Math.hypot(e.clientX - st.x, e.clientY - st.y) > 16) { st.drag = true; dot.style.background = app.color; document.body.append(dot); }
    if (st.drag) { dot.style.left = e.clientX + 'px'; dot.style.top = e.clientY + 'px'; }
  });
  btn.addEventListener('pointerup', (e) => {
    if (!st) return;
    const s = st; st = null; dot.remove();
    if (!s.drag) { openColor(app, btn); return; }
    // ColorDrop: drop the color onto the canvas to flood-fill
    const r = app.canvas.getBoundingClientRect();
    if (e.clientY > r.top + 56) {
      const p = app.screenToDoc(e.clientX - r.left, e.clientY - r.top);
      if (p.x >= 0 && p.y >= 0 && p.x < app.doc.width && p.y < app.doc.height) app.fillAt(p.x, p.y);
    }
  });
  btn.addEventListener('pointercancel', () => { st = null; dot.remove(); });
}

const COLOR_TABS = [
  ['ring', 'Disc', '<circle cx="12" cy="12" r="9"/><rect x="8" y="8" width="8" height="8"/>'],
  ['triangle', 'Triangle', '<circle cx="12" cy="12" r="9"/><path d="M12 6.5 17 15H7z"/>'],
  ['square', 'Classic', '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 15h16"/>'],
  ['values', 'Value', '<path d="M5 8h14M5 12h14M5 16h14"/><circle cx="9" cy="8" r="1.6" fill="currentColor"/><circle cx="15" cy="12" r="1.6" fill="currentColor"/><circle cx="11" cy="16" r="1.6" fill="currentColor"/>'],
  ['harmony', 'Harmony', '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="5.5" r="2" fill="currentColor"/><circle cx="6.4" cy="15.3" r="2"/><circle cx="17.6" cy="15.3" r="2"/>'],
  ['palettes', 'Palettes', '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>'],
];
// Color panel: Triangle (hue ring + SV triangle), Classic square, Values, Palettes —
// with Hue / Saturation / Brightness bars underneath that work in every mode.
// target (optional): another colour to edit with the full panel, e.g. the background:
// { get(): hex, set(hex, commit), title, key }
const SLIDERS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 3v18M3 17h18"/><circle cx="6" cy="8" r="2.2" fill="currentColor"/><circle cx="15" cy="17" r="2.2" fill="currentColor"/></svg>';
// HSL (lightness: black … the colour … white), for the two floating sliders
const rgbToHsl = (r, g, b) => {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [null, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let hh = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hh *= 60; if (hh < 0) hh += 360;
  return [hh, s, l];
};
const hslToHex = (hh, s, l) => {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((hh / 60) % 2 - 1)), m = l - c / 2;
  const [r, g, b] = hh < 60 ? [c, x, 0] : hh < 120 ? [x, c, 0] : hh < 180 ? [0, c, x] : hh < 240 ? [0, x, c] : hh < 300 ? [x, 0, c] : [c, 0, x];
  return rgbToHex(Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255));
};
// two sliders in a small floating window: up / down makes the current colour lighter or darker,
// left / right moves to another hue at the same lightness and strength
export function openColorSliders(app) {
  if (isFloating('color-sliders')) { closeFloat('color-sliders'); return; }
  let [hh, sat, lit] = rgbToHsl(...hexToRgb(app.color)); if (hh == null) hh = 0;
  let selfSet = false;
  const vBar = h('div', { class: 'cs-v' }), vThumb = h('div', { class: 'cs-thumb' }); vBar.append(vThumb);
  const hBar = h('div', { class: 'cs-h' }), hThumb = h('div', { class: 'cs-thumb' }); hBar.append(hThumb);
  const sw = h('div', { class: 'cs-swatch' });
  const hexOf = () => hslToHex(hh, sat, lit);
  const grey = () => sat <= 0.02;
  let greyDrag = false; // a drag that started on a grey stays in the greys
  const paint = () => {
    const pc = (x) => Math.round(x * 100) + '%';
    vBar.style.backgroundImage = `linear-gradient(180deg,#fff,hsl(${hh},${pc(sat)},50%),#000)`;
    // black, white and greys: the bar runs through the shades of grey instead of the hues
    hBar.style.backgroundImage = grey() ? 'linear-gradient(90deg,#000,#fff)'
      : `linear-gradient(90deg,${[0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360].map((a) => `hsl(${a},${pc(sat)},${pc(lit)})`).join(',')})`;
    vThumb.style.top = (1 - lit) * 100 + '%'; hThumb.style.left = (grey() ? lit : hh / 360) * 100 + '%';
    vThumb.style.background = hThumb.style.background = sw.style.background = hexOf();
  };
  const set = (final) => { selfSet = true; app.setColor(hexOf(), final); selfSet = false; paint(); };
  const drag = (el, fn) => {
    let on = false;
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); on = true; greyDrag = grey(); el.setPointerCapture(e.pointerId); fn(e); set(false); });
    el.addEventListener('pointermove', (e) => { if (!on) return; fn(e); set(false); });
    const up = () => { if (!on) return; on = false; set(true); };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  };
  drag(vBar, (e) => { const r = vBar.getBoundingClientRect(); lit = clamp(1 - (e.clientY - r.top) / r.height, 0, 1); });
  drag(hBar, (e) => {
    const r = hBar.getBoundingClientRect(), t = clamp((e.clientX - r.left) / r.width, 0, 1);
    if (greyDrag) lit = t; else hh = t * 359.9;
  });
  const listener = (c) => { if (selfSet) return; const [h2, s2, l2] = rgbToHsl(...hexToRgb(c)); if (h2 != null && s2 > 0.02) hh = h2; sat = s2; lit = l2; paint(); };
  app.colorListeners.add(listener);
  vBar.title = 'Up / down: lighter or darker'; hBar.title = 'Left / right: another hue, same lightness';
  // side by side: the shade bar standing, the hue bar beside it under the colour
  const body = h('div', { class: 'cs-wrap' }, h('div', { class: 'cs-row' }, vBar, h('div', { class: 'cs-side' }, sw, hBar)));
  openFloating('color-sliders', 'Shade & hue', { width: 230, body, onClose: () => app.colorListeners.delete(listener), at: { left: 110, top: 110 } });
  paint();
}

export function openColor(app, anchor, target = null) {
  const curHex = () => (target ? target.get() : app.color);
  let [hh, s, v] = rgbToHsv(...hexToRgb(curHex()));
  const prev = curHex();
  let tab = store.prefs.get('colorTab', 'ring');
  let selfSet = false;
  const body = h('div', { class: 'color-panel' });
  const head = h('div', { class: 'color-chips' });
  const slidersBtn = target ? null : h('button', { class: 'cs-open', title: 'Two floating sliders: lighter / darker, and another hue at the same lightness', onclick: () => openColorSliders(app) }, h('span', { html: SLIDERS_ICON }), 'Float sliders');
  const chipCur = h('div', { class: 'chip-cur' }), chipPrev = h('button', { class: 'chip-prev', title: 'Previous color', onclick: () => setFromHex(prev) });
  head.append(chipPrev, chipCur);
  const tabsEl = h('div', { class: 'pop-tabs' });
  const view = h('div', { class: 'color-view' });
  const bars = h('div', { class: 'hsb-bars' });
  const histQuick = h('div', { class: 'hist-tiles' });
  const histHead = h('div', { class: 'col-sec' }, h('span', null, 'History'),
    h('button', { class: 'col-clear', onclick: () => { app.colorHistory = []; store.prefs.set('colorHistory', []); histKey = ''; quick.render(); renderSw && renderSw(); } }, 'Clear'));
  tabsEl.className = 'col-tabs';
  body.append(view, ...(slidersBtn ? [h('div', { class: 'cs-open-row' }, slidersBtn)] : []), bars, histHead, histQuick, tabsEl);

  const hex = () => rgbToHex(...hsvToRgb(hh, s, v));
  const commit = () => { if (target) target.set(hex(), true); else app.setColor(hex(), true); };
  const apply = () => { selfSet = true; if (target) target.set(hex(), false); else app.setColor(hex(), false); selfSet = false; refresh(); };
  const setFromHex = (c) => { [hh, s, v] = rgbToHsv(...hexToRgb(c)); apply(); commit(); renderTab(); };
  const drag = (el, fn) => {
    let on = false;
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); on = true; el.setPointerCapture(e.pointerId); fn(e, true); });
    el.addEventListener('pointermove', (e) => on && fn(e, false));
    const end = () => { if (on) { on = false; commit(); renderSw && renderSw(); } };
    el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  };

  // ── HSB bars (hue left/right, saturation, dark ↔ bright) ──
  const mkBar = (label, get, set, grad) => {
    const track = h('div', { class: 'hsb-track' }), knob = h('div', { class: 'hsb-knob' }), val = h('span', { class: 'hsb-val' });
    track.append(knob);
    drag(track, (e) => { const r = track.getBoundingClientRect(); set(clamp((e.clientX - r.left) / r.width, 0, 1)); apply(); });
    const row = h('div', { class: 'hsb-row' }, h('span', { class: 'hsb-label' }, label), track, val);
    row.sync = () => { const t = get(); knob.style.left = t * 100 + '%'; track.style.background = grad(); val.textContent = Math.round(t * (label === 'H' ? 360 : 100)) + (label === 'H' ? '°' : '%'); };
    return row;
  };
  const barH = mkBar('H', () => hh / 360, (t) => { hh = Math.min(t, 0.9999) * 360; }, () => 'linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)');
  const barS = mkBar('S', () => s, (t) => { s = t; }, () => `linear-gradient(90deg,${rgbToHex(...hsvToRgb(hh, 0, v))},${rgbToHex(...hsvToRgb(hh, 1, v))})`);
  const barV = mkBar('B', () => v, (t) => { v = t; }, () => `linear-gradient(90deg,#000,${rgbToHex(...hsvToRgb(hh, s, 1))})`);
  bars.append(barH, barS, barV);

  // ── triangle ──
  const TS = 280, R = TS / 2 - 2, RI = R - 24, RT = RI - 5;
  let tri = null;
  const buildTriangle = (shape = 'triangle', extra = null) => {
    const c = h('canvas', { class: 'color-tri', width: TS * 2, height: TS * 2 });
    // inner square (Ring + square mode): saturation left → right, brightness bottom → top
    const SQ = (RI - 6) * Math.SQRT1_2, sq = { x0: TS / 2 - SQ, y0: TS / 2 - SQ, w: SQ * 2 };
    const ring = makeCanvas(TS * 2, TS * 2), rx = ring.getContext('2d'), rid = rx.createImageData(TS * 2, TS * 2);
    for (let y = 0; y < TS * 2; y++) for (let x = 0; x < TS * 2; x++) {
      const dx = x / 2 - TS / 2, dy = y / 2 - TS / 2, d = Math.hypot(dx, dy);
      if (d > R + 0.5 || d < RI - 0.5) continue;
      const hue = ((Math.atan2(dy, dx) * 180 / Math.PI + 90) % 360 + 360) % 360;
      const [r, g, b] = hsvToRgb(hue, 1, 1), k = (y * TS * 2 + x) * 4;
      rid.data[k] = r; rid.data[k + 1] = g; rid.data[k + 2] = b;
      rid.data[k + 3] = 255 * clamp(Math.min(R + 0.5 - d, d - RI + 0.5), 0, 1);
    }
    rx.putImageData(rid, 0, 0);
    const verts = () => {
      const a = (hh - 90) * Math.PI / 180;
      const P = (o) => ({ x: TS / 2 + Math.cos(a + o) * RT, y: TS / 2 + Math.sin(a + o) * RT });
      return { H: P(0), W: P(2 * Math.PI / 3), B: P(4 * Math.PI / 3) };
    };
    const bary = (p, V) => {
      const { H, W, B } = V, det = (W.y - B.y) * (H.x - B.x) + (B.x - W.x) * (H.y - B.y);
      const l1 = ((W.y - B.y) * (p.x - B.x) + (B.x - W.x) * (p.y - B.y)) / det;
      const l2 = ((B.y - H.y) * (p.x - B.x) + (H.x - B.x) * (p.y - B.y)) / det;
      return [l1, l2, 1 - l1 - l2]; // weights of H, W, B
    };
    let triHue = -1, triImg = null;
    const triCanvas = makeCanvas(TS * 2, TS * 2);
    const draw = () => {
      const x = c.getContext('2d');
      x.clearRect(0, 0, TS * 2, TS * 2);
      x.drawImage(ring, 0, 0);
      const a0 = (hh - 90) * Math.PI / 180, mr0 = (R + RI) / 2;
      const marker = (px, py) => { x.beginPath(); x.arc(px * 2, py * 2, 15, 0, Math.PI * 2); x.lineWidth = 5; x.strokeStyle = '#fff'; x.stroke(); x.lineWidth = 2; x.strokeStyle = 'rgba(0,0,0,.55)'; x.stroke(); };
      if (shape === 'square') {
        const X = sq.x0 * 2, Y = sq.y0 * 2, Wd = sq.w * 2;
        x.fillStyle = rgbToHex(...hsvToRgb(hh, 1, 1)); x.fillRect(X, Y, Wd, Wd);
        let gr = x.createLinearGradient(X, 0, X + Wd, 0); gr.addColorStop(0, '#fff'); gr.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = gr; x.fillRect(X, Y, Wd, Wd);
        gr = x.createLinearGradient(0, Y, 0, Y + Wd); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, '#000'); x.fillStyle = gr; x.fillRect(X, Y, Wd, Wd);
        x.lineWidth = 2; x.strokeStyle = 'rgba(255,255,255,0.35)'; x.strokeRect(X + 1, Y + 1, Wd - 2, Wd - 2);
        marker(TS / 2 + Math.cos(a0) * mr0, TS / 2 + Math.sin(a0) * mr0);
        marker(sq.x0 + s * sq.w, sq.y0 + (1 - v) * sq.w);
        if (extra) extra(x, { TS, R, RI });
        return;
      }
      const V = verts();
      if (triHue !== hh) {
        // re-shade the triangle only when the hue changes
        triImg = x.createImageData(TS * 2, TS * 2);
        const [hr, hg, hb] = hsvToRgb(hh, 1, 1), d = triImg.data;
        const x0 = Math.floor(Math.min(V.H.x, V.W.x, V.B.x) * 2), x1 = Math.ceil(Math.max(V.H.x, V.W.x, V.B.x) * 2);
        const y0 = Math.floor(Math.min(V.H.y, V.W.y, V.B.y) * 2), y1 = Math.ceil(Math.max(V.H.y, V.W.y, V.B.y) * 2);
        for (let py = y0; py < y1; py++) for (let px = x0; px < x1; px++) {
          const [wh, ww, wb] = bary({ x: px / 2 + 0.25, y: py / 2 + 0.25 }, V);
          const edge = Math.min(wh, ww, wb);
          if (edge < -0.006) continue;
          const k = (py * TS * 2 + px) * 4;
          d[k] = hr * wh + 255 * ww; d[k + 1] = hg * wh + 255 * ww; d[k + 2] = hb * wh + 255 * ww;
          d[k + 3] = 255 * clamp(1 + edge / 0.006, 0, 1);
        }
        triHue = hh;
        triCanvas.getContext('2d').putImageData(triImg, 0, 0);
      }
      x.drawImage(triCanvas, 0, 0);
      // markers
      const a = (hh - 90) * Math.PI / 180, mr = (R + RI) / 2;
      const ring2 = (px, py, col) => { x.beginPath(); x.arc(px * 2, py * 2, 22, 0, Math.PI * 2); x.lineWidth = 6; x.strokeStyle = '#fff'; x.stroke(); x.lineWidth = 2; x.strokeStyle = 'rgba(0,0,0,.5)'; x.stroke(); };
      ring2(TS / 2 + Math.cos(a) * mr, TS / 2 + Math.sin(a) * mr);
      const wh = s * v, ww = v * (1 - s), wb = 1 - v;
      ring2(V.H.x * wh + V.W.x * ww + V.B.x * wb, V.H.y * wh + V.W.y * ww + V.B.y * wb);
    };
    let mode = null;
    drag(c, (e, first) => {
      const r = c.getBoundingClientRect(), p = { x: (e.clientX - r.left) * TS / r.width, y: (e.clientY - r.top) * TS / r.height };
      const d = Math.hypot(p.x - TS / 2, p.y - TS / 2);
      if (first) mode = d > RI - 3 ? 'ring' : shape;
      if (mode === 'ring') hh = ((Math.atan2(p.y - TS / 2, p.x - TS / 2) * 180 / Math.PI + 90) % 360 + 360) % 360;
      else if (mode === 'square') { s = clamp((p.x - sq.x0) / sq.w, 0, 1); v = clamp(1 - (p.y - sq.y0) / sq.w, 0, 1); }
      else {
        let [wh, ww, wb] = bary(p, verts());
        wh = Math.max(0, wh); ww = Math.max(0, ww); wb = Math.max(0, wb);
        const sum = wh + ww + wb || 1; wh /= sum; ww /= sum;
        v = clamp(wh + ww, 0, 1); s = v > 0 ? clamp(wh / v, 0, 1) : 0;
      }
      apply();
    });
    return { el: c, draw };
  };

  // ── classic square ──
  const buildSquare = () => {
    const sv = makeCanvas(600, 460), svDot = h('div', { class: 'color-dot' });
    const box = h('div', { class: 'color-sv' }, sv, svDot);
    const draw = () => {
      const x = sv.getContext('2d');
      x.fillStyle = rgbToHex(...hsvToRgb(hh, 1, 1)); x.fillRect(0, 0, 600, 460);
      let gr = x.createLinearGradient(0, 0, 600, 0); gr.addColorStop(0, '#fff'); gr.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = gr; x.fillRect(0, 0, 600, 460);
      gr = x.createLinearGradient(0, 0, 0, 460); gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, '#000'); x.fillStyle = gr; x.fillRect(0, 0, 600, 460);
      svDot.style.left = s * 100 + '%'; svDot.style.top = (1 - v) * 100 + '%'; svDot.style.background = hex();
    };
    drag(box, (e) => { const r = box.getBoundingClientRect(); s = clamp((e.clientX - r.left) / r.width, 0, 1); v = clamp(1 - (e.clientY - r.top) / r.height, 0, 1); apply(); });
    return { el: box, draw };
  };

  // ── values ──
  const buildValues = () => {
    const box = h('div', { class: 'color-values' });
    const hexIn = h('input', { class: 'text-in', maxLength: 7 });
    hexIn.addEventListener('change', () => { const val = hexIn.value.startsWith('#') ? hexIn.value : '#' + hexIn.value; if (/^#[0-9a-f]{6}$/i.test(val)) setFromHex(val); });
    const rows = ['R', 'G', 'B'].map((ch, i) => {
      const inp = h('input', { type: 'range', min: 0, max: 255, step: 1 }), out = h('output');
      inp.addEventListener('input', () => { const rgb = hexToRgb(hex()); rgb[i] = +inp.value; [hh, s, v] = rgbToHsv(...rgb); apply(); });
      inp.addEventListener('change', commit);
      return { el: h('div', { class: 'field' }, h('label', {}, ch), out, inp), inp, out, i };
    });
    box.append(...rows.map((r) => r.el), h('div', { class: 'field' }, h('label', {}, 'Hex'), h('span'), hexIn));
    const draw = () => { const rgb = hexToRgb(hex()); for (const r of rows) { r.inp.value = rgb[r.i]; r.out.textContent = rgb[r.i]; } if (document.activeElement !== hexIn) hexIn.value = hex().toUpperCase(); };
    return { el: box, draw };
  };

  // ── palettes ──
  let renderSw = null;
  const swatchBtn = (c, onHold) => {
    const b = h('button', { style: { background: c }, title: c });
    let t = null;
    b.addEventListener('pointerdown', () => { t = setTimeout(() => { t = null; onHold && onHold(); }, 550); });
    b.addEventListener('pointerup', () => { if (t) { clearTimeout(t); t = null; setFromHex(c); } });
    b.addEventListener('pointerleave', () => { if (t) { clearTimeout(t); t = null; } });
    return b;
  };
  const pals = () => Pal.loadPalettes();
  const savePals = (list) => { Pal.savePalettes(list); renderSw && renderSw(); quick.render(); };
  const addPalette = (name, colors) => {
    const list = pals(); const pal = { id: uid(), name, colors };
    list.unshift(pal); savePals(list); return pal;
  };
  const newPaletteMenu = () => dialog({ title: 'New palette', body: h('p', { class: 'hint' }, 'Import accepts Procreate .swatches, Photoshop .aco / .ase, GIMP .gpl and lists of hex codes.'), actions: [
    { label: 'Cancel' },
    { label: 'From photo…', onClick: async () => {
      const [f] = await pickFile('image/*'); if (!f) return;
      try { addPalette(f.name.replace(/\.[^.]+$/, '').slice(0, 30) || 'Photo palette', await Pal.paletteFromImage(f, 20)); toast('Palette created from photo'); }
      catch { toast('Couldn’t read that image'); }
    } },
    { label: 'Import file…', onClick: async () => {
      const files = await pickFile(Pal.PALETTE_ACCEPT, true);
      for (const f of files) {
        try { const got = await Pal.importPaletteFile(f); for (const p of got) addPalette(p.name, p.colors); toast(`Imported ${got.length === 1 ? '“' + got[0].name + '”' : got.length + ' palettes'}`); }
        catch (e) { toast(`${f.name}: ${e.message}`, 3500); }
      }
    } },
    { label: 'From recent colors', onClick: () => { addPalette('Recent colors', [...app.colorHistory]); } },
    { label: 'Blank', primary: true, onClick: async () => { const n = await promptDialog('Palette name', 'New palette'); if (n != null) addPalette(n || 'New palette', []); } },
  ] });
  const paletteMenu = (pal) => {
    const list = pals(), i = list.findIndex((x) => x.id === pal.id);
    dialog({ title: pal.name, body: '', actions: [
      { label: 'Cancel' },
      { label: 'Delete', onClick: async () => {
        if (list.length < 2) { toast('Keep at least one palette'); return; }
        if (await confirmDialog(`Delete the palette “${pal.name}”?`, 'Delete', true)) { list.splice(i, 1); savePals(list); }
      } },
      { label: 'Share .swatches', onClick: async () => download(await Pal.exportSwatches(pal), (pal.name || 'palette').replace(/[^\w\- ]+/g, '') + '.swatches') },
      { label: 'Duplicate', onClick: () => { list.splice(i + 1, 0, { id: uid(), name: pal.name + ' copy', colors: [...pal.colors] }); savePals(list); } },
      { label: 'Rename', onClick: async () => { const n = await promptDialog('Palette name', pal.name); if (n) { list[i].name = n; savePals(list); } } },
      { label: 'Set as default', primary: true, onClick: () => { Pal.setDefaultPalette(pal.id); savePals(list); } },
    ] });
  };
  const swatchMenu = (palId, ci) => {
    const list = pals(), pal = list.find((x) => x.id === palId); if (!pal) return;
    dialog({ title: 'Swatch', body: h('div', { class: 'swatch-big', style: { background: pal.colors[ci] } }), actions: [
      { label: 'Cancel' },
      { label: 'Delete', onClick: () => { pal.colors.splice(ci, 1); savePals(list); } },
      { label: 'Replace with current', primary: true, onClick: () => { pal.colors[ci] = curHex(); savePals(list); } },
    ] });
  };
  const swatchGrid = (pal) => {
    const row = h('div', { class: 'swatches' });
    pal.colors.forEach((c, ci) => row.append(swatchBtn(c, () => swatchMenu(pal.id, ci))));
    row.append(h('button', { class: 'add', title: 'Add current color', onclick: () => { const list = pals(); const p2 = list.find((x) => x.id === pal.id); p2.colors.push(curHex()); savePals(list); } }, '+'));
    return row;
  };
  const buildPalettes = () => {
    const box = h('div', { class: 'palettes' });
    const histRow = h('div', { class: 'swatches' }), palBox = h('div');
    renderSw = () => {
      histRow.innerHTML = '';
      for (const c of app.colorHistory) histRow.append(swatchBtn(c));
      palBox.innerHTML = '';
      const list = pals(), def = Pal.defaultPaletteId(list);
      for (const pal of list) {
        palBox.append(h('div', { class: 'pal-head' },
          h('span', { class: 'pal-name' }, pal.name),
          pal.id === def ? h('span', { class: 'pal-default' }, 'Default') : h('button', { class: 'pal-setdef', onclick: () => { Pal.setDefaultPalette(pal.id); savePals(pals()); } }, 'Set default'),
          h('button', { class: 'pal-more', title: 'Palette options', onclick: () => paletteMenu(pal) }, '⋯')),
          swatchGrid(pal));
      }
    };
    // palettes of this project (from inserted pictures): ☆ copies one to your palettes
    const projBox = h('div');
    const renderProj = () => {
      projBox.innerHTML = '';
      const d = app.doc, pp = d ? d.projPalettes : [];
      if (!pp.length) return;
      projBox.append(h('div', { class: 'menu-section' }, 'This project (from pictures)'));
      for (const pal of pp) {
        const star = h('button', { class: 'pal-star' + (pal.starred ? ' on' : ''), title: pal.starred ? 'Saved to your palettes' : 'Keep in your palettes (all projects)', onclick: () => {
          if (pal.starred) { toast('Already in your palettes'); return; }
          pal.starred = true; app.dirtySave = true;
          addPalette(pal.name, [...pal.colors]); toast(`“${pal.name}” added to your palettes`); renderProj();
        } }, pal.starred ? '★' : '☆');
        const del = h('button', { class: 'pal-more', title: 'Remove from this project', onclick: () => { d.projPalettes.splice(d.projPalettes.indexOf(pal), 1); app.dirtySave = true; renderProj(); } }, '×');
        const row = h('div', { class: 'swatches' }); pal.colors.forEach((c) => row.append(swatchBtn(c)));
        projBox.append(h('div', { class: 'pal-head proj' }, h('span', { class: 'pal-name' }, pal.name), del, star), row);
      }
    };
    refreshProj = renderProj;
    renderProj();
    box.append(h('div', { class: 'pal-top' }, h('div', { class: 'menu-section' }, 'History'), h('button', { class: 'pill', onclick: newPaletteMenu }, '＋ New palette')),
      histRow, h('p', { class: 'hint' }, 'Tap a swatch to use it · hold to replace or delete'), projBox, palBox);
    renderSw();
    return { el: box, draw: () => {} };
  };
  // the default palette, compact, under the other color modes (like Procreate)
  // under the wheel: recent colours, then the chosen palette (tap its name to pick another)
  const quick = h('div', { class: 'pal-quick' });
  quick.render = () => {
    quick.innerHTML = ''; histQuick.innerHTML = '';
    const showHist = tab !== 'palettes';
    histQuick.hidden = histHead.hidden = !showHist;
    if (!showHist) return;
    // Procreate-style: a flush row of the last 10 colours actually used (empty slots stay dark)
    for (let i = 0; i < 10; i++) { const c = app.colorHistory[i]; histQuick.append(c ? swatchBtn(c) : h('span', { class: 'empty' })); }
    const list = pals(), pal = list.find((x) => x.id === Pal.defaultPaletteId(list));
    if (!pal) return;
    const pick = h('button', { class: 'pal-pick', title: 'Choose the palette shown here', onclick: () => dialog({ title: 'Palette under the wheel', body: '', actions: [
      ...list.map((p2) => ({ label: (p2.id === pal.id ? '✓ ' : '') + p2.name, onClick: () => { Pal.setDefaultPalette(p2.id); quick.render(); renderSw && renderSw(); } })),
      { label: 'Cancel', primary: true },
    ] }) }, pal.name + ' ▾');
    // the palette as a grid of square tiles; empty slots add the current colour
    const grid = h('div', { class: 'pal-tiles' });
    pal.colors.forEach((c, ci) => grid.append(swatchBtn(c, () => swatchMenu(pal.id, ci))));
    const cells = Math.max(30, Math.ceil((pal.colors.length + 1) / 10) * 10);
    for (let i = pal.colors.length; i < cells; i++) grid.append(h('button', { class: 'empty', title: 'Add current colour', onclick: () => { const l2 = pals(); const p2 = l2.find((x) => x.id === pal.id); p2.colors.push(curHex()); savePals(l2); } }));
    quick.append(h('div', { class: 'col-sec' }, pick), grid);
  };
  body.insertBefore(quick, tabsEl);

  // ── harmony: colours that go with the current one (complementary, triadic…), the same hue
  // family in other values / saturations, and a 70 / 25 / 5 mood · support · accent split ──
  // OKLab / OKLCH (perceptual): equal steps look equal, and equal L looks equally bright
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const gam = (c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  const toLch = (hx) => {
    const [r, g, b] = hexToRgb(hx).map(lin);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), q = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * q, A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * q, B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * q;
    return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
  };
  const lchRgb = (L, C, H) => {
    const A = C * Math.cos((H * Math.PI) / 180), B = C * Math.sin((H * Math.PI) / 180);
    const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3, m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3, q = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * q, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * q, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * q];
  };
  // OKLCH → hex, lowering the chroma until it fits on screen (keeps lightness and hue)
  const fromLch = (L, C, H) => {
    L = clamp(L, 0, 1); let lo = 0, hi = C, rgb = lchRgb(L, C, H);
    const ok = (c) => c.every((x) => x >= -0.0005 && x <= 1.0005);
    if (!ok(rgb)) { for (let k = 0; k < 18; k++) { const mid = (lo + hi) / 2; if (ok(lchRgb(L, mid, H))) lo = mid; else hi = mid; } rgb = lchRgb(L, lo, H); }
    return rgbToHex(...rgb.map((x) => Math.round(clamp(gam(clamp(x, 0, 1)), 0, 255))));
  };
  const valueOf = (hx) => Math.round(toLch(hx)[0] * 100); // perceived lightness 0–100
  const HARMONIES = [
    ['comp', 'Complementary', [180]], ['split', 'Split comp.', [150, 210]], ['analog', 'Analogous', [-30, 30]],
    ['triad', 'Triadic', [120, 240]], ['tetrad', 'Square', [90, 180, 270]], ['rect', 'Rectangle', [60, 180, 240]],
    ['temp', 'Warm / cool', null], ['mono', 'Same hue', []],
  ];
  // warm / cool: the same colour pulled towards orange (warm) and towards blue (cool), and the
  // complement on the other side of the temperature (temperature contrast)
  const towards = (h0, goal, amt) => { let d = ((goal - h0 + 540) % 360) - 180; return (h0 + Math.sign(d) * Math.min(Math.abs(d), amt) + 360) % 360; };
  const harmonyHues = (k) => {
    const H = HARMONIES.find((x) => x[0] === k) || HARMONIES[0];
    if (H[0] === 'temp') { const warm = hh < 75 || hh > 290; return [towards(hh, 30, 28), towards(hh, 215, 28), towards((hh + 180) % 360, warm ? 215 : 30, 20)]; }
    return H[2].map((o) => (hh + o + 360) % 360);
  };
  const buildHarmony = () => {
    let kind = store.prefs.get('colorHarmony', 'comp');
    const sw = (c, big, label, showV) => { const b = swatchBtn(c); b.className = 'harm-sw' + (big ? ' main' : '') + (c.toLowerCase() === hex().toLowerCase() ? ' on' : ''); if (label) b.title = label; if (showV) b.append(h('span', { class: 'harm-v' }, String(valueOf(c)))); return b; };
    const ramp = h('div', { class: 'harm-fam' });
    const chips = h('div', { class: 'harm-kinds' }), row = h('div', { class: 'harm-row' }), fam = h('div', { class: 'harm-fam' }), split = h('div', { class: 'harm-split' }), note = h('p', { class: 'hint harm-note' });
    let even = store.prefs.get('colorHarmonyEven', true);
    // even lightness: the harmony is turned on the perceptual wheel, so every colour looks as
    // bright as the current one (a plain wheel makes yellow glare next to its blue complement)
    const colorsOf = () => {
      if (!even) return harmonyHues(kind).map((hu) => rgbToHex(...hsvToRgb(hu, s, v)));
      const [L, C, H0] = toLch(hex()), hsvH0 = hh;
      return harmonyHues(kind).map((hu) => fromLch(L, C, (H0 + (hu - hsvH0) + 360) % 360));
    };
    const ringHue = (c) => rgbToHsv(...hexToRgb(c))[0];
    const disc = buildTriangle('square', (x, { TS, R, RI }) => {
      // the harmony colours as smaller rings on the hue ring, joined to the current one
      const mr = (R + RI) / 2, pt = (hu) => { const a = (hu - 90) * Math.PI / 180; return [(TS / 2 + Math.cos(a) * mr) * 2, (TS / 2 + Math.sin(a) * mr) * 2]; };
      const cs0 = colorsOf(), hs = cs0.map((c, i) => (even && rgbToHsv(...hexToRgb(c))[1] > 0.04 ? ringHue(c) : harmonyHues(kind)[i])); if (!hs.length) return;
      x.save(); x.lineWidth = 2; x.strokeStyle = 'rgba(255,255,255,0.55)'; x.setLineDash([6, 6]);
      x.beginPath(); const p0 = pt(hh); x.moveTo(...p0); for (const hu of hs) x.lineTo(...pt(hu)); x.closePath(); x.stroke(); x.restore();
      for (const hu of hs) { const [px, py] = pt(hu); x.beginPath(); x.arc(px, py, 11, 0, Math.PI * 2); x.fillStyle = rgbToHex(...hsvToRgb(hu, 1, 1)); x.fill(); x.lineWidth = 4; x.strokeStyle = '#fff'; x.stroke(); }
    });
    const NOTES = {
      comp: 'Opposite on the wheel: the strongest contrast. Use one as the mood colour and the other as a small accent.',
      split: 'The two colours beside the opposite one: contrast, but softer than complementary.',
      analog: 'Neighbours on the wheel: calm and unified. Add a little of the opposite colour as an accent.',
      triad: 'Three evenly spaced colours: lively. Let one lead and keep the others small or duller.',
      tetrad: 'Four evenly spaced colours: rich. Let one lead; mute the rest.',
      rect: 'Two complementary pairs: lots of variety. Let one colour lead.',
      temp: 'Temperature contrast: the same colour warmer and cooler, and a complement of the opposite temperature. Warm light, cool shadows (or the other way round).',
      mono: 'One hue family: only value (lighter / darker) and saturation (brighter / duller) change.',
    };
    const render = () => {
      chips.innerHTML = '';
      for (const [k, l] of HARMONIES) chips.append(h('button', { class: 'pill' + (k === kind ? ' primary' : ''), onclick: () => { kind = k; store.prefs.set('colorHarmony', k); render(); disc.draw(); } }, l));
      const cs = colorsOf();
      row.innerHTML = ''; row.append(sw(hex(), true, 'Current colour', true), ...cs.map((c) => sw(c, false, '', true)));
      const vs = [hex(), ...cs].map(valueOf), spread = Math.max(...vs) - Math.min(...vs);
      // shading ramp: darker steps lean cool (towards blue-violet), lighter steps warm (towards
      // yellow), with the colour strongest in the middle — painters' hue shifting
      const [L0, C0, H0] = toLch(hex()), shiftTo = (goal, amt) => { const d = ((goal - H0 + 540) % 360) - 180; return (H0 + Math.sign(d) * Math.min(Math.abs(d), amt) + 360) % 360; };
      const steps = [-3, -2, -1, 0, 1, 2, 3].map((k) => {
        if (!k) return hex();
        const L = k < 0 ? L0 + (L0 - 0.08) * (k / 3.4) : L0 + (0.985 - L0) * (k / 3.4);
        const Hs = k < 0 ? shiftTo(275, -k * 9) : shiftTo(95, k * 7);
        return fromLch(L, C0 * (1 - Math.abs(k) * 0.12), Hs);
      });
      ramp.innerHTML = '';
      ramp.append(h('div', { class: 'col-sec' }, h('span', null, 'Shading ramp · cool shadows, warm lights')),
        h('div', { class: 'harm-line' }, h('small', {}, 'Shadow'), h('div', { class: 'harm-shades' }, ...steps.map((c) => sw(c))), h('small', {}, 'Light')));
      // same hue family: different values, different saturations
      fam.innerHTML = '';
      const vals = [0.18, 0.32, 0.46, 0.6, 0.74, 0.88, 1].map((vv) => rgbToHex(...hsvToRgb(hh, s, vv)));
      const sats = [0.08, 0.22, 0.38, 0.54, 0.7, 0.85, 1].map((ss) => rgbToHex(...hsvToRgb(hh, ss, v)));
      fam.append(h('div', { class: 'col-sec' }, h('span', null, 'Same hue family')),
        h('div', { class: 'harm-line' }, h('small', {}, 'Darker'), h('div', { class: 'harm-shades' }, ...vals.map((c) => sw(c))), h('small', {}, 'Lighter')),
        h('div', { class: 'harm-line' }, h('small', {}, 'Duller'), h('div', { class: 'harm-shades' }, ...sats.map((c) => sw(c))), h('small', {}, 'Brighter')));
      // 70 / 25 / 5: mood (the current colour), support (a quieter harmony colour), accent (the
      // most contrasting one, kept bright) — "don't make every colour important"
      const gap = (hu) => Math.abs(((hu - hh + 540) % 360) - 180); // hue distance from the current colour
      const far = cs.length ? harmonyHues(kind).reduce((b, hu) => (gap(hu) > gap(b) ? hu : b)) : (hh + 180) % 360;
      const supHue = cs.length > 1 ? harmonyHues(kind).find((hu) => hu !== far) : kind === 'mono' ? hh : towards(hh, far, 25);
      const support = rgbToHex(...hsvToRgb(supHue, s * 0.55, clamp(v * 0.9 + 0.05, 0, 1)));
      const accent = rgbToHex(...hsvToRgb(far, Math.max(s, 0.85), Math.max(v, 0.85)));
      const seg = (c, pct, lbl) => h('button', { class: 'harm-seg', style: { background: c, flex: pct }, title: `${lbl}: ${c}`, onclick: () => setFromHex(c) }, h('span', {}, `${pct}%`));
      split.innerHTML = '';
      split.append(h('div', { class: 'col-sec' }, h('span', null, '70 / 25 / 5 — mood · support · accent')),
        h('div', { class: 'harm-bar' }, seg(hex(), 70, 'Mood'), seg(support, 25, 'Support'), seg(accent, 5, 'Accent')),
        h('div', { class: 'harm-actions' }, h('button', { class: 'pill', onclick: () => { const pal = addPalette(HARMONIES.find((x) => x[0] === kind)[1] + ' · ' + hex().toUpperCase(), [hex(), ...cs, support, accent, ...vals.filter((_, i) => i % 2 === 0)]); toast(`Saved as the palette “${pal.name}”`); } }, '＋ Save as palette')));
      note.textContent = (NOTES[kind] || '') + (cs.length ? (spread < 12 ? ' The numbers are each colour’s value: these are close, so set them apart with light and dark too.' : ' The numbers are each colour’s value (0 dark – 100 light).') : '');
      evenBtn.classList.toggle('primary', even);
    };
    const evenBtn = h('button', { class: 'pill harm-even', title: 'Harmony colours as bright as the current one, by eye (a perceptual colour wheel)', onclick: () => { even = !even; store.prefs.set('colorHarmonyEven', even); render(); disc.draw(); } }, 'Even lightness');
    const el = h('div', { class: 'harmony' }, h('div', { class: 'harm-disc' }, disc.el), chips, h('div', { class: 'harm-opts' }, evenBtn), row, note, fam, ramp, split);
    let last = '';
    return { el, draw: () => { disc.draw(); const k = kind + hex(); if (k !== last) { last = k; render(); } } };
  };
  const builders = { ring: () => buildTriangle('square'), triangle: () => buildTriangle('triangle'), square: buildSquare, values: buildValues, palettes: buildPalettes, harmony: buildHarmony };
  let cur = null;
  const renderTab = () => {
    tabsEl.innerHTML = '';
    for (const [k, l, ic] of COLOR_TABS) {
      const b = h('button', { class: tab === k ? 'on' : '', onclick: () => { tab = k; store.prefs.set('colorTab', k); renderTab(); } });
      b.innerHTML = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">${ic}</svg><span>${l}</span>`;
      tabsEl.append(b);
    }
    cur = builders[tab]();
    view.innerHTML = ''; view.append(cur.el);
    quick.render();
    refresh();
  };
  let raf = 0;
  const refresh = () => {
    chipCur.style.background = hex(); chipPrev.style.background = prev;
    for (const b of [barH, barS, barV]) b.sync();
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; cur && cur.draw(); });
  };
  // keep in sync when the color changes elsewhere (eyedropper, ColorDrop…)
  let histKey = app.colorHistory.join();
  const listener = (c) => {
    if (!selfSet) { [hh, s, v] = rgbToHsv(...hexToRgb(c)); refresh(); }
    // swatch rows only change when the history does (not on every drag step)
    if (app.colorHistory.join() !== histKey) { histKey = app.colorHistory.join(); renderSw && renderSw(); quick.render(); }
  };
  if (!target) app.colorListeners.add(listener);
  renderTab();
  openPopover(anchor, { title: target ? target.title : 'Colours', body, head: [head], width: 400, key: target ? target.key || 'color-target' : 'color', float: true, onClose: () => { app.colorListeners.delete(listener); target && target.onClose && target.onClose(); } });
}

// ───────── brush previews ─────────
const previewEngine = new StrokeEngine();
const previewCache = new Map();
export function brushPreview(brush, w = 230, hgt = 40, color = '#ffffff') {
  const key = brush.id + '|' + (brush._v || 0) + '|' + w + '|' + color;
  let src = previewCache.get(key);
  if (!src) {
    src = makeCanvas(w * 2, hgt * 2);
    const target = { canvas: src, layer: { alphaLock: false }, scale: 1, matrix: null, toLocal: (x, y) => ({ x, y }) };
    // previews show the brush's character at a readable size: very fine pens (ibis brushes are
    // often 1–3 px) are drawn thicker, and the quick synthetic stroke doesn't trigger speed thinning
    const size = clamp(brush.size * 1.2, 12, hgt * 1.3);
    const pb = { ...brush, speedSize: 0, speedOpacity: 0 };
    previewEngine.begin(target, pb, { kind: 'paint', color, size, opacity: 1, noUndo: true, simTaper: true });
    for (const p of strokePreviewPoints(w * 2, hgt * 2)) previewEngine.add(p);
    previewEngine.end();
    // faint brushes (pencils, airbrushes, low-flow textures): lift the strongest part of the stroke
    // to near full strength so every preview is easy to see; the texture/softness is kept
    const x = src.getContext('2d', { willReadFrequently: true }), id = x.getImageData(0, 0, src.width, src.height), dd = id.data;
    const hist = new Uint32Array(256); let n = 0;
    for (let i = 3; i < dd.length; i += 4) if (dd[i]) { hist[dd[i]]++; n++; }
    let acc = 0, p95 = 255; for (let v = 255; v > 0; v--) { acc += hist[v]; if (acc >= n * 0.05) { p95 = v; break; } }
    if (n && p95 < 215) { const k = 235 / Math.max(20, p95); for (let i = 3; i < dd.length; i += 4) dd[i] = Math.min(255, dd[i] * k); x.putImageData(id, 0, 0); }
    previewCache.set(key, src);
  }
  const c = makeCanvas(src.width, src.height);
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}

// ───────── brush library ─────────
// ───────── brush library: Recent, Favorites, your own sets, then the built-in categories ─────────
const getSets = () => store.prefs.get('brushSets', []);
const putSets = (v) => store.prefs.set('brushSets', v);
const getFavs = () => store.prefs.get('brushFavs', []);
const putFavs = (v) => store.prefs.set('brushFavs', v);
let libCat = null;

export function openBrushLibrary(app, anchor) {
  const toolName = app.paintToolName();
  const byId = (id) => app.brushes.find((b) => b.id === id);
  const builtinCats = () => [...new Set(app.brushes.map((b) => b.category || 'Other'))];
  const catKeys = () => ['recent', 'fav', ...getSets().map((x) => 'set:' + x.id), ...builtinCats().map((c) => 'cat:' + c)];
  const brushesIn = (key) => {
    if (key === 'recent') return store.prefs.get('brushRecents', []).map(byId).filter(Boolean);
    if (key === 'fav') return getFavs().map(byId).filter(Boolean);
    if (key.startsWith('set:')) { const st = getSets().find((x) => 'set:' + x.id === key); return st ? st.ids.map(byId).filter(Boolean) : []; }
    return app.brushes.filter((b) => 'cat:' + (b.category || 'Other') === key);
  };
  if (!libCat || !catKeys().includes(libCat)) libCat = 'cat:' + (app.brushFor(toolName).category || builtinCats()[0]);
  const catsEl = h('div', { class: 'brush-cats' }), listEl = h('div', { class: 'brush-list' });

  const toggleFav = (b) => { const f = getFavs(); putFavs(f.includes(b.id) ? f.filter((x) => x !== b.id) : [b.id, ...f]); render(); };
  const addToSet = (b) => {
    const sets = getSets();
    dialog({ title: `Add "${b.name}" to…`, body: '', actions: [
      ...sets.map((st) => ({ label: (st.ids.includes(b.id) ? '✓ ' : '') + st.name, onClick: () => { if (!st.ids.includes(b.id)) st.ids.push(b.id); putSets(sets); toast(`Added to ${st.name}`); render(); } })),
      { label: '＋ New set…', onClick: async () => { const n = await promptDialog('New brush set', 'My set'); if (!n) return; putSets([...getSets(), { id: 's' + Date.now().toString(36), name: n, ids: [b.id] }]); toast(`Created "${n}"`); render(); } },
      { label: 'Cancel', primary: true },
    ] });
  };
  const brushMenu = (b) => {
    const inSet = libCat.startsWith('set:');
    dialog({ title: b.name, body: '', actions: [
      { label: getFavs().includes(b.id) ? '☆ Remove from Favorites' : '★ Add to Favorites', onClick: () => toggleFav(b) },
      { label: 'Add to set…', onClick: () => setTimeout(() => addToSet(b), 0) },
      inSet && { label: 'Remove from this set', onClick: () => { const sets = getSets(); const st = sets.find((x) => 'set:' + x.id === libCat); st.ids = st.ids.filter((x) => x !== b.id); putSets(sets); render(); } },
      { label: 'Edit in Brush Studio', onClick: () => { closePopover(); openBrushStudio(app, b); } },
      { label: 'Duplicate', onClick: () => { closePopover(); openBrushStudio(app, b, true); } },
      { label: 'Cancel', primary: true },
    ].filter(Boolean) });
  };
  const setMenu = (st) => {
    dialog({ title: st.name, body: '', actions: [
      { label: 'Rename', onClick: async () => { const n = await promptDialog('Rename set', st.name); if (!n) return; putSets(getSets().map((x) => (x.id === st.id ? { ...x, name: n } : x))); render(); } },
      { label: 'Delete set', danger: true, onClick: async () => { if (await confirmDialog(`Delete the set "${st.name}"? The brushes themselves stay in the library.`, 'Delete', true)) { putSets(getSets().filter((x) => x.id !== st.id)); libCat = 'fav'; render(); } } },
      { label: 'Cancel', primary: true },
    ] });
  };
  const holdable = (el, onTap, onHold) => {
    let t = null, held = false;
    el.addEventListener('pointerdown', () => { held = false; t = setTimeout(() => { held = true; navigator.vibrate && navigator.vibrate(8); onHold(); }, 480); });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) el.addEventListener(ev, () => clearTimeout(t));
    el.addEventListener('click', (e) => { if (held) { e.preventDefault(); return; } onTap(e); });
  };

  const render = () => {
    catsEl.innerHTML = '';
    const label = (k) => k === 'recent' ? '🕘 Recent' : k === 'fav' ? '★ Favorites' : k.startsWith('set:') ? '◆ ' + (getSets().find((x) => 'set:' + x.id === k) || {}).name : k.slice(4);
    for (const k of catKeys()) {
      const btn = h('button', { class: (k === libCat ? 'on' : '') + (k.startsWith('set:') ? ' user-set' : '') }, label(k));
      if (k.startsWith('set:')) holdable(btn, () => { libCat = k; render(); }, () => setMenu(getSets().find((x) => 'set:' + x.id === k)));
      else btn.onclick = () => { libCat = k; render(); };
      catsEl.append(btn);
      if (k === 'fav') {
        catsEl.append(h('button', { class: 'new-set', onclick: async () => { const n = await promptDialog('New brush set', 'My set'); if (!n) return; const st = { id: 's' + Date.now().toString(36), name: n, ids: [] }; putSets([...getSets(), st]); libCat = 'set:' + st.id; render(); } }, '＋ New set'));
      }
      if (k === 'fav' || (k.startsWith('set:') && catKeys()[catKeys().indexOf(k) + 1]?.startsWith('cat:'))) catsEl.append(h('div', { class: 'cat-sep' }));
    }
    listEl.innerHTML = '';
    const cur = app.brushFor(toolName), favs = getFavs(), list = brushesIn(libCat);
    if (!list.length) listEl.append(h('p', { class: 'hint lib-empty' }, libCat === 'fav' ? 'Tap ☆ on any brush to keep it here.' : libCat === 'recent' ? 'Brushes you use show up here.' : 'Empty set — hold a brush and choose "Add to set…".'));
    for (const b of list) {
      const star = h('button', { class: 'fav-star' + (favs.includes(b.id) ? ' on' : ''), title: 'Favorite', onclick: (e) => { e.stopPropagation(); toggleFav(b); } }, favs.includes(b.id) ? '★' : '☆');
      const row = h('div', { class: 'brush-row' + (b.id === cur.id ? ' on' : ''), role: 'button' },
        h('b', {}, b.name, h('span', {}, b.source || (b.override ? 'edited' : ''))), brushPreview(b), star);
      holdable(row, (e) => {
        if (e.target === star) return;
        if (b.id === app.brushFor(toolName).id) { closePopover(); openBrushStudio(app, b); return; }
        app.setBrush(b.id, toolName); render();
      }, () => brushMenu(b));
      listEl.append(row);
    }
  };
  render();
  const head = [
    h('button', { class: 'small-btn', title: 'Import .sut (Clip Studio), .brush/.brushset (Procreate) or PNG tips', onclick: () => importBrushesFlow(app, () => { libCat = 'cat:Imported'; render(); }) }, 'Import'),
    h('button', { class: 'small-btn', onclick: () => { closePopover(); openBrushStudio(app, app.brushFor(toolName), true); } }, '＋ New'),
    h('button', { class: 'small-btn ibis', title: 'Import an ibis Paint brush QR code, or create an ibis-style brush', onclick: () => ibisMenu(app, () => { libCat = 'cat:ibis Paint'; render(); }) }, 'ibis Paint'),
  ];
  const title = { brush: 'Brush Library', smudge: 'Smudge — brush', eraser: 'Eraser — brush' }[toolName];
  openPopover(anchor, { title, body: h('div', {}, h('div', { class: 'brush-lib' }, catsEl, listEl), h('p', { class: 'hint', style: { margin: '8px 4px 0' } }, 'Tap ☆ to favorite · hold a brush for sets & options · hold a set to rename it · tap the selected brush to edit it.')), head, width: 440, key: 'brushes', float: true });
}

function ibisMenu(app, after) {
  dialog({ title: 'ibis Paint brushes', body: h('p', {}, 'In ibis Paint: open the Brush window › choose your custom brush › menu › Export Brush QR Code. Then pick that QR image here (a screenshot of a QR code works too).'), actions: [
    { label: 'Scan QR image…', primary: true, onClick: () => { closePopover(); Ibis.importIbisQR(app, after); } },
    { label: 'Create ibis-style brush', onClick: () => { closePopover(); Ibis.ibisEditor(app, {}, null, after); } },
    { label: 'Cancel' },
  ] });
}

export async function importBrushesFlow(app, after) {
  const files = await pickFile('.sut,.brush,.brushset,.abr,.png,.jpg,.jpeg,.webp', true);
  if (!files.length) return;
  toast('Importing…', 8000);
  const { brushes, notes } = await importBrushFiles(files);
  for (const b of brushes) {
    await preloadBrush(b);
    app.brushes.push(b);
    try { await store.saveBrush(b); } catch (e) { console.warn(e); }
  }
  if (brushes.length) app.setBrush(brushes[0].id, 'brush');
  toast(notes.join(' · ') || 'Nothing imported', 4500);
  after && after();
}

// ───────── Brush Studio ─────────
export function openBrushStudio(app, base, asNew = false) {
  const b = asNew ? newBrushFrom(base, { name: base.name + ' copy', category: 'My Brushes', builtin: false, override: false, source: '' }) : JSON.parse(JSON.stringify(base));
  const pad = h('canvas', { class: 'studio-pad' });
  const tipPrev = makeCanvas(128, 128);
  const bump = () => { b._v = (b._v || 0) + 1; drawTip(); };
  const drawTip = async () => {
    await preloadBrush(b);
    const x = tipPrev.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, 128, 128);
    const m = getTipMask(b), r = (b.roundness || 1);
    x.save(); x.translate(64, 64); x.rotate((b.rotation || 0) * Math.PI / 180);
    x.drawImage(m, -54, -54 * r, 108, 108 * r); x.restore();
  };
  const num = (key, label, min, max, step, fmt = (v) => (+v).toFixed(2)) => field(label, { min, max, step, value: b[key] ?? 0, fmt, onInput: (v) => { b[key] = v; bump(); } });
  const sw = (key, label) => switchRow(label, !!b[key], (on) => { b[key] = on; bump(); });
  const section = (t, ...kids) => h('div', {}, h('div', { class: 'menu-section' }, t), ...kids);

  const tipSel = h('select', {}, ...[['round', 'Round (hardness)'], ['pencil', 'Pencil grain'], ['chalk', 'Chalk'], ['bristle', 'Bristles'], ['splatter', 'Splatter'], ['star', 'Sparkle'], ['image', 'Custom image']]
    .map(([v, l]) => h('option', { value: v, selected: (b.tipImage ? 'image' : b.tip || 'round') === v }, l)));
  tipSel.onchange = async () => {
    if (tipSel.value === 'image') {
      const [f] = await pickFile('image/*'); if (!f) return;
      const img = await loadImage(URL.createObjectURL(f));
      b.tipImage = rawImageToMaskCanvas(img, 'csp').toDataURL(); b.tip = 'image';
    } else { b.tip = tipSel.value; b.tipImage = null; }
    bump();
  };
  const grainSel = h('select', {}, h('option', { value: '' }, 'None'), ...GRAINS.map(([v, l]) => h('option', { value: v, selected: !b.grainImage && b.grain === v }, l)), h('option', { value: 'image', selected: !!b.grainImage }, 'Custom image…'));
  grainSel.onchange = async () => {
    if (grainSel.value === 'image') {
      const [f] = await pickFile('image/*'); if (!f) return;
      const img = await loadImage(URL.createObjectURL(f));
      b.grainImage = rawImageToMaskCanvas(img, 'procreate').toDataURL();
    } else { b.grainImage = null; b.grain = grainSel.value || null; }
    bump();
  };
  const name = h('input', { class: 'text-in', value: b.name });
  name.oninput = () => (b.name = name.value);
  const catIn = h('input', { class: 'text-in', value: b.category || 'My Brushes' });
  catIn.oninput = () => (b.category = catIn.value || 'My Brushes');

  const left = h('div', {},
    section('Stroke path', num('spacing', 'Spacing', 0.01, 2, 0.01), num('streamline', 'StreamLine (stabilizer)', 0, 0.95, 0.01), num('scatter', 'Scatter', 0, 3, 0.01), num('taper', 'Taper (finger/mouse)', 0, 1, 0.01)),
    section('Shape', h('div', { class: 'field' }, h('label', {}, 'Tip source'), h('span'), tipSel), num('hardness', 'Hardness (round tip)', 0, 1, 0.01), num('roundness', 'Roundness', 0.05, 1, 0.01), num('rotation', 'Rotation°', -180, 180, 1, (v) => Math.round(v) + '°'), num('angleJitter', 'Rotation jitter', 0, 1, 0.01), num('sizeJitter', 'Size jitter', 0, 1, 0.01), sw('follow', 'Follow stroke direction'), sw('invertTip', 'Invert shape')),
    section('Grain', h('div', { class: 'field' }, h('label', {}, 'Texture'), h('span'), grainSel), num('grainScale', 'Scale', 0.2, 5, 0.05), num('grainDepth', 'Depth', 0, 1, 0.01)),
    section('Dynamics (Apple Pencil)', num('sizePressure', 'Pressure → size', 0, 1, 0.01), field('Pressure response (this brush)', { min: 0.3, max: 3, step: 0.05, value: b.pressureCurve ?? 1, fmt: (v) => (Math.abs(v - 1) < 0.03 ? 'Even' : v < 1 ? 'Softer ' : 'Firmer ') + (+v).toFixed(2), onInput: (v) => { b.pressureCurve = Math.abs(v - 1) < 0.03 ? undefined : v; bump(); } }), num('minSize', 'Minimum size', 0, 1, 0.01), num('opacityPressure', 'Pressure → opacity', 0, 1, 0.01), num('flowPressure', 'Pressure → flow', 0, 1, 0.01), num('tiltSize', 'Tilt → size (shading)', 0, 4, 0.05), num('tiltOpacity', 'Tilt → opacity', 0, 1, 0.01),
      num('speedSize', 'Speed → thinner', 0, 1, 0.01), num('speedOpacity', 'Speed → lighter', 0, 1, 0.01), sw('taperAlways', 'Taper also with Apple Pencil')),
    section('Colour mixing (painterly)', sw('mixOn', 'Mix with the paint on the layer'), num('mixPaint', 'Amount of paint', 0, 1, 0.01), num('mixDensity', 'Density of paint', 0, 1, 0.01), num('mixStretch', 'Colour stretch', 0, 1, 0.01)),
    section('Properties', h('div', { class: 'field' }, h('label', {}, 'Name'), h('span'), name), h('div', { class: 'field' }, h('label', {}, 'Category'), h('span'), catIn), num('flow', 'Flow (build-up)', 0.01, 1, 0.01), num('opacity', 'Default opacity', 0.01, 1, 0.01), num('maxSize', 'Max size (px)', 2, 1000, 1, (v) => Math.round(v)), num('size', 'Default size (px)', 1, 1000, 1, (v) => Math.round(v)), num('smudgeStrength', 'Smudge strength', 0, 1, 0.01)),
  );
  // drawing pad
  const padEngine = new StrokeEngine();
  let padTarget = null;
  const right = h('div', {},
    h('div', { class: 'menu-section' }, 'Drawing pad'), pad,
    h('div', { class: 'studio-tip' }, tipPrev, h('button', { class: 'small-btn', onclick: () => clearPad() }, 'Clear pad'),
      h('span', { class: 'hint' }, 'Draw here with Apple Pencil to test pressure & tilt.')),
  );
  const clearPad = () => { const x = pad.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, pad.width, pad.height); };
  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault(); pad.setPointerCapture(e.pointerId);
    const r = pad.getBoundingClientRect();
    if (pad.width !== Math.round(r.width * 2)) { pad.width = r.width * 2; pad.height = r.height * 2; clearPad(); }
    padTarget = { canvas: pad, layer: { alphaLock: false }, scale: 1, matrix: null, toLocal: (x, y) => ({ x, y }) };
    padEngine.begin(padTarget, b, { kind: 'paint', color: app.color === '#ffffff' ? '#000000' : app.color, size: Math.min(b.size, 120), opacity: b.opacity, noUndo: true, noFast: true, solidColor: app.settings.solidColor !== false, pressureFloor: app.settings.pressureFloor ?? 0.35, simTaper: e.pointerType !== 'pen' });
    padEngine.add(padPoint(e));
    drawPadPreview();
  });
  const padPoint = (e) => {
    const r = pad.getBoundingClientRect();
    let pressure = 1, tilt = 0;
    if (e.pointerType === 'pen') { pressure = app.pressureMap(clamp(e.pressure || 0.01, 0.01, 1)); if (typeof e.altitudeAngle === 'number') tilt = clamp((1 - e.altitudeAngle / (Math.PI / 2) - 0.4) / 0.6, 0, 1); }
    return { x: (e.clientX - r.left) * 2, y: (e.clientY - r.top) * 2, pressure, tilt };
  };
  let rafId = 0;
  const drawPadPreview = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (!padEngine.active) return;
      padEngine.updatePreview();
      const x = pad.getContext('2d');
      x.drawImage(padEngine.preview, 0, 0);
    });
  };
  pad.addEventListener('pointermove', (e) => {
    if (!padEngine.active) return;
    for (const ce of e.getCoalescedEvents ? e.getCoalescedEvents() : [e]) padEngine.add(padPoint(ce));
    drawPadPreview();
  });
  pad.addEventListener('pointerup', () => { if (padEngine.active) padEngine.end(); });

  const actions = [{ label: 'Cancel' }];
  if (b.override) actions.unshift({ label: 'Reset to default', onClick: async () => {
    const def = DEFAULT_BRUSHES.find((x) => x.id === b.id) || Ibis.IBIS_PRESETS.find((x) => x.id === b.id);
    await store.deleteBrush(b.id);
    const i = app.brushes.findIndex((x) => x.id === b.id);
    if (def && i >= 0) app.brushes[i] = { ...def, _v: Date.now() };
    toast('Brush reset');
  } });
  if (!b.builtin && !asNew) actions.unshift({ label: 'Delete', danger: true, onClick: async () => {
    if (!(await confirmDialog(`Delete "${b.name}"?`, 'Delete', true))) return false;
    await store.deleteBrush(b.id);
    app.brushes = app.brushes.filter((x) => x.id !== b.id);
    for (const k of ['brush', 'smudge', 'eraser']) if (app.toolBrush[k] === b.id) app.toolBrush[k] = DEFAULT_BRUSHES[0].id;
    app.updateSliders();
  } });
  actions.push({ label: 'Save', primary: true, onClick: async () => {
    b._v = Date.now();
    if (b.builtin) b.override = true;
    await preloadBrush(b);
    const i = app.brushes.findIndex((x) => x.id === b.id);
    if (i >= 0) app.brushes[i] = b; else app.brushes.push(b);
    try { await store.saveBrush(b); } catch (e) { toast('Could not save brush: ' + e.message); }
    app.setBrush(b.id, app.paintToolName());
    toast('Brush saved');
  } });
  dialog({ title: 'Brush Studio — ' + b.name, body: h('div', { class: 'studio-grid' }, left, right), actions, wide: true });
  requestAnimationFrame(() => {
    const r = pad.getBoundingClientRect(); pad.width = r.width * 2; pad.height = r.height * 2; clearPad(); drawTip();
  });
}

// ───────── layers ─────────
// ───────── actions ─────────
const menuItem = (icon, label, fn, extra) => h('button', { class: 'menu-item', onclick: () => { closePopover(); fn(); } }, h('span', { html: ICONS[icon] || '' }), label, extra ? h('small', {}, extra) : null);

let actionsTab = 'add';
export function openActions(app, anchor) {
  app.finishTransient();
  const d = app.doc;
  const tabs = [['add', 'Add', 'plus'], ['canvas', 'Canvas', 'canvas'], ['share', 'Share', 'share']];
  if (d.mode === 'animate') tabs.push(['anim', 'Animation', 'video']);
  if (d.mode === 'webtoon') tabs.push(['toon', 'Webtoon', 'panel']);
  tabs.push(['video', 'Video', 'video'], ['prefs', 'Prefs', 'settings'], ['help', 'Help', 'help']);
  if (!tabs.some((t) => t[0] === actionsTab)) actionsTab = 'add';
  const bar = h('div', { class: 'action-tabs' }), list = h('div');
  const pages = {
    add: () => [
      menuItem('image', 'Insert a photo', () => Media.insertPhoto(app, false)),
      menuItem('camera', 'Take a photo', () => Media.takePhoto(app, false)),
      menuItem('image', 'Insert a private photo', () => Media.insertPhoto(app, true), 'not in time-lapse'),
      menuItem('video', 'Insert a video frame', () => Media.insertVideoFrame(app)),
      d.mode === 'animate' && menuItem('video', 'Import video as animation', () => Media.importVideoAsAnimation(app)),
      d.mode === 'animate' && menuItem('person', 'Add a motion (3D figure)', () => app.tools['3d'].addMotion(), 'plays on the timeline'),
      d.mode === 'animate' && menuItem('play', 'Cut library (draw over a cut)', () => { closePopover(); openCutLibrary(app); }, 'reference'),
      menuItem('cube', d.mode === 'animate' ? 'Add 3D models (start hidden)' : 'Add 3D layer (model / figure)', () => app.add3DLayer()),
      menuItem('brushImport', 'Import brushes', () => importBrushesFlow(app), '.sut · .brush'),
      menuItem('brushImport', 'Import ibis Paint brush', () => Ibis.importIbisQR(app), 'QR code'),
      d.mode !== 'animate' && menuItem('pencil', 'Add text', () => app.addText('none')),
      d.mode !== 'animate' && menuItem('balloon', 'Add speech bubble', () => app.addText('ellipse')),
    ],
    canvas: () => [
      menuItem('canvas', 'Canvas size', () => resizeDialog(app), `${d.width}×${d.height}`),
      menuItem('sym', 'Flip view horizontally', () => { app.view.flip *= -1; app.fitView(); }, app.view.flip < 0 ? 'On' : ''),
      menuItem('sym', 'Drawing guide · Symmetry', () => symmetryDialog(app), app.symmetry.mode === 'off' ? '' : app.symmetry.mode),
      menuItem('persp', 'Drawing guide · Perspective', () => { closePopover(); app.setTool('persp'); }, d.persp ? ({ '1pt': '1-point', '2pt': '2-point', '3pt': '3-point', curv4: 'Curved', fish5: 'Fisheye', iso: 'Isometric' }[d.persp.type] || '') : ''),
      h('div', {}, switchRow('Reference', app.reference.open, (v) => app.reference.toggle(v))),
      menuItem('pencil', 'Rename', async () => { const n = await promptDialog('Name', d.name); if (n) { d.name = n; $('#doc-title').textContent = n; app.changed(); } }),
      menuItem('undo', 'Undo history', () => historyDialog(app), app.history.u.length + app.history.r.length ? (app.history.u.length + app.history.r.length) + ' steps' : ''),
    ],
    share: () => [
      h('div', { class: 'menu-section' }, 'Share Image'),
      menuItem('copy', 'Inkwell', async () => download(await d.toFile(), safeName(d.name) + '.inkwell'), 'project'),
      menuItem('layers', 'PSD', () => shareFile(app, 'psd'), 'layered'),
      menuItem('share', 'PDF', () => shareFile(app, 'pdf')),
      menuItem('image', 'JPEG', () => exportImage(app, 'jpeg')),
      menuItem('image', 'PNG', () => exportImage(app, 'png')),
      menuItem('image', 'TIFF', () => shareFile(app, 'tiff')),
      h('div', { class: 'menu-section' }, d.mode === 'animate' ? 'Share Frames' : 'Share Layers'),
      menuItem('share', 'PDF', () => shareFile(app, 'layers-pdf'), 'one page each'),
      menuItem('layers', 'PNG Files', () => exportLayers(app)),
      menuItem('video', 'Animated GIF', () => shareAnimated(app, 'gif')),
      menuItem('video', 'Animated PNG', () => shareAnimated(app, 'apng')),
      menuItem('video', 'Animated MP4', () => shareAnimated(app, 'mp4')),
      menuItem('video', 'Animated HEVC', () => shareAnimated(app, 'hevc')),
      h('div', { class: 'menu-section' }, 'Time-lapse'),
      menuItem('play', 'Time-lapse Video', () => app.tlapse.exportDialog()),
    ],
    anim: () => [
      menuItem('share', 'Animated GIF', () => app.timeline.exportGif()),
      menuItem('video', 'Video (MP4 / WebM)', () => app.timeline.exportVideo()),
      menuItem('layers', 'PNG frames (.zip)', () => app.timeline.exportFrames()),
    ],
    toon: () => [
      menuItem('panel', 'Auto panel layout', () => Toon.autoPanelsDialog(app)),
      menuItem('canvas', 'Extend canvas height', () => Toon.extendDialog(app)),
      menuItem('video', 'Phone scroll preview', () => Toon.phonePreview(app)),
      menuItem('share', 'Export episode slices (.zip)', () => Toon.exportSlicesDialog(app)),
    ],
    video: () => {
      const T = app.tlapse, i = T.info();
      const q = h('select', {}, ...Object.keys(TL_QUALITIES).map((k) => h('option', { value: k, selected: i.quality === k }, k)));
      q.onchange = () => { i.quality = q.value; app.dirtySave = true; };
      return [
        menuItem('play', 'Time-lapse Replay', () => T.replay(), `${i.count} frames`),
        h('div', {}, switchRow('Record time-lapse', i.on, (v) => { i.on = v; app.dirtySave = true; if (v) T.schedule(0); })),
        menuItem('share', 'Export Time-lapse Video…', () => T.exportDialog()),
        h('div', { class: 'toggle-row' }, h('span', {}, 'Time-lapse quality'), q),
        menuItem('trash', 'Clear recording', async () => { if (await confirmDialog('Delete this canvas’s time-lapse recording?', 'Delete', true)) T.reset(); }),
        h('p', { class: 'hint', style: { padding: '0 12px' } }, 'Layers marked Private (and private photos) never appear in the time-lapse.'),
      ];
    },
    prefs: () => [
      h('div', {}, switchRow('Right-hand interface', app.settings.rightHanded, (v) => { app.settings.rightHanded = v; app.applySettings(); })),
      h('div', {}, switchRow('Reduce transparency', app.settings.solidUI, (v) => { app.settings.solidUI = v; app.applySettings(); })),
      h('div', {}, switchRow('Steady ink (pens stay solid at any pressure)', app.settings.steadyInk !== false, (v) => { app.settings.steadyInk = v; app.applySettings(); })),
      h('div', { style: { padding: '4px 12px' } }, field('Ink blobs at stroke ends', { min: 0, max: 1, step: 0.05, value: app.settings.blobAmount ?? 0, fmt: (v) => (v ? pct(v) : 'Off — clean joins'), onInput: (v) => { app.settings.blobAmount = v; app.applySettings(); } })),
      h('div', { style: { padding: '4px 12px' } }, field('Post-correction on lift', { min: 0, max: 1, step: 0.05, value: app.settings.liftAmount ?? 0, fmt: (v) => (v ? pct(v) : 'Off — as drawn'), onInput: (v) => { app.settings.liftAmount = v; app.applySettings(); } })),
      h('div', {}, switchRow('Hold to keep undoing / redoing', app.settings.holdRepeat !== false, (v) => { app.settings.holdRepeat = v; app.applySettings(); })),
      h('div', {}, switchRow('Brush cursor', app.settings.cursor, (v) => { app.settings.cursor = v; app.applySettings(); })),
      h('div', {}, switchRow('Brush cursor while painting', app.settings.cursorPaint, (v) => { app.settings.cursorPaint = v; app.applySettings(); })),
      menuItem('settings', 'All settings…', () => openSettings(app)),
    ],
    help: () => [menuItem('help', 'Gestures & shortcuts', () => helpDialog())],
  };
  const render = () => {
    bar.innerHTML = '';
    for (const [k, label, ic] of tabs) bar.append(h('button', { class: actionsTab === k ? 'on' : '', onclick: () => { actionsTab = k; render(); } }, h('span', { html: ICONS[ic] }), label));
    list.innerHTML = '';
    list.append(...pages[actionsTab]().filter(Boolean));
  };
  render();
  openPopover(anchor, { title: 'Actions', body: h('div', {}, bar, list), width: 380 });
}

async function shareFile(app, kind) {
  const d = app.doc, name = safeName(d.name);
  toast('Preparing ' + kind.replace('layers-', '').toUpperCase() + '…', 60000);
  await new Promise((r) => setTimeout(r, 30));
  try {
    if (kind === 'psd') {
      const merged = d.flatten({ bg: d.bgVisible, frame: d.playhead });
      download(X.writePSD(d.width, d.height, X.layerCanvases(d), merged), name + '.psd');
    } else if (kind === 'pdf') download(await X.writePDF([d.flatten({ bg: true, frame: d.playhead })]), name + '.pdf');
    else if (kind === 'layers-pdf') {
      if (hooks.prepare3d) await hooks.prepare3d(d);
      const src = X.frameSource(app, 2480), pages = [];
      for (let i = 0; i < src.count; i++) pages.push(src.render(i));
      download(await X.writePDF(pages), name + ' layers.pdf');
    } else if (kind === 'tiff') download(X.writeTIFF(d.flatten({ bg: d.bgVisible, frame: d.playhead })), name + '.tiff');
    toast('Ready to share');
  } catch (e) { console.error(e); toast('Export failed: ' + e.message, 5000); }
}

function shareAnimated(app, format) {
  const d = app.doc, src = X.frameSource(app, format === 'gif' ? 960 : 1920);
  if (src.count < 2) { toast(d.mode === 'animate' ? 'Add more frames first' : 'Animated exports use each visible layer as a frame — add at least two layers'); return; }
  let fps = src.fps;
  dialog({
    title: { gif: 'Animated GIF', apng: 'Animated PNG', mp4: 'Animated MP4', hevc: 'Animated HEVC' }[format],
    body: h('div', {}, h('p', {}, `${src.count} frames${d.mode === 'animate' ? '' : ' (one per visible layer, bottom to top)'} at ${src.w}×${src.h}.`),
      field('Frames per second', { min: 1, max: 60, step: 1, value: fps, fmt: (v) => v + ' fps', onInput: (v) => (fps = v) })),
    actions: [{ label: 'Cancel' }, { label: 'Export', primary: true, onClick: () => { setTimeout(async () => {
      const name = safeName(d.name);
      toast('Rendering…', 120000);
      try {
        if (hooks.prepare3d) await hooks.prepare3d(d); // figures playing a motion are ready first
        if (format === 'gif') {
          const { run } = await import('./pool.js'), { encodeGif } = await import('./gif.js');
          const frames = []; for (let i = 0; i < src.count; i++) frames.push(src.render(i).getContext('2d').getImageData(0, 0, src.w, src.h));
          const delay = Math.max(2, Math.round(100 / fps));
          let bytes;
          try { const bufs = frames.map((f) => f.data.slice().buffer); bytes = new Uint8Array(await run('gif', { frames: bufs, w: src.w, h: src.h, delay, loop: true }, bufs)); }
          catch { bytes = encodeGif(frames, delay, true); }
          download(new Blob([bytes], { type: 'image/gif' }), name + '.gif');
        } else if (format === 'apng') {
          const frames = []; for (let i = 0; i < src.count; i++) frames.push(src.render(i));
          download(await X.writeAPNG(frames, fps), name + '.png');
        } else {
          if (format === 'hevc' && !(await hevcSupported(src.w, src.h))) { toast('HEVC isn’t available on this device — exporting MP4 (H.264) instead', 3500); format = 'mp4'; }
          const blob = await encodeVideo({ width: src.w, height: src.h, fps, count: src.count, codec: format === 'hevc' ? 'hevc' : 'avc',
            drawFrame: (i, x) => x.drawImage(src.render(i), 0, 0, src.w - (src.w % 2), src.h - (src.h % 2)) });
          download(blob, name + (blob.type.includes('mp4') ? '.mp4' : '.webm'));
        }
        toast('Ready to share');
      } catch (e) { console.error(e); toast('Export failed: ' + e.message, 5000); }
    }, 0); } }],
  });
}

const safeName = (n) => (n || 'untitled').replace(/[^\w\- ]+/g, '').trim() || 'untitled';

async function exportImage(app, type) {
  const d = app.doc;
  const c = d.flatten({ bg: type === 'jpeg' ? true : d.bgVisible, frame: d.playhead });
  if (type === 'jpeg' && !d.bgVisible) { const x = c.getContext('2d'); x.globalCompositeOperation = 'destination-over'; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); }
  download(await canvasToBlob(c, 'image/' + type, 0.92), safeName(d.name) + (type === 'png' ? '.png' : '.jpg'));
}

async function exportLayers(app) {
  const d = app.doc;
  const JSZip = await loadZip();
  const zip = new JSZip();
  let n = 0;
  for (const it of d.items) {
    n++;
    if (it.type === 'raster') zip.file(`${String(n).padStart(2, '0')} ${safeName(it.name)}.png`, await canvasToBlob(it.canvas));
    else if (it.type === 'track') for (const c of it.cels) zip.file(`${safeName(it.name)}/frame_${String(c.start).padStart(4, '0')}.png`, await canvasToBlob(c.canvas));
    else zip.file(`${String(n).padStart(2, '0')} ${safeName(it.name)}.png`, await canvasToBlob(d.flatten({ bg: false, filter: (x) => x === it })));
  }
  download(await zip.generateAsync({ type: 'blob' }), safeName(d.name) + ' layers.zip');
}
export async function loadZip() { const { loadScript } = await import('./util.js'); await loadScript('vendor/jszip.min.js'); return window.JSZip; }

function resizeDialog(app) {
  const d = app.doc;
  const w = h('input', { class: 'text-in', type: 'number', value: d.width }), hh = h('input', { class: 'text-in', type: 'number', value: d.height });
  let anchor = 'center';
  dialog({
    title: 'Canvas size',
    body: h('div', {}, h('div', { class: 'row2' }, h('div', {}, h('label', {}, 'Width'), w), h('div', {}, h('label', {}, 'Height'), hh)),
      h('div', { class: 'stack' }, h('label', {}, 'Anchor content'), seg([['top', 'Top'], ['center', 'Center']], anchor, (v) => (anchor = v))),
      h('p', {}, 'Changing the canvas size clears undo history.')),
    actions: [{ label: 'Cancel' }, { label: 'Apply', primary: true, onClick: () => {
      const W = clamp(parseInt(w.value) || d.width, 16, 16384), H = clamp(parseInt(hh.value) || d.height, 16, 16384);
      if (W * H > 16.7e6) { toast('Too large for iPad Safari (max ~16.7 megapixels)'); return false; }
      const oy = anchor === 'center' ? Math.round((H - d.height) / 2) : 0, ox = anchor === 'center' ? Math.round((W - d.width) / 2) : 0;
      resizeDoc(app, W, H, ox, oy);
    } }],
  });
}
export function resizeDoc(app, W, H, ox = 0, oy = 0) {
  const d = app.doc;
  const move = (c) => { const n = makeCanvas(W, H); n.getContext('2d').drawImage(c, ox, oy); return n; };
  for (const l of d.layers) {
    if (l.type === 'raster' || l.type === '3d') l.canvas = move(l.canvas);
    if (l.type === 'frames') for (const p of l.panels) { p.x += ox; p.y += oy; }
    if (l.type === 'balloons') for (const b of l.balloons) { b.x += ox; b.y += oy; if (b.tail) { b.tail.x += ox; b.tail.y += oy; } }
  }
  for (const t of d.tracks) for (const c of t.cels) c.canvas = move(c.canvas);
  d.width = W; d.height = H; d._tmp = [];
  app.selection = new (app.selection.constructor)(W, H);
  app.history.clear();
  app.changed();
  // a webtoon strip that grows at the bottom keeps its scroll position
  if (d.mode === 'webtoon' && !ox && !oy) app.requestRender('view'); else app.fitView();
}

function symmetryDialog(app) {
  const count = field('Radial segments', { min: 2, max: 16, step: 1, value: app.symmetry.count, fmt: (v) => v, onInput: (v) => { app.symmetry.count = v; app.requestRender(); } });
  dialog({
    title: 'Symmetry (drawing guide)',
    body: h('div', {}, seg([['off', 'Off'], ['vertical', 'Vertical'], ['horizontal', 'Horizontal'], ['quad', 'Quadrant'], ['radial', 'Radial']], app.symmetry.mode, (v) => { app.symmetry.mode = v; app.requestRender(); }), count),
    actions: [{ label: 'Done', primary: true }],
  });
}

// ───────── brush save points: remembered size + opacity per brush ─────────
export function quickSavePoint(app) {
  const all = store.prefs.get('brushPoints', {}), k = app.sizeKey(), list = all[k] || [];
  const cur = { size: Math.round(app.getSize() * 10) / 10, opacity: Math.round(app.getOpacity() * 100) / 100 };
  if (list.some((p) => p.size === cur.size && p.opacity === cur.opacity)) { toast('This size is already saved'); return; }
  if (list.length >= 16) { toast('16 save points is the maximum: hold one in the list to delete it'); return; }
  list.push(cur); list.sort((a, c) => a.size - c.size || a.opacity - c.opacity); all[k] = list; store.prefs.set('brushPoints', all);
  app.updateSliders(); toast('★ Saved ' + cur.size + ' px · ' + Math.round(cur.opacity * 100) + '%', 1600);
}
const pointKey = (app) => app.sizeKey();
export function openPoints(app, anchor) {
  const all = store.prefs.get('brushPoints', {});
  const body = h('div', { class: 'points' });
  const render = () => {
    body.innerHTML = '';
    const k = pointKey(app), list = all[k] || [], b = app.brushFor(app.paintToolName());
    const cur = { size: Math.round(app.getSize() * 10) / 10, opacity: Math.round(app.getOpacity() * 100) / 100 };
    const label = (p) => `${p.size >= 10 ? Math.round(p.size) : p.size} px · ${Math.round(p.opacity * 100)}%`;
    body.append(h('p', { class: 'hint' }, b.name + ' — tap a point to go back to it, hold to delete. Points show as blue marks on both sliders. Tip: hold the bookmark to save the current size at once; hold a slider to step by 1 or 10.'));
    const grid = h('div', { class: 'point-grid' });
    list.forEach((p, i) => {
      const dot = Math.max(4, Math.min(30, 4 + Math.sqrt(p.size / b.maxSize) * 26));
      const btn = h('button', { class: 'point' + (p.size === cur.size && p.opacity === cur.opacity ? ' on' : '') },
        h('i', { style: { width: dot + 'px', height: dot + 'px', opacity: Math.max(0.15, p.opacity) } }), h('span', {}, label(p)));
      let t = null;
      btn.addEventListener('pointerdown', () => { t = setTimeout(async () => { t = null; if (await confirmDialog(`Delete the save point ${label(p)}?`, 'Delete', true)) { list.splice(i, 1); all[k] = list; store.prefs.set('brushPoints', all); app.updateSliders(); render(); } }, 550); });
      btn.addEventListener('pointerup', () => { if (!t) return; clearTimeout(t); t = null; app.setSize(p.size); app.setOpacity(p.opacity); app.updateSliders(); app.showHud(label(p)); render(); });
      btn.addEventListener('pointerleave', () => { if (t) { clearTimeout(t); t = null; } });
      grid.append(btn);
    });
    if (!list.length) grid.append(h('p', { class: 'hint' }, 'No save points for this brush yet.'));
    const exists = list.some((p) => p.size === cur.size && p.opacity === cur.opacity);
    body.append(grid, h('button', { class: 'pill primary point-add', disabled: exists || list.length >= 16, onclick: () => {
      list.push(cur); list.sort((a, c) => a.size - c.size || a.opacity - c.opacity); all[k] = list; store.prefs.set('brushPoints', all); app.updateSliders(); render();
    } }, exists ? 'Current size is saved' : `＋ Save current · ${label(cur)}`));
  };
  render();
  // keep the list and the "Save current" button up to date while sizes / opacity change
  app.onBrushValues = () => { if (body.isConnected) render(); };
  openPopover(anchor, { title: 'Save points', body, width: 300, key: 'points', float: true, side: true, onClose: () => { if (app.onBrushValues) app.onBrushValues = null; } });
}

// ───────── backup / restore ─────────
export function backupDialog(app) {
  let withTL = false;
  const st = AutoBackup.getState();
  const status = h('p', { class: 'hint' }, '');
  const run = async (fn) => { try { await fn(); } catch (e) { console.error(e); status.textContent = 'Failed: ' + (e.message || e); toast('Failed: ' + (e.message || e), 5000); return false; } };
  const when = (t) => (t ? new Date(t).toLocaleString() : 'never');
  const restoreBlob = async (blob, label) => {
    if (!(await confirmDialog(`Restore ${label}? Canvases in it are added back (ones that already exist are replaced by the backed-up version), then the app reloads.`, 'Restore'))) return false;
    toast('Restoring…', 60000);
    const r = await Backup.importBackup(blob, { onProgress: (m) => toast(m, 60000) });
    toast(`Restored ${r.canvases} canvas${r.canvases === 1 ? '' : 'es'} — reloading…`, 3000);
    setTimeout(() => location.reload(), 1200);
  };
  // ── automatic, on this device ──
  const local = h('div', { class: 'bk-sec' }, h('b', {}, 'Automatic backup on this iPad'));
  if (Platform.isNative) {
    local.append(
      switchRow('Back up automatically after I work', st.local !== false, (v) => AutoBackup.setState({ local: v })),
      h('p', { class: 'hint' }, `Keeps the last 5 full backups in Files › On My iPad › Inkwell Studio › Backups. Last one: ${when(st.lastLocal)}. They are inside the app's folder, so iOS deletes them if you delete the app: copy one to iCloud Drive now and then, or turn on Cloud backup below.`),
      h('div', { class: 'bk-row' },
        h('button', { class: 'pill', onclick: () => run(async () => { await app.saveNow(true); toast('Backing up…', 60000); const r = await AutoBackup.localBackup(); toast(`Backed up ${r.canvases} canvas${r.canvases === 1 ? '' : 'es'} ✓`, 3000); }) }, 'Back up now'),
        h('button', { class: 'pill', onclick: () => run(async () => {
          const list = await AutoBackup.listLocalBackups();
          if (!list.length) { toast('No automatic backups yet', 3000); return; }
          dialog({ title: 'Automatic backups', body: h('div', { class: 'bk-list' }, ...list.map((f) => h('button', { class: 'menu-item', onclick: () => run(async () => { closePopover(); await restoreBlob(await AutoBackup.readLocalBackup(f.name), '“' + f.name.replace('.inkwellbackup', '') + '”'); }) }, f.name.replace('Inkwell auto-backup ', '').replace('.inkwellbackup', ''), f.size ? h('small', {}, (f.size / 1e6).toFixed(1) + ' MB') : null))), actions: [{ label: 'Close' }] });
        }) }, 'Restore an automatic backup…')));
  } else {
    local.append(
      switchRow('Remind me every week to save a backup', st.remind !== false, (v) => AutoBackup.setState({ remind: v })),
      h('p', { class: 'hint' }, 'Safari and the Home Screen version can\'t save files on their own. Use “Back up everything” below now and then, or turn on Cloud backup, which is automatic.'));
  }
  // ── cloud: survives deleting the app ──
  const cloud = h('div', { class: 'bk-sec' }, h('b', {}, 'Cloud backup (survives deleting the app)'));
  const c = st.cloud;
  if (c && c.repo && AutoBackup.cloudToken()) {
    cloud.append(
      h('p', { class: 'hint' }, `On: every canvas you change (3D layers and the models in them included), your 3D library (downloaded models, Clip Studio poses and bodies), plus your brushes (including scanned ibis Paint brushes), fonts, palettes and settings, is uploaded to your private GitHub repository “${c.full || c.repo}”. Last upload: ${when(st.lastCloud)}.`),
      h('div', { class: 'bk-row' },
        h('button', { class: 'pill', onclick: () => run(async () => { await app.saveNow(true); toast('Uploading…', 60000); const n = await AutoBackup.cloudBackup(await store.listDocs(), { onProgress: (m) => toast(m, 60000) }); toast(n ? `Uploaded ${n} canvas${n === 1 ? '' : 'es'} ✓` : 'Everything is already backed up ✓', 3000); }) }, 'Back up now'),
        h('button', { class: 'pill', onclick: () => run(async () => {
          const files = await AutoBackup.listCloud();
          if (!files.length) { toast('The cloud backup is empty so far', 3000); return; }
          if (!(await confirmDialog(`Restore everything from the cloud backup (${files.length} file${files.length === 1 ? '' : 's'}: canvases, brushes, fonts, palettes and settings)? Missing things come back; existing ones are replaced by the backed-up version.`, 'Restore'))) return;
          const n = await AutoBackup.restoreCloud({ onProgress: (m) => toast(m, 60000) });
          toast(`Restored ${n} canvas${n === 1 ? '' : 'es'} — reloading…`, 3000); setTimeout(() => location.reload(), 1200);
        }) }, 'Restore from cloud…'),
        h('button', { class: 'pill', onclick: () => { AutoBackup.setState({ cloud: null }); AutoBackup.setCloudToken(''); closePopover(); toast('Cloud backup turned off (the files stay in your repository)'); } }, 'Turn off')));
  } else {
    cloud.append(h('p', { class: 'hint' }, 'Uploads each canvas you change (3D models included), your 3D library, and your brushes (including scanned ibis Paint brushes), fonts, palettes and settings, to a private GitHub repository that only you can see, automatically. If the app or the iPad is ever lost, install the app again and use Restore from cloud.'),
      h('button', { class: 'pill primary', onclick: () => cloudSetup(app) }, 'Set up cloud backup…'));
  }
  // ── manual ──
  const manual = h('div', { class: 'bk-sec' }, h('b', {}, 'Backup file'),
    h('p', { class: 'hint' }, 'One file with all your canvases, brushes, fonts, palettes and settings. Keep it in Files or iCloud Drive; restore it after installing on any device.'),
    switchRow('Include time-lapse recordings (much bigger file)', false, (v) => (withTL = v)));
  dialog({ title: 'Backup & Restore', wide: true, body: h('div', {}, local, cloud, manual, status), actions: [
    { label: 'Close' },
    { label: 'Restore from backup file…', onClick: () => run(async () => { const [f] = await pickFile(Backup.BACKUP_ACCEPT); if (!f) return false; return restoreBlob(f, 'this backup'); }) },
    { label: 'Back up everything', primary: true, onClick: () => run(async () => {
      await app.saveNow(true);
      toast('Preparing backup…', 60000);
      const r = await Backup.exportBackup({ timelapse: withTL, onProgress: (m) => toast(m, 60000) });
      toast(`Backup ready: ${r.canvases} canvas${r.canvases === 1 ? '' : 'es'}, ${(r.bytes / 1e6).toFixed(1)} MB`, 4000);
    }) },
  ] });
}
function cloudSetup(app) {
  const repo = h('input', { class: 'text-in', value: 'inkwell-studio-backup', placeholder: 'repository name' });
  const key = h('input', { class: 'text-in', type: 'password', placeholder: 'github_pat_…', autocomplete: 'off' });
  const msg = h('p', { class: 'hint' });
  dialog({ title: 'Set up cloud backup', wide: true, body: h('div', {},
    h('ol', { class: 'bk-steps' },
      h('li', {}, 'On github.com, create a new repository named ', h('b', {}, 'inkwell-studio-backup'), ' and choose ', h('b', {}, 'Private'), '.'),
      h('li', {}, 'Open Settings › Developer settings › Personal access tokens › ', h('b', {}, 'Fine-grained tokens'), ' › Generate new token. Under Repository access pick ', h('b', {}, 'Only select repositories'), ' › inkwell-studio-backup. Under Permissions › Repository permissions set ', h('b', {}, 'Contents: Read and write'), '.'),
      h('li', {}, 'Copy the key and paste it below. It stays on this iPad only and is never put into backup files.')),
    h('label', {}, 'Repository'), repo, h('label', {}, 'Access key'), key, msg),
  actions: [{ label: 'Cancel' }, { label: 'Connect & back up', primary: true, onClick: async () => {
    AutoBackup.setCloudToken(key.value.trim());
    try {
      msg.textContent = 'Checking…';
      const t = await AutoBackup.testCloud(repo.value.trim());
      AutoBackup.setState({ cloud: { repo: repo.value.trim(), full: t.full, branch: t.branch, done: {} } });
      toast('Connected. Uploading your canvases…', 60000);
      const n = await AutoBackup.cloudBackup(await store.listDocs(), { onProgress: (m) => toast(m, 60000) });
      toast(`Cloud backup on ✓ (${n} canvas${n === 1 ? '' : 'es'} uploaded)`, 4000);
    } catch (e) { AutoBackup.setCloudToken(''); AutoBackup.setState({ cloud: null }); msg.textContent = 'Couldn’t connect: ' + (e.message || e); return false; }
  } }] });
}

export function sharePenLog(blob) {
  dialog({ title: 'Pencil recording ready', body: h('p', {}, 'Share this file so the strokes can be replayed exactly (it only contains pen positions, pressure and timing).'),
    actions: [{ label: 'Close' }, { label: 'Share recording', primary: true, onClick: () => download(blob, 'inkwell-pencil-recording.json') }] });
}

// accent colour: presets plus any custom colour
const ACCENTS = ['#2f7dff', '#0a84ff', '#5e5ce6', '#bf5af2', '#ff375f', '#ff453a', '#ff9f0a', '#ffd60a', '#30d158', '#40c8e0', '#8e8e93', '#f5f5f7'];
function accentRow(s, save) {
  const row = h('div', { class: 'accent-row' });
  const draw = () => {
    row.innerHTML = '';
    const cur = (s.accent || '#2f7dff').toLowerCase();
    for (const c of ACCENTS) row.append(h('button', { class: 'accent-sw' + (c === cur ? ' on' : ''), style: { background: c }, title: c, onclick: () => { s.accent = c; save(); draw(); } }));
    const pick = h('input', { type: 'color', value: cur, title: 'Custom colour' });
    pick.oninput = () => { s.accent = pick.value; save(); };
    pick.onchange = () => draw();
    row.append(pick);
  };
  draw();
  return row;
}
// Pressure curve editor (Settings › Pencil): drag the two handles to shape how pressing harder
// changes the line, scribble in the strip below to try it; the dot shows your Pencil live.
const PC_PRESETS = [['Soft', [0.15, 0.55, 0.45, 0.95]], ['Even', [0.33, 0.33, 0.67, 0.67]], ['Firm', [0.55, 0.05, 0.85, 0.45]], ['Light hand', [0.05, 0.75, 0.3, 1]], ['Heavy hand', [0.6, 0.05, 0.9, 0.5]]];
function pressureCurveEditor(app, save) {
  const s = app.settings;
  const fromGamma = (g) => [1 / 3, Math.pow(1 / 3, g), 2 / 3, Math.pow(2 / 3, g)];
  let pts = Array.isArray(s.pressureCurve) && s.pressureCurve.length === 4 ? s.pressureCurve.slice() : fromGamma(s.pressureGamma || 1);
  const cv = h('canvas', { class: 'pc-graph', style: 'width:100%;max-width:300px;aspect-ratio:1;display:block;margin:6px auto;touch-action:none;border-radius:10px;background:var(--panel-2, rgba(127,127,127,.12))' });
  const strip = h('canvas', { style: 'width:100%;height:70px;display:block;touch-action:none;border-radius:10px;background:#fff' });
  const readout = h('span', { class: 'hint' }, 'Press with your Pencil in the strip below');
  const presets = h('div', { class: 'seg' });
  const commit = () => { s.pressureCurve = pts.map((v) => +v.toFixed(3)); s.pressureGamma = 1; save(); draw(); };
  for (const [name, p] of PC_PRESETS) {
    const b = h('button', {}, name);
    b.onclick = () => { pts = p.slice(); commit(); };
    presets.append(b);
  }
  let live = null; // {i: raw, o: mapped}
  const M = 14;
  const toPx = (x, y, W) => [M + x * (W - 2 * M), W - M - y * (W - 2 * M)];
  const draw = () => {
    const r = cv.getBoundingClientRect(), W = Math.round((r.width || 260) * 2);
    if (cv.width !== W) { cv.width = W; cv.height = W; }
    const x = cv.getContext('2d'), cs = getComputedStyle(cv), fg = cs.color || '#888';
    x.clearRect(0, 0, W, W);
    x.lineWidth = 1; x.strokeStyle = 'rgba(127,127,127,.3)';
    for (let i = 0; i <= 4; i++) { const [a] = toPx(i / 4, 0, W), [, b] = toPx(0, i / 4, W); x.beginPath(); x.moveTo(a, M); x.lineTo(a, W - M); x.moveTo(M, b); x.lineTo(W - M, b); x.stroke(); }
    // handles' lines
    const P0 = toPx(0, 0, W), P1 = toPx(pts[0], pts[1], W), P2 = toPx(pts[2], pts[3], W), P3 = toPx(1, 1, W);
    x.strokeStyle = 'rgba(127,127,127,.6)'; x.setLineDash([6, 6]);
    x.beginPath(); x.moveTo(...P0); x.lineTo(...P1); x.moveTo(...P3); x.lineTo(...P2); x.stroke(); x.setLineDash([]);
    // the curve as actually applied
    x.strokeStyle = getComputedStyle(document.body).getPropertyValue('--accent').trim() || '#2f7dff'; x.lineWidth = 5;
    x.beginPath();
    for (let i = 0; i <= 100; i++) { const [a, b] = toPx(i / 100, app.pressureMap(Math.max(0.01, i / 100)), W); i ? x.lineTo(a, b) : x.moveTo(a, b); }
    x.stroke();
    x.fillStyle = '#fff'; x.strokeStyle = x.strokeStyle; x.lineWidth = 4;
    for (const P of [P1, P2]) { x.beginPath(); x.arc(P[0], P[1], 13, 0, 7); x.fill(); x.stroke(); }
    if (live) { const [a, b] = toPx(live.i, live.o, W); x.fillStyle = '#ff3b30'; x.beginPath(); x.arc(a, b, 11, 0, 7); x.fill(); }
    x.fillStyle = 'rgba(127,127,127,.9)'; x.font = '22px system-ui'; x.fillText('pressure in →', W / 2 - 60, W - 18);
  };
  let drag = -1;
  cv.addEventListener('pointerdown', (e) => {
    const r = cv.getBoundingClientRect(), W = r.width, mx = e.clientX - r.left, my = e.clientY - r.top;
    let best = -1, bd = 40;
    for (let i = 0; i < 2; i++) { const [a, b] = toPx(pts[i * 2], pts[i * 2 + 1], W); const d = Math.hypot(a - mx, b - my); if (d < bd) { bd = d; best = i; } }
    if (best < 0) return;
    drag = best; cv.setPointerCapture(e.pointerId); e.preventDefault();
  });
  cv.addEventListener('pointermove', (e) => {
    if (drag < 0) return;
    const r = cv.getBoundingClientRect(), W = r.width, k = W - 2 * M;
    pts[drag * 2] = clamp((e.clientX - r.left - M) / k, 0, 1);
    pts[drag * 2 + 1] = clamp((W - M - (e.clientY - r.top)) / k, 0, 1);
    s.pressureCurve = pts.slice(); s.pressureGamma = 1; draw();
  });
  const up = () => { if (drag >= 0) { drag = -1; commit(); } };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  // test strip: line width follows the curve, like a pen brush at full pressure → size
  let last = null;
  const clearStrip = () => { const r = strip.getBoundingClientRect(); strip.width = Math.round(r.width * 2); strip.height = Math.round(r.height * 2); };
  const stripPt = (e) => {
    const r = strip.getBoundingClientRect();
    const raw = e.pointerType === 'pen' ? clamp(e.pressure || 0.01, 0.01, 1) : 1;
    const o = e.pointerType === 'pen' ? app.pressureMap(raw) : 1;
    return { x: (e.clientX - r.left) * 2, y: (e.clientY - r.top) * 2, raw, o };
  };
  const show = (p) => { live = { i: p.raw, o: p.o }; readout.textContent = `Pencil ${Math.round(p.raw * 100)}% → line ${Math.round(p.o * 100)}%`; draw(); };
  strip.addEventListener('pointerdown', (e) => {
    e.preventDefault(); try { strip.setPointerCapture(e.pointerId); } catch {}
    if (strip.width !== Math.round(strip.getBoundingClientRect().width * 2)) clearStrip();
    last = stripPt(e); show(last);
  });
  strip.addEventListener('pointermove', (e) => {
    if (!last) return;
    const x = strip.getContext('2d'); x.fillStyle = '#111';
    const floor = s.pressureFloor ?? 0.35, R = 14;
    for (const ce of e.getCoalescedEvents ? e.getCoalescedEvents() : [e]) {
      const p = stripPt(ce), n = Math.max(1, Math.ceil(Math.hypot(p.x - last.x, p.y - last.y) / 1.5));
      for (let i = 1; i <= n; i++) {
        const t = i / n, w = R * Math.max(floor, last.o + (p.o - last.o) * t);
        x.beginPath(); x.arc(last.x + (p.x - last.x) * t, last.y + (p.y - last.y) * t, w, 0, 7); x.fill();
      }
      last = p;
    }
    show(last);
  });
  const end = () => { last = null; live = null; draw(); };
  strip.addEventListener('pointerup', end); strip.addEventListener('pointercancel', end);
  const wrap = h('div', { class: 'stack' }, h('label', {}, 'Pressure curve'), presets, cv,
    h('div', { class: 'row-btns' }, readout, h('button', { class: 'small-btn', onclick: () => clearStrip() }, 'Clear')), strip,
    h('p', { class: 'hint' }, 'Drag the handles: curve above the diagonal = a light touch already gives a full line; below = you have to press harder.'));
  requestAnimationFrame(() => { draw(); clearStrip(); });
  return wrap;
}
export function openSettings(app) {
  const s = app.settings;
  const save = () => app.applySettings();
  // options that only matter while a switch is on sit indented under it and hide when it's off
  const sub = (on, ...els) => { const d = h('div', { class: 'set-sub' }, ...els); d.hidden = !on; return d; };
  const gate = (label, on, set, ...els) => { const d = sub(on, ...els); return [switchRow(label, on, (v) => { set(v); d.hidden = !v; save(); }), d]; };
  const head = (t) => h('div', { class: 'set-h' }, t);
  const body = h('div', {},
    h('div', { class: 'menu-section' }, 'General'),
    switchRow('Autosave', s.autosave, (v) => { s.autosave = v; save(); }),
    switchRow('Clipping layers trim paint outside the base layer', s.clipTrim !== false, (v) => { s.clipTrim = v; save(); }),
    switchRow('Make a palette from inserted pictures', s.picturePalette !== false, (v) => { s.picturePalette = v; save(); }),
    field('Memory for layers', { min: 300, max: 4000, step: 50, value: s.memoryMB, fmt: (v) => v + ' MB', onInput: (v) => { s.memoryMB = v; save(); } }),
    h('p', { class: 'hint' }, 'More memory = more layers (M-series iPads: 2000 MB ≈ 115 layers at 2048²). Lower it if the app ever reloads by itself.'),
    head('Backup'),
    h('div', { class: 'row-btns' },
      h('button', { class: 'pill', onclick: () => { dlg.close(); backupDialog(app); } }, 'Backup & Restore…'),
      h('button', { class: 'pill', onclick: () => { app.recordPen = true; app.penLog = []; dlg.close(); toast('Recording: draw a few strokes with the Apple Pencil', 4000); } }, 'Record Pencil strokes (support)…')),

    h('div', { class: 'menu-section' }, 'Pencil'),
    h('div', { class: 'stack' }, h('label', {}, 'Fingers'), seg([['auto', 'Auto'], ['on', 'Pencil only'], ['off', 'Fingers draw']], s.penOnly, (v) => { s.penOnly = v; save(); }),
      h('p', { class: 'hint' }, 'Auto: fingers stop drawing once a Pencil is detected.')),
    head('Pressure'),
    h('div', { class: 'stack' }, h('label', {}, 'Line weight from'),
      seg([['auto', app.penHasPressure ? 'Auto ✓' : 'Auto'], ['pressure', 'Pressure'], ['tilt', 'Tilt'], ['speed', 'Speed'], ['off', 'Off']], s.pressureSource || 'auto', (v) => { s.pressureSource = v; save(); }),
      h('p', { class: 'hint' }, 'Auto uses pressure once your pen shows it really senses it; brushes look right at full strength either way.'),
      h('p', { class: 'hint' }, (() => {
        const st = app.lastPenStat;
        if (!st) return 'Pencil check: draw a stroke on the canvas, then open this again.';
        if (st.n === 0) return `Pencil check: your last stroke sent no pressure at all (${st.zero} samples at 0). This Pencil may not sense pressure (Apple Pencil USB-C doesn’t) — pick Tilt or Speed above.`;
        const lo = Math.round(st.min * 100), hi = Math.round(st.max * 100);
        return hi - lo < 1 ? `Pencil check: your last stroke sent the same pressure throughout (${lo}%). Press lighter and harder in one stroke to test.` : `Pencil check ✓ your last stroke sent pressure from ${lo}% to ${hi}%. Line weight uses: ${app.pressureSource()}.`;
      })())),
    pressureCurveEditor(app, save),
    field('Full size at (sensitivity)', { min: 0.2, max: 1, step: 0.01, value: s.pressureFull ?? 0.7, fmt: (v) => Math.round(v * 100) + '% pressure', onInput: (v) => { s.pressureFull = v; save(); } }),
    field('Lightest touch draws at', { min: 0, max: 0.8, step: 0.01, value: s.pressureFloor ?? 0.35, fmt: (v) => Math.round(v * 100) + '% of the size', onInput: (v) => { s.pressureFloor = v; save(); } }),
    h('p', { class: 'hint' }, 'Lower it for hairline tapers and very thin lines on a light touch; brushes with their own Minimum size keep it.'),
    switchRow('Solid colour (pressure changes size only)', s.solidColor !== false, (v) => { s.solidColor = v; save(); }),
    switchRow('Steady ink (pens stay solid black)', s.steadyInk !== false, (v) => { s.steadyInk = v; save(); }),
    head('Strokes'),
    ...gate('QuickShape (hold at the end of a stroke)', s.quickShape, (v) => { s.quickShape = v; },
      field('Hold for', { min: 250, max: 1500, step: 50, value: s.quickShapeDelay, fmt: (v) => v + ' ms', onInput: (v) => { s.quickShapeDelay = v; save(); } })),
    field('Ink blobs at stroke ends', { min: 0, max: 1, step: 0.05, value: s.blobAmount ?? 0, fmt: pct, onInput: (v) => { s.blobAmount = v; save(); } }),
    field('Smoothing on lift', { min: 0, max: 1, step: 0.05, value: s.liftAmount ?? 0, fmt: pct, onInput: (v) => { s.liftAmount = v; save(); } }),

    h('div', { class: 'menu-section' }, 'Gestures'),
    ...gate('Pinch, rotate & pan the canvas', s.gestures, (v) => { s.gestures = v; },
      ...gate('Quick pinch fits the canvas to the screen', !!s.pinchFit, (v) => { s.pinchFit = v; },
        field('Pinch down to', { min: 0.1, max: 0.9, step: 0.05, value: s.pinchFitAmount ?? 0.5, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { s.pinchFitAmount = v; save(); } }),
        field('Within', { min: 0.15, max: 1, step: 0.05, value: s.pinchFitTime ?? 0.35, fmt: (v) => v.toFixed(2) + ' s', onInput: (v) => { s.pinchFitTime = v; save(); } })),
      ...gate('Rotation snaps to 0° / 90° / 180°', s.rotateSnap !== false, (v) => { s.rotateSnap = v; },
        field('Snap within', { min: 1, max: 15, step: 1, value: s.rotateSnapDeg ?? 4, fmt: (v) => v + '°', onInput: (v) => { s.rotateSnapDeg = v; save(); } }))),
    head('Undo'),
    ...gate('2-finger tap undo · 3-finger tap redo', s.tapUndo !== false, (v) => { s.tapUndo = v; },
      field('Tap sensitivity', { min: 1, max: 10, step: 1, value: s.tapSensitivity ?? 5, fmt: (v) => (v <= 3 ? 'Low' : v >= 8 ? 'High' : 'Medium') + ` · ${150 + v * 40} ms`, onInput: (v) => { s.tapSensitivity = v; save(); } }),
      h('p', { class: 'hint' }, 'Low: only quick, still taps undo (fewer accidents while zooming).')),
    ...gate('Hold to keep undoing / redoing', s.holdRepeat !== false, (v) => { s.holdRepeat = v; },
      field('Repeat after', { min: 0.15, max: 1.5, step: 0.05, value: s.rapidUndoDelay ?? 0.35, fmt: (v) => v.toFixed(2) + ' s', onInput: (v) => { s.rapidUndoDelay = v; save(); } })),

    h('div', { class: 'menu-section' }, '3D'),
    h('div', { class: 'stack' }, h('label', {}, 'Turn the camera with'), seg([['touch', 'Fingers'], ['pen', 'Pencil'], ['none', 'Off']], s.cam3d || 'touch', (v) => { s.cam3d = v; save(); }),
      h('p', { class: 'hint' }, 'Works in every 3D mode; the other hand poses. Dragging empty space also turns the camera.')),
    field('Sensitivity', { min: 0.2, max: 1.5, step: 0.05, value: s.sens3d ?? 0.6, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { s.sens3d = v; save(); } }),
    h('p', { class: 'hint' }, 'How fast dragging turns the camera and bends joints. Lower = calmer.'),
    field('Pose drag sensitivity', { min: 0.25, max: 2, step: 0.05, value: s.sensPose ?? 1, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { s.sensPose = v; save(); } }),
    h('p', { class: 'hint' }, 'How far a body part follows when you drag it into a pose (like Clip Studio). Lower = finer posing.'),
    switchRow('Drag a body part to pose it (no need to switch to Pose)', s.dragPose3d !== false, (v) => { s.dragPose3d = v; save(); }),
    h('div', { class: 'stack' }, h('label', {}, 'Rasterize 3D layers as'), seg([['paint', 'Painterly'], ['clean', 'Clean 3D shading']], s.rasterStyle || 'paint', (v) => { s.rasterStyle = v; save(); })),
    switchRow('Nothing caves in: breasts, butt, chest, traps and muscles start at the model\'s own shape (sizes like the head can still go smaller)', s.bodyNoShrink !== false, (v) => { s.bodyNoShrink = v; save(); import('./three3d.js').then((m) => m.refreshBodies && m.refreshBodies()); }),

    h('div', { class: 'menu-section' }, 'Look'),
    h('div', { class: 'stack' }, h('label', {}, 'Style'),
      seg([['glass', 'Glass'], ['liquid', 'Liquid Glass'], ['solid', 'Solid']], s.uiStyle || (s.solidUI ? 'solid' : 'glass'), (v) => { s.uiStyle = v; s.solidUI = v === 'solid'; save(); })),
    h('div', { class: 'stack' }, h('label', {}, 'Accent colour'), accentRow(s, save)),
    switchRow('Sidebar on the right', s.rightHanded, (v) => { s.rightHanded = v; save(); }),
    ...gate('Brush cursor (Pencil hover)', s.cursor, (v) => { s.cursor = v; },
      switchRow('Also while painting', s.cursorPaint, (v) => { s.cursorPaint = v; save(); })),
  );
  const V = VERSION, vtxt = V.version === 'dev' ? 'development build' : `Version ${V.version}` + (V.build ? ` (build ${V.build})` : '');
  body.append(h('div', { class: 'app-version' }, h('b', {}, 'Inkwell Studio'), h('span', {}, vtxt), V.commit || V.date ? h('small', {}, [V.date, V.commit].filter(Boolean).join(' · ')) : null,
    h('button', { class: 'pill', style: { marginTop: '6px' }, onclick: async () => { const L = await import('./learn/learn.js'); L.creditsDialog(); } }, 'Credits')));
  // one tab per section instead of one long list
  const panes = [], tabsEl = h('div', { class: 'seg set-tabs' });
  for (const el of [...body.children]) { if (el.classList.contains('menu-section')) { panes.push({ name: el.textContent, el: h('div', { class: 'set-pane' }) }); el.remove(); } else if (panes.length && !el.classList.contains('app-version')) panes[panes.length - 1].el.append(el); }
  const show = (k) => { panes.forEach((pn, i) => { pn.el.hidden = i !== k; pn.btn.classList.toggle('on', i === k); }); store.prefs.set('settingsTab', k); };
  panes.forEach((pn, i) => { pn.btn = h('button', { onclick: () => show(i) }, pn.name); tabsEl.append(pn.btn); });
  body.prepend(tabsEl, ...panes.map((pn) => pn.el)); // the version line stays below, on every tab
  show(Math.min(panes.length - 1, store.prefs.get('settingsTab', 0)));
  const dlg = dialog({ title: 'Settings', body, actions: [{ label: 'Done', primary: true }] });
}

// every step of the undo history (kept with the canvas, even after the app is closed): tap one
// to go back — or forward — to right after it
export function historyDialog(app) {
  const list = h('div', { class: 'hist-list' });
  const when = (t) => { if (!t) return ''; const d = new Date(t), now = new Date(); const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + hm; };
  const jump = (n) => {
    const H = app.history; let guard = 1000;
    if (app.engine.active) app.flushStroke && app.flushStroke();
    while (H.u.length > n && guard--) app.stepHistory(() => H.undo());
    while (H.u.length < n && H.r.length && guard--) app.stepHistory(() => H.redo());
    app.showHud && app.showHud(n ? 'Back to: ' + (H.u[n - 1].label || 'step') : 'Back to the start', 900);
    fill();
  };
  const fill = () => {
    const H = app.history, steps = [...H.u, ...[...H.r].reverse()], cur = H.u.length;
    list.textContent = '';
    const row = (i, label, t, k) => h('button', { class: 'hist-row' + (i === cur ? ' cur' : '') + (i > cur ? ' undone' : ''), onclick: () => jump(i) },
      h('span', { class: 'hist-n' }, String(i)), h('span', { class: 'hist-l' }, label), h('small', {}, k === 'start' ? '' : when(t)));
    list.append(row(0, 'Start of the history', 0, 'start'));
    steps.forEach((c, i) => list.append(row(i + 1, c.label || 'Step', c.t)));
    requestAnimationFrame(() => { const el = list.querySelector('.cur'); if (el) el.scrollIntoView({ block: 'center' }); });
  };
  fill();
  dialog({ title: 'Undo history', body: h('div', {}, h('p', { class: 'hint' }, 'Tap a step to go back (or forward) to right after it. Greyed steps are undone; they stay until you do something new. The history is kept with the canvas, also after closing the app — a deleted or merged layer starts it afresh, since its pixels are gone.'), list), actions: [{ label: 'Done', primary: true }] });
}

function helpDialog() {
  const row = (a, b) => h('div', { class: 'toggle-row' }, h('span', {}, a), h('span', { class: 'hint' }, b));
  dialog({
    title: 'Gestures & shortcuts', wide: true,
    body: h('div', {},
      row('Two-finger tap', 'Undo — hold two fingers to keep undoing'), row('Three-finger tap', 'Redo — hold three fingers to keep redoing'), row('Four-finger tap', 'Hide / show interface'),
      row('Pinch / twist / drag with two fingers', 'Zoom, rotate, pan'), row('Quick pinch in', 'Fit canvas to screen'),
      row('Touch & hold (finger)', 'Eyedropper'), row('Hold at the end of a stroke', 'QuickShape: line, arc or ellipse. Put a finger down to snap angles / make a circle'),
      row('Drag the color dot onto the canvas', 'ColorDrop fill'), row('One finger drag (when pencil-only)', 'Pan'),
      row('Tap a selected brush', 'Open Brush Studio'), row('Tap a selected layer', 'Layer options'),
      h('div', { class: 'menu-section' }, 'Keyboard'),
      row('B / E / S', 'Brush / Eraser / Smudge'), row('V / G / I', 'Transform / Fill / Eyedropper'), row('P / T / M', 'Panel / Balloon (webtoon) · Move (animation)'),
      row('[ ]', 'Brush size'), row('⌘Z / ⇧⌘Z', 'Undo / redo'), row('Space + drag', 'Pan'), row('0 / + / −', 'Fit / zoom'), row(', .  Enter', 'Previous / next frame, play (animation)'), row('Tab', 'Hide interface')),
    actions: [{ label: 'Close', primary: true }],
  });
}

let refreshProj = null;
export function refreshPalettes() { refreshProj && refreshProj(); }

// ───────── adjustments ─────────
export function openAdjustments(app, anchor) {
  if (cancelEditPopover()) return;
  app.finishTransient();
  const body = h('div');
  // two tabs so the list isn't one long column: colouring tools, and filters / effects
  let tab = store.prefs.get('adjTab', 'colour');
  const tabs = h('div', { class: 'sheet-seg adj-tabs' }), list = h('div');
  const COLOUR = ['hsb', 'balance', 'curves', 'invert', 'posterize', 'threshold', 'lineColor'];
  const render = () => {
    tabs.innerHTML = ''; list.innerHTML = '';
    for (const [k, l] of [['colour', 'Colour'], ['effects', 'Filters & effects']]) tabs.append(h('button', { class: tab === k ? 'on' : '', onclick: () => { tab = k; store.prefs.set('adjTab', k); render(); } }, l));
    if (tab === 'colour') {
      list.append(menuItem('adjust', 'Curves (tone graph)…', () => openAdjust(app, 'toneCurve', anchor)));
      list.append(menuItem('adjust', 'Gradient Map', () => openAdjust(app, 'gradientMap', anchor)));
      list.append(menuItem('adjust', 'Colouring stacks (layer presets)', () => { closePopover(); setTimeout(() => openStacks(app, anchor), 0); }));
      for (const k of COLOUR) if (ADJUSTMENTS[k]) list.append(menuItem('adjust', ADJUSTMENTS[k].name, () => openAdjust(app, k, anchor)));
    } else {
      list.append(menuItem('adjust', 'Filters (one-tap looks)…', () => { closePopover(); setTimeout(() => openFilters(app, anchor), 0); }));
      list.append(menuItem('adjust', 'Lighting (light the drawing like a 3D model)…', () => openAdjust(app, 'lighting', anchor)));
      list.append(menuItem('adjust', 'Liquify', () => { closePopover(); app.setTool('liquify'); }));
      list.append(menuItem('adjust', 'Outline', () => { closePopover(); setTimeout(() => openOutline(app, anchor), 0); }));
      for (const [k, a] of Object.entries(ADJUSTMENTS)) if (!a.hidden && k !== 'gradientMap' && !COLOUR.includes(k)) list.append(menuItem('adjust', a.name, () => openAdjust(app, k, anchor)));
    }
  };
  render();
  body.append(tabs, list);
  openPopover(anchor, { title: 'Adjustments', body, width: 330 });
}

// Curves: a tone graph. Tap to add a point, drag to move it, drag it off the side (or double-tap)
// to remove it. RGB shapes all channels; R, G and B each colour on its own. A histogram of the
// layer sits behind the graph.
const CURVE_PRESETS = [
  ['Reset', null], ['Contrast (S)', [[0, 0], [0.25, 0.18], [0.75, 0.84], [1, 1]]], ['Soft contrast', [[0, 0], [0.3, 0.26], [0.7, 0.75], [1, 1]]],
  ['Fade (matte)', [[0, 0.12], [0.5, 0.52], [1, 0.95]]], ['Brighter', [[0, 0], [0.45, 0.6], [1, 1]]], ['Darker', [[0, 0], [0.55, 0.4], [1, 1]]], ['Invert', [[0, 1], [1, 0]]],
];
function curveEditor(params, run, data) {
  params.curves = { rgb: [], r: [], g: [], b: [] }; // starts straight each time
  let ch = 'rgb', sel = -1;
  const S = 260, c = h('canvas', { class: 'curve-graph', width: S * 2, height: S * 2, style: { width: S + 'px', height: S + 'px', touchAction: 'none' } });
  const x = c.getContext('2d');
  // histogram (brightness) of the layer, sampled
  const hist = new Float32Array(64);
  if (data) { const step = Math.max(4, Math.floor(data.length / 4 / 200000) * 4); for (let i = 0; i < data.length; i += step) if (data[i + 3] > 8) hist[Math.min(63, (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) >> 2)]++; }
  const hmax = Math.max(1, ...hist);
  const COL = { rgb: '#ffffff', r: '#ff453a', g: '#32d74b', b: '#0a84ff' };
  const pts = () => { const p = params.curves[ch]; if (!p.length) p.push([0, 0], [1, 1]); return p; };
  const draw = () => {
    const W = S * 2; x.clearRect(0, 0, W, W);
    x.fillStyle = 'rgba(255,255,255,0.04)'; x.fillRect(0, 0, W, W);
    x.fillStyle = 'rgba(255,255,255,0.13)';
    for (let i = 0; i < 64; i++) { const hh = (hist[i] / hmax) * W * 0.9; x.fillRect((i / 64) * W, W - hh, W / 64 + 0.5, hh); }
    x.strokeStyle = 'rgba(255,255,255,0.12)'; x.lineWidth = 1;
    for (let i = 1; i < 4; i++) { x.beginPath(); x.moveTo((i / 4) * W, 0); x.lineTo((i / 4) * W, W); x.moveTo(0, (i / 4) * W); x.lineTo(W, (i / 4) * W); x.stroke(); }
    x.beginPath(); x.moveTo(0, W); x.lineTo(W, 0); x.strokeStyle = 'rgba(255,255,255,0.2)'; x.setLineDash([6, 6]); x.stroke(); x.setLineDash([]);
    // the other channels faintly, the chosen one bright
    for (const k of ['r', 'g', 'b', 'rgb']) {
      if (k === ch || !params.curves[k].length) continue;
      const lut = curveLUT(params.curves[k]); x.beginPath(); for (let v = 0; v < 256; v++) { const px = (v / 255) * W, py = W - (lut[v] / 255) * W; v ? x.lineTo(px, py) : x.moveTo(px, py); }
      x.strokeStyle = COL[k] + '55'; x.lineWidth = 2; x.stroke();
    }
    const lut = curveLUT(pts()); x.beginPath(); for (let v = 0; v < 256; v++) { const px = (v / 255) * W, py = W - (lut[v] / 255) * W; v ? x.lineTo(px, py) : x.moveTo(px, py); }
    x.strokeStyle = COL[ch]; x.lineWidth = 4; x.stroke();
    pts().forEach(([px, py], i) => { x.beginPath(); x.arc(px * W, W - py * W, i === sel ? 15 : 11, 0, Math.PI * 2); x.fillStyle = i === sel ? COL[ch] : '#1c1c1e'; x.fill(); x.lineWidth = 4; x.strokeStyle = COL[ch]; x.stroke(); });
  };
  const at = (e) => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height]; };
  let drag = -1, lastTap = 0, moved = false;
  const update = () => { draw(); run(); };
  c.addEventListener('pointerdown', (e) => {
    try { c.setPointerCapture(e.pointerId); } catch {}
    const [u, v] = at(e), P = pts();
    let best = -1, bd = 0.06;
    P.forEach(([px, py], i) => { const d = Math.hypot(px - u, py - v); if (d < bd) { bd = d; best = i; } });
    const now = performance.now();
    if (best >= 0 && now - lastTap < 320 && best === sel && P.length > 2) { P.splice(best, 1); sel = -1; drag = -1; update(); return; }
    lastTap = now; moved = false;
    if (best < 0) { P.push([clamp(u, 0, 1), clamp(v, 0, 1)]); P.sort((a, b) => a[0] - b[0]); best = P.findIndex((p) => p[0] === clamp(u, 0, 1)); }
    drag = sel = best; update();
  });
  c.addEventListener('pointermove', (e) => {
    if (drag < 0) return;
    const [u, v] = at(e), P = pts(); moved = true;
    // dragged well off the graph: removed (the two ends stay)
    if ((u < -0.12 || u > 1.12) && P.length > 2) { P.splice(drag, 1); drag = sel = -1; update(); return; }
    const lo = drag > 0 ? P[drag - 1][0] + 0.01 : 0, hi = drag < P.length - 1 ? P[drag + 1][0] - 0.01 : 1;
    P[drag] = [clamp(u, lo, hi), clamp(v, 0, 1)]; update();
  });
  const up = () => { drag = -1; };
  c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
  const chans = h('div', { class: 'sheet-seg curve-chans' });
  const renderCh = () => { chans.innerHTML = ''; for (const [k, l] of [['rgb', 'RGB'], ['r', 'Red'], ['g', 'Green'], ['b', 'Blue']]) chans.append(h('button', { class: ch === k ? 'on' : '', onclick: () => { ch = k; sel = -1; renderCh(); draw(); } }, l)); };
  renderCh();
  const presets = h('div', { class: 'curve-presets' }, ...CURVE_PRESETS.map(([n, p]) => h('button', { class: 'pill', onclick: () => { params.curves[ch] = p ? p.map((q) => [...q]) : []; if (n === 'Reset' && ch === 'rgb') params.curves = { rgb: [], r: [], g: [], b: [] }; sel = -1; update(); } }, n)));
  draw();
  return h('div', { class: 'curve-ed' }, chans, c, h('p', { class: 'hint' }, 'Tap to add a point · drag to move · double-tap or drag off the side to remove. Left = shadows, right = highlights; up = lighter. Reset on RGB clears every channel.'), presets);
}

// Lighting: a round pad — drag the light around it (its direction), nearer the middle = higher
// above the page; and the light's colour. Remembered for next time.
function lightPad(params, run) {
  const saved = store.prefs.get('light2d', {});
  Object.assign(params, { az: saved.az ?? 225, el: saved.el ?? 40, light: saved.light || saved.color || '#fff4e0', shadow: saved.shadow || '#2c2450', kind: saved.kind || 'sun', lx: saved.lx ?? 0.25, ly: saved.ly ?? 0.25 });
  const keep = () => store.prefs.set('light2d', { az: params.az, el: params.el, light: params.light, shadow: params.shadow, kind: params.kind, lx: params.lx, ly: params.ly });
  const S = 150, c = h('canvas', { width: S * 2, height: S * 2, style: { width: S + 'px', height: S + 'px', touchAction: 'none', display: 'block' } });
  const x = c.getContext('2d');
  const draw = () => {
    const R = S, cx = S, cy = S, lampK = params.kind === 'lamp';
    c.style.borderRadius = lampK ? '14px' : '50%';
    x.clearRect(0, 0, S * 2, S * 2);
    let lx, ly;
    if (lampK) { lx = 16 + params.lx * (S * 2 - 32); ly = 16 + params.ly * (S * 2 - 32); }
    else { const az = params.az * Math.PI / 180, rr = (1 - params.el / 90) * (R - 16); lx = cx + Math.cos(az) * rr; ly = cy + Math.sin(az) * rr; }
    const g = x.createRadialGradient(lx, ly, 4, lampK ? lx : cx, lampK ? ly : cy, lampK ? S * 1.6 : R);
    g.addColorStop(0, '#f3f3f3'); g.addColorStop(1, '#3a3a3e');
    x.fillStyle = g;
    if (lampK) x.fillRect(0, 0, S * 2, S * 2); else { x.beginPath(); x.arc(cx, cy, R - 2, 0, Math.PI * 2); x.fill(); x.strokeStyle = 'rgba(255,255,255,0.25)'; x.lineWidth = 2; x.beginPath(); x.arc(cx, cy, (R - 16) / 2, 0, Math.PI * 2); x.stroke(); }
    x.fillStyle = params.light; x.strokeStyle = '#000'; x.lineWidth = 3; x.beginPath(); x.arc(lx, ly, 14, 0, Math.PI * 2); x.fill(); x.stroke();
  };
  const set = (e) => {
    const r = c.getBoundingClientRect(), ux = (e.clientX - r.left) / r.width, uy = (e.clientY - r.top) / r.height;
    if (params.kind === 'lamp') { params.lx = Math.max(0, Math.min(1, (ux * S * 2 - 16) / (S * 2 - 32))); params.ly = Math.max(0, Math.min(1, (uy * S * 2 - 16) / (S * 2 - 32))); }
    else {
      const dx = ux * 2 - 1, dy = uy * 2 - 1, d = Math.min(1, Math.hypot(dx, dy) / ((S - 16) / S));
      params.az = Math.round(Math.atan2(dy, dx) * 180 / Math.PI); params.el = Math.round(Math.max(3, Math.min(89, (1 - d) * 90)));
    }
    draw(); keep(); run();
  };
  let down = false;
  c.addEventListener('pointerdown', (e) => { down = true; try { c.setPointerCapture(e.pointerId); } catch {} set(e); });
  c.addEventListener('pointermove', (e) => { if (down) set(e); });
  c.addEventListener('pointerup', () => { down = false; });
  const col = h('input', { type: 'color', value: params.light });
  col.oninput = () => { params.light = col.value; draw(); keep(); run(); };
  const scol = h('input', { type: 'color', value: params.shadow });
  scol.oninput = () => { params.shadow = scol.value; keep(); run(); };
  const hint = h('p', { class: 'hint' });
  const kindBtns = ['sun', 'lamp'].map((k) => h('button', { class: 'pill' + (params.kind === k ? ' primary' : ''), 'data-kind': k, onclick: () => {
    params.kind = k; for (const b of kindBtns) b.classList.toggle('primary', b.dataset.kind === k); showHint(); draw(); keep(); run();
  } }, k === 'sun' ? 'Sun' : 'Lamp'));
  const showHint = () => { hint.textContent = params.kind === 'lamp' ? 'The pad is your canvas: drag the lamp to where it shines from. It fades with distance; set its height below.' : 'Drag the sun around the pad. At the edge it skims the page (long shadows); in the middle it shines from above.'; };
  showHint(); draw();
  return h('div', { class: 'light-pad' }, c, h('div', { class: 'light-pad-side' },
    h('div', { class: 'light-kind' }, ...kindBtns), hint,
    h('div', { class: 'light-cols' }, h('label', { class: 'hint' }, 'Light', col), h('label', { class: 'hint' }, 'Shadow', scol))));
}

// Gradient map editor: presets + editable colour stops (dark → light)
const cssGradient = (stops) => 'linear-gradient(90deg,' + [...stops].sort((a, b) => a[0] - b[0]).map(([p, c]) => `${c} ${Math.round(p * 100)}%`).join(',') + ')';
function gradientEditor(params, run) {
  const box = h('div', { class: 'gmap' });
  const bar = h('div', { class: 'gmap-bar' }), stopsEl = h('div', { class: 'gmap-stops' }), presets = h('div', { class: 'gmap-presets' });
  const changed = () => { store.prefs.set('gmapStops', params.stops); draw(); run(); };
  const draw = () => {
    bar.style.background = cssGradient(params.stops);
    stopsEl.innerHTML = '';
    params.stops.forEach((st, i) => {
      const col = h('input', { type: 'color', value: st[1] });
      col.oninput = () => { st[1] = col.value; changed(); };
      const pos = h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: String(st[0]) });
      pos.oninput = () => { st[0] = parseFloat(pos.value); changed(); };
      const del = h('button', { class: 'icon-btn', title: 'Remove stop', onclick: () => { if (params.stops.length > 2) { params.stops.splice(i, 1); changed(); } } }, '×');
      stopsEl.append(h('div', { class: 'gmap-stop' }, col, pos, del));
    });
  };
  for (const pr of GRADIENT_PRESETS) {
    presets.append(h('button', { class: 'gmap-preset', title: pr.name, onclick: () => { params.stops = pr.stops.map((x) => [...x]); changed(); } },
      h('span', { style: { background: cssGradient(pr.stops) } }), pr.name));
  }
  box.append(h('div', { class: 'menu-section' }, 'Presets'), presets, h('div', { class: 'menu-section' }, 'Gradient (shadows → highlights)'), bar, stopsEl,
    h('div', { class: 'gmap-actions' },
      h('button', { class: 'small-btn', onclick: () => { const s2 = [...params.stops].sort((a, b) => a[0] - b[0]); params.stops.push([0.5, '#808080']); changed(); } }, '＋ Stop'),
      h('button', { class: 'small-btn', onclick: () => { params.stops = params.stops.map(([p2, c]) => [1 - p2, c]); changed(); } }, 'Reverse'),
      h('button', { class: 'small-btn', onclick: () => { params.stops = [[0, '#000000'], [0.5, '#808080'], [1, '#ffffff']]; changed(); } }, 'Reset')));
  draw();
  return box;
}

// Filters gallery: every look as a small picture of your own layer (on a neutral grey check, so
// the colours read as they are). Tap one to see it on the canvas with a strength slider.
export function openFilters(app, anchor) {
  app.finishTransient();
  const target = app.doc.getTarget(false), c = target && target.canvas, bb = c && alphaBounds(c);
  if (!bb) { toast(c ? 'This layer is empty' : 'Select a paint layer'); return; }
  const max = 220, k = Math.min(1, max / Math.max(bb.w, bb.h));
  const base = makeCanvas(Math.max(1, Math.round(bb.w * k)), Math.max(1, Math.round(bb.h * k)));
  base.getContext('2d').drawImage(c, bb.x, bb.y, bb.w, bb.h, 0, 0, base.width, base.height);
  const baseData = base.getContext('2d').getImageData(0, 0, base.width, base.height);
  const tile = (img) => {
    const t = makeCanvas(base.width, base.height), x = t.getContext('2d'), sq = Math.max(4, Math.round(Math.max(t.width, t.height) / 14));
    x.fillStyle = '#d4d4d4'; x.fillRect(0, 0, t.width, t.height); x.fillStyle = '#bdbdbd';
    for (let y = 0; y < t.height; y += sq) for (let i = ((y / sq) & 1) * sq; i < t.width; i += sq * 2) x.fillRect(i, y, sq, sq);
    const tmp = makeCanvas(base.width, base.height); tmp.getContext('2d').putImageData(img, 0, 0); x.drawImage(tmp, 0, 0);
    return t;
  };
  const body = h('div', { class: 'filters' });
  body.append(h('p', { class: 'hint' }, `On “${(app.doc.activeItem && app.doc.activeItem.name) || 'this layer'}”${pickedLayers(app).length > 1 ? ' (and the other picked layers)' : ''} · tap a look to try it on the canvas`));
  const jobs = []; let raf = 0, group = null, grid = null;
  for (const [name, g] of FILTER_LOOKS) {
    if (g !== group) { group = g; body.append(h('div', { class: 'filters-group' }, g)); grid = h('div', { class: 'filters-grid' }); body.append(grid); }
    const pic = h('div', { class: 'filter-pic' });
    jobs.push(() => { const d = new ImageData(new Uint8ClampedArray(baseData.data), base.width, base.height); runLook(d.data, base.width, base.height, name, 1, gaussian); pic.append(tile(d)); });
    grid.append(h('button', { class: 'filter-tile', onclick: () => { cancelAnimationFrame(raf); closePopover(); setTimeout(() => openAdjust(app, 'look', anchor, { look: name, title: 'Filter: ' + name, back: () => openFilters(app, anchor) }), 0); } }, pic, h('span', {}, name)));
  }
  const pump = () => { const t0 = performance.now(); while (jobs.length && performance.now() - t0 < 14) jobs.shift()(); if (jobs.length) raf = requestAnimationFrame(pump); };
  raf = requestAnimationFrame(pump);
  openPopover(anchor, { title: 'Filters', body, width: 420, key: 'filters', onClose: () => cancelAnimationFrame(raf) });
}

function openAdjust(app, key, anchor, init = {}) {
  const adj = ADJUSTMENTS[key];
  // several layers picked in the Layers panel: each one gets the adjustment (and stays its own layer)
  const picked = pickedLayers(app);
  let canvases;
  if (picked.length > 1) canvases = membersOf(app.doc, picked).filter((x) => x.type === 'raster' && !app.doc.isLocked(x)).map((x) => x.canvas);
  else { const target = app.doc.getTarget(false); canvases = target ? [target.canvas] : []; }
  if (!canvases.length) { toast('Select a raster layer (or a drawing in the timeline)'); return; }
  const pad = key === 'blur' || key === 'sharpen' ? 64 : 0;
  const T = [];
  for (const c of canvases) {
    let bb = alphaBounds(c);
    if (!bb) continue;
    // a lens moves pixels across the picture: use the whole canvas (or the selection's box)
    if (adj.full) { const sb = app.selection.active ? alphaBounds(app.selection.mask) : null; bb = sb || { x: 0, y: 0, w: c.width, h: c.height }; }
    const x0 = Math.max(0, bb.x - pad), y0 = Math.max(0, bb.y - pad);
    bb = { x: x0, y: y0, w: Math.min(c.width, bb.x + bb.w + pad) - x0, h: Math.min(c.height, bb.y + bb.h + pad) - y0 };
    const ctx = c.getContext('2d');
    T.push({ c, ctx, bb, orig: ctx.getImageData(bb.x, bb.y, bb.w, bb.h), maskData: app.selection.active ? app.selection.mask.getContext('2d').getImageData(bb.x, bb.y, bb.w, bb.h).data : null });
  }
  if (!T.length) { toast(canvases.length > 1 ? 'Those layers are empty' : 'This layer is empty'); return; }
  const params = { ...Object.fromEntries(adj.params.map(([k, , , , def]) => [k, def])), ...(init.look ? { look: init.look } : {}) };
  let pending = false, done = false, busy = false, again = false, ticket = 0, applying = false;
  // Filters: the look is worked out once on a smaller copy and laid over the layer with the
  // strength as its opacity, so dragging Strength costs nothing; Apply does it at full size on
  // every core. (Working it all out at full size for each preview made filters lag badly.)
  const isLook = key === 'look';
  const lookPrep = isLook ? (async () => {
    for (const t of T) {
      const k = Math.min(1, Math.sqrt(0.9e6 / (t.bb.w * t.bb.h)));
      const pw = Math.max(1, Math.round(t.bb.w * k)), ph = Math.max(1, Math.round(t.bb.h * k));
      t.origC = makeCanvas(t.bb.w, t.bb.h); t.origC.getContext('2d').putImageData(t.orig, 0, 0);
      const sm = makeCanvas(pw, ph), sx = sm.getContext('2d', { willReadFrequently: true }); sx.drawImage(t.origC, 0, 0, pw, ph);
      // sizes in a look are relative to the picture, so the small copy looks like the full-size result
      const out = await parallelAdjust(key, { ...params, strength: 100 }, sx.getImageData(0, 0, pw, ph).data, pw, ph);
      sx.putImageData(new ImageData(out, pw, ph), 0, 0);
      const f = makeCanvas(t.bb.w, t.bb.h), fx = f.getContext('2d'); fx.drawImage(sm, 0, 0, t.bb.w, t.bb.h);
      if (t.maskData) { const mc = makeCanvas(t.bb.w, t.bb.h); mc.getContext('2d').drawImage(app.selection.mask, t.bb.x, t.bb.y, t.bb.w, t.bb.h, 0, 0, t.bb.w, t.bb.h); fx.globalCompositeOperation = 'destination-in'; fx.drawImage(mc, 0, 0); }
      t.filtC = f;
    }
  })() : null;
  const showLook = () => {
    if (done) return;
    for (const t of T) {
      if (!t.filtC) continue;
      const x = t.ctx; x.save();
      x.clearRect(t.bb.x, t.bb.y, t.bb.w, t.bb.h); x.drawImage(t.origC, t.bb.x, t.bb.y);
      x.globalCompositeOperation = 'source-atop'; x.globalAlpha = Math.max(0, Math.min(1, params.strength / 100)); x.drawImage(t.filtC, t.bb.x, t.bb.y);
      x.restore(); touch(t.c);
    }
    app.requestRender();
  };
  // runs on all worker cores in parallel bands; newest slider value wins
  const run = isLook ? () => { if (pending) return; pending = true; requestAnimationFrame(async () => { pending = false; await lookPrep; showLook(); }); } : () => {
    if (pending) return; pending = true;
    requestAnimationFrame(async () => {
      pending = false; if (done) return;
      if (busy) { again = true; return; }
      busy = true; const my = ++ticket;
      const outs = [];
      for (const t of T) outs.push(await parallelAdjust(key, { ...params, color: app.color }, t.orig.data, t.bb.w, t.bb.h));
      busy = false;
      if (done || my !== ticket) return;
      if (again) { again = false; run(); }
      T.forEach((t, i) => {
        const img = new ImageData(outs[i], t.bb.w, t.bb.h);
        if (t.maskData) {
          const o = t.orig.data, n = img.data, md = t.maskData;
          for (let k = 0; k < n.length; k += 4) { const m = md[k + 3] / 255; if (m >= 1) continue; for (let q = 0; q < 4; q++) n[k + q] = o[k + q] + (n[k + q] - o[k + q]) * m; }
        }
        t.ctx.putImageData(img, t.bb.x, t.bb.y);
        touch(t.c);
      });
      app.requestRender();
    });
  };
  const apply = async () => {
    if (done || applying) return; applying = true;
    // let the latest preview finish on the workers before committing it
    while (busy || pending || again) await new Promise((r) => setTimeout(r, 16));
    done = true;
    if (isLook) {
      // the real thing, at full size, split across all cores
      const slow = T.reduce((a, t) => a + t.bb.w * t.bb.h, 0) > 2e6;
      if (slow) toast('Applying the filter…', 1500);
      const outs = await Promise.all(T.map((t) => parallelAdjust(key, { ...params }, t.orig.data, t.bb.w, t.bb.h)));
      T.forEach((t, i) => {
        const img = new ImageData(outs[i], t.bb.w, t.bb.h);
        if (t.maskData) { const o = t.orig.data, n = img.data, md = t.maskData; for (let k = 0; k < n.length; k += 4) { const m = md[k + 3] / 255; if (m >= 1) continue; for (let q = 0; q < 4; q++) n[k + q] = o[k + q] + (n[k + q] - o[k + q]) * m; } }
        t.ctx.putImageData(img, t.bb.x, t.bb.y); touch(t.c); t.origC = t.filtC = null;
      });
      app.requestRender();
    }
    const after = T.map((t) => t.ctx.getImageData(t.bb.x, t.bb.y, t.bb.w, t.bb.h));
    const put = (imgs) => { T.forEach((t, i) => { t.ctx.putImageData(imgs[i], t.bb.x, t.bb.y); touch(t.c); }); app.requestRender(); };
    const before = T.map((t) => t.orig);
    app.history.push({ label: adj.name + (T.length > 1 ? ` (${T.length} layers)` : ''), bytes: T.reduce((a, t) => a + t.bb.w * t.bb.h * 8, 0), undo() { put(before); app.changed(); }, redo() { put(after); app.changed(); } });
    app.changed();
  };
  const cancel = () => { if (done) return; done = true; for (const t of T) { t.ctx.putImageData(t.orig, t.bb.x, t.bb.y); touch(t.c); } app.requestRender(); };
  const body = h('div');
  if (T.length > 1) body.append(h('p', { class: 'hint' }, `Applies to the ${T.length} layers picked in the Layers panel (each stays its own layer).`));
  for (const [k, label, min, max, def, step] of adj.params) body.append(field(label, { min, max, step, value: def, fmt: (v) => (step < 1 ? (+v).toFixed(2) : Math.round(v)), onInput: (v) => { params[k] = v; run(); } }));
  if (key === 'gradientMap') { params.stops = store.prefs.get('gmapStops', GRADIENT_PRESETS[0].stops); body.append(gradientEditor(params, run)); }
  if (key === 'lighting') body.prepend(lightPad(params, run));
  if (key === 'toneCurve') body.prepend(curveEditor(params, run, T[0] && T[0].orig.data));
  if (!adj.params.length) body.append(h('p', { class: 'hint' }, 'Preview shown on canvas.'));
  if (init.back) body.append(h('button', { class: 'small-btn', style: { marginTop: '8px' }, onclick: () => { cancel(); closePopover(); setTimeout(init.back, 0); } }, '‹ Other filters'));
  if (app.selection.active) body.append(h('p', { class: 'hint' }, 'Limited to the current selection.'));
  const head = [h('button', { class: 'small-btn', onclick: () => { cancel(); closePopover(); } }, 'Cancel'), h('button', { class: 'small-btn on', onclick: () => { apply(); closePopover(); } }, 'Apply')];
  setTimeout(() => {
    openPopover(anchor, { title: init.title || adj.name, body, head, width: 340, key: 'adj-' + key, sticky: true, onClose: () => apply(), onCancel: () => cancel() });
    run();
  }, 0);
}

// ───────── tools with context bars ─────────
const cbBtn = (label, fn, on = false, cls = '') => h('button', { class: 'cb-btn' + (on ? ' on' : '') + (cls ? ' ' + cls : ''), onclick: fn }, label);
const cbSep = () => h('span', { class: 'cb-sep' });

export function fillBar(app) {
  const s = app.settings;
  const rng = (label, min, max, step, key, fmt) => {
    const out = h('span', { class: 'cb-label' }, label + ' ' + fmt(s[key]));
    const r = h('input', { type: 'range', class: 'cb-range', min, max, step, value: String(s[key]) });
    r.oninput = () => { s[key] = parseFloat(r.value); out.textContent = label + ' ' + fmt(s[key]); app.applySettings(); };
    return [out, r];
  };
  const refSeg = ['layer', 'all', 'reference'].map((v) => cbBtn({ layer: 'This layer', all: 'All layers', reference: 'Reference' }[v], () => { s.fillRef = v; app.applySettings(); app.updateCtxBar(); }, s.fillRef === v));
  return [h('span', { class: 'cb-label' }, 'Reads'), ...refSeg, cbSep(), ...rng('Tolerance', 0, 1, 0.01, 'fillTolerance', pct), ...rng('Close gaps', 0, 16, 1, 'fillGap', (v) => v + 'px'), ...rng('Expand', 0, 8, 1, 'fillExpand', (v) => v + 'px')];
}

// Selection: Automatic (magic wand, drag sideways to change threshold), Freehand lasso
// (drag to draw, or tap to place polygon points — mix freely, tap the start dot to close),
// Rectangle, Ellipse. Modes: New / Add / Subtract / Intersect.
export function selectTool(app) {
  const selCmd = (label, fn) => {
    const s = app.selection, before = s.snapshot();
    fn();
    const after = s.snapshot();
    app.history.push({ label, bytes: s.w * s.h * 8, undo() { s.restore(before); app.selectionChanged(); app.updateCtxBar(); }, redo() { s.restore(after); app.selectionChanged(); app.updateCtxBar(); }, ser: async () => ({ k: 'sel' }) });
    app.selectionChanged(); app.updateCtxBar();
  };
  const saved = (app.savedSelections ||= []);
  const t = {
    // like Procreate: a new selection adds to the current one by default, so a stray tap or a
    // second lasso never wipes what is already selected (New / Subtract / Intersect are there too)
    mode: store.prefs.get('selMode', 'freehand'), op: store.prefs.get('selOp', 'add'), wandRef: 'layer', wandTol: 0.2,
    poly: null, // lasso in progress: [{x,y}]
    // leaving the tool closes an open lasso (like Procreate) instead of throwing it away
    exit() { if (this.poly && this.poly.length >= 3) this.closeLasso(); this.poly = null; this.drag = null; this.wand = null; },
    screenDist(a, b) { const p = app.docToScreen(a.x, a.y), q = app.docToScreen(b.x, b.y); return Math.hypot(p.x - q.x, p.y - q.y); },
    down(p) {
      this.p0 = p; this.p1 = p; this.moved = false;
      if (this.mode === 'auto') { this.startWand(p); return; }
      if (this.mode === 'freehand') {
        this.fresh = !this.poly;
        // each drag / tapped point is one undo step while the lasso is open
        this.stepStart = this.poly ? this.poly.length : 0;
        if (!this.poly) { this.poly = [{ x: p.x, y: p.y }]; this.steps = []; }
        this.segStart = this.poly.length;
        return;
      }
      this.drag = true;
    },
    move(p) {
      this.p1 = p;
      if (Math.hypot(p.sx - this.p0.sx, p.sy - this.p0.sy) > 6) this.moved = true;
      if (this.mode === 'auto') { this.updateWand(p); return; }
      if (this.mode === 'freehand' && this.moved) {
        const last = this.poly[this.poly.length - 1];
        if (this.screenDist(last, p) > 1.5) this.poly.push({ x: p.x, y: p.y });
      }
    },
    up(p) {
      if (this.mode === 'auto') { this.finishWand(); return; }
      if (this.mode === 'freehand') {
        const poly = this.poly;
        if (this.moved) {
          // like Procreate: lifting leaves the lasso open (dotted line back to the start) —
          // draw more, tap to add straight edges, tap the start dot (or Close) to finish.
          // Ending a drag on the start dot closes it right away.
          const nearStart = poly.length > 3 && this.screenDist(poly[0], p) < 28;
          if (nearStart) this.closeLasso();
          else if (this.fresh) app.showHud('Draw more or tap to add points · tap the start dot to close', 1800);
        } else {
          if (poly.length >= 3 && this.screenDist(poly[0], p) < 26) this.closeLasso();
          else if (!this.fresh) poly.push({ x: p.x, y: p.y });
          else app.showHud('Tap to add points · tap the first point to close', 1800);
        }
        if (this.poly && this.poly.length > this.stepStart) { (this.steps ||= []).push(this.stepStart); this.redoSteps = []; }
        app.updateCtxBar(); app.requestRender('view');
        return;
      }
      this.drag = false;
      if (!this.moved) { app.requestRender('view'); return; }
      const sh = this.shape();
      selCmd('Select', () => app.selection.apply(sh, this.op));
    },
    cancel() { this.drag = false; if (this.mode === 'freehand' && this.fresh) this.poly = null; this.wand = null; },
    // undo while the lasso is open: remove the last drag / point instead of the last stroke
    undoStep() {
      if (!this.poly) return false;
      const start = (this.steps || []).pop() ?? 0;
      // keep what was removed so redo can put it back
      (this.redoSteps ||= []).push({ start, pts: this.poly.slice(start) });
      this.poly.length = Math.max(0, start);
      if (this.poly.length === 0) { this.poly = null; this.steps = []; }
      app.showHud('Undo lasso', 600); app.updateCtxBar(); app.requestRender('view');
      return true;
    },
    redoStep() {
      const r = this.redoSteps && this.redoSteps.pop();
      if (!r) return false;
      if (!this.poly) { this.poly = []; this.steps = []; }
      if (r.start > 0) this.steps.push(r.start);
      this.poly.length = r.start; this.poly.push(...r.pts);
      app.showHud('Redo lasso', 600); app.updateCtxBar(); app.requestRender('view');
      return true;
    },
    closeLasso() {
      const pts = this.poly; this.poly = null; this.redoSteps = [];
      if (!pts || pts.length < 3) { app.updateCtxBar(); return; }
      selCmd('Lasso', () => app.selection.apply({ type: 'poly', pts }, this.op));
    },
    shape() {
      const a = this.p0, b = this.p1;
      if (this.mode === 'rect') return { type: 'rect', x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
      return { type: 'ellipse', cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, rx: Math.abs(b.x - a.x) / 2, ry: Math.abs(b.y - a.y) / 2 };
    },
    // ── automatic ──
    startWand(p) {
      const d = app.doc;
      let ref;
      if (this.wandRef === 'layer') {
        const tg = d.getTarget(false);
        if (tg && !tg.matrix) ref = tg.canvas;
      }
      if (!ref) ref = d.flatten({ bg: false });
      this.wand = { ref: ref.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, ref.width, ref.height), seed: p, tol: this.wandTol, mask: null, pending: false };
      this.computeWand();
    },
    updateWand(p) {
      const w = this.wand; if (!w) return;
      w.tol = clamp(this.wandTol + (p.sx - this.p0.sx) / 500, 0, 1);
      app.showHud('Threshold ' + Math.round(w.tol * 100) + '%  ·  slide left / right', 900);
      if (!w.pending) { w.pending = true; requestAnimationFrame(() => { w.pending = false; if (this.wand === w) this.computeWand(); }); }
    },
    async computeWandFinal(w) {
      const region = await wandRegionAsync(w.ref.data, w.ref.width, w.ref.height, w.seed.x, w.seed.y, w.tol);
      w.mask = regionToCanvas(region, w.ref.width, w.ref.height, null, null); w.lastTol = w.tol;
    },
    async computeWand() {
      const w = this.wand;
      const my = (w.ticket = (w.ticket || 0) + 1), tol = w.tol;
      w.busy = true;
      const region = await wandRegionAsync(w.ref.data, w.ref.width, w.ref.height, w.seed.x, w.seed.y, tol);
      w.busy = false;
      if (this.wand !== w && !w.finishing) return;
      if (my !== w.ticket) return;
      w.mask = regionToCanvas(region, w.ref.width, w.ref.height, null, null); w.lastTol = tol;
      const tint = makeCanvas(w.mask.width, w.mask.height), x = tint.getContext('2d');
      x.drawImage(w.mask, 0, 0); x.globalCompositeOperation = 'source-in'; x.fillStyle = 'rgba(61,139,255,0.45)'; x.fillRect(0, 0, tint.width, tint.height);
      w.tint = tint;
      app.requestRender('view');
    },
    async finishWand() {
      const w = this.wand; this.wand = null;
      if (!w) return;
      w.finishing = true;
      while (w.busy) await new Promise((r) => setTimeout(r, 16));
      if (Math.abs((w.lastTol ?? w.tol) - w.tol) > 1e-6 || !w.mask) await this.computeWandFinal(w);
      if (!w.mask) return;
      this.wandTol = w.tol;
      selCmd('Automatic select', () => app.selection.applyMask(w.mask, this.op));
    },
    overlay(ctx, px) {
      ctx.save();
      if (this.wand && this.wand.tint) ctx.drawImage(this.wand.tint, 0, 0);
      ctx.lineWidth = 1.6 * px; ctx.lineJoin = 'round';
      if (this.poly) {
        const pts = this.poly;
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); for (const q of pts) ctx.lineTo(q.x, q.y);
        const hover = app.hover && !this.moved ? app.hover : null;
        if (hover) ctx.lineTo(hover.x, hover.y);
        ctx.strokeStyle = '#fff'; ctx.setLineDash([]); ctx.lineWidth = 3 * px; ctx.stroke();
        ctx.strokeStyle = '#3d8bff'; ctx.lineWidth = 1.6 * px; ctx.setLineDash([6 * px, 4 * px]); ctx.stroke();
        // how it will close: a light dotted line from the last point back to the start
        if (pts.length > 1) {
          const last = hover || pts[pts.length - 1];
          ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(pts[0].x, pts[0].y);
          ctx.strokeStyle = 'rgba(61,139,255,0.55)'; ctx.lineWidth = 1.4 * px; ctx.setLineDash([2 * px, 5 * px]); ctx.stroke();
        }
        ctx.setLineDash([]);
        // start point: tap it to close
        ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, (pts.length >= 3 ? 11 : 7) * px, 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill(); ctx.strokeStyle = '#3d8bff'; ctx.lineWidth = 2.5 * px; ctx.stroke();
        for (const q of pts.length < 200 ? pts.slice(1) : []) { ctx.beginPath(); ctx.arc(q.x, q.y, 2.5 * px, 0, Math.PI * 2); ctx.fillStyle = '#3d8bff'; ctx.fill(); }
      } else if (this.drag && this.moved) {
        const sh = this.shape();
        ctx.strokeStyle = '#3d8bff'; ctx.setLineDash([6 * px, 4 * px]);
        ctx.beginPath();
        if (sh.type === 'rect') ctx.rect(sh.x, sh.y, sh.w, sh.h); else ctx.ellipse(sh.cx, sh.cy, sh.rx, sh.ry, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    },
    onDelete() { clearSelected(); },
    bar() {
      const S = app.selection, act = S.active;
      if (this.poly) {
        return [h('span', { class: 'cb-label' }, `Lasso · ${this.poly.length} point${this.poly.length === 1 ? '' : 's'} · tap the start dot to close`),
          cbBtn('Close ✓', () => this.closeLasso(), false, 'primary'),
          cbBtn('Undo', () => this.undoStep()),
          cbBtn('Cancel', () => { this.poly = null; app.updateCtxBar(); app.requestRender('view'); })];
      }
      const setMode = (v) => { t.mode = v; store.prefs.set('selMode', v); app.updateCtxBar(); };
      const items = [
        ...[['auto', 'Automatic'], ['freehand', 'Freehand'], ['rect', 'Rectangle'], ['ellipse', 'Ellipse']].map(([v, l]) => cbBtn(l, () => setMode(v), t.mode === v)),
        cbSep(),
        ...[['replace', 'New'], ['add', 'Add'], ['subtract', 'Subtract'], ['intersect', 'Intersect']].map(([v, l]) => cbBtn(l, () => { t.op = v; store.prefs.set('selOp', v); app.updateCtxBar(); }, t.op === v)),
      ];
      if (t.mode === 'auto') items.push(cbSep(), h('span', { class: 'cb-label' }, 'Reads'),
        cbBtn('Layer', () => { t.wandRef = 'layer'; app.updateCtxBar(); }, t.wandRef === 'layer'),
        cbBtn('All layers', () => { t.wandRef = 'all'; app.updateCtxBar(); }, t.wandRef === 'all'));
      items.push(cbSep(),
        cbBtn('All', () => selCmd('Select all', () => S.selectAll())),
        cbBtn('Invert', () => selCmd('Invert selection', () => S.invert())),
        act && cbBtn('Feather…', () => featherDialog()),
        act && cbBtn('Save', () => { saved.push(S.snapshot()); toast(`Selection saved (${saved.length})`); app.updateCtxBar(); }),
        saved.length && cbBtn(`Load (${saved.length})`, () => loadDialog()),
        act && cbBtn('Deselect', () => selCmd('Deselect', () => S.clear())),
        act && cbSep(),
        act && cbBtn('Copy & Paste', () => copyToLayer(false)),
        act && cbBtn('Cut & Paste', () => copyToLayer(true)),
        act && cbBtn('Color fill', () => fillSelected()),
        act && cbBtn('Clear', () => clearSelected()),
        act && cbBtn('Transform', () => app.setTool('transform')));
      return items.filter(Boolean);
    },
  };
  const featherDialog = () => {
    let r = 8;
    dialog({ title: 'Feather selection', body: field('Feather', { min: 1, max: 100, step: 1, value: r, fmt: (v) => v + ' px', onInput: (v) => (r = v) }),
      actions: [{ label: 'Cancel' }, { label: 'Apply', primary: true, onClick: () => selCmd('Feather', () => app.selection.feather(r)) }] });
  };
  const loadDialog = () => {
    dialog({ title: 'Load selection', body: '', actions: [
      ...saved.map((snap, i) => ({ label: 'Selection ' + (i + 1), onClick: () => selCmd('Load selection', () => app.selection.restore(snap)) })),
      { label: 'Clear saved', danger: true, onClick: () => { saved.length = 0; app.updateCtxBar(); } },
      { label: 'Cancel', primary: true },
    ] });
  };
  const curCanvas = () => { const tg = app.doc.getTarget(false); if (!tg) toast('Select a raster layer'); return tg && tg.canvas; };
  const clearSelected = () => {
    const c = curCanvas(); if (!c || !app.selection.active) return;
    withUndo(app.history, c, 'Clear selection', (x) => { x.save(); x.globalCompositeOperation = 'destination-out'; x.drawImage(app.selection.mask, 0, 0); x.restore(); }, () => app.requestRender());
    app.changed();
  };
  const fillSelected = () => {
    const c = curCanvas(); if (!c) return;
    const tmp = makeCanvas(c.width, c.height), tx = tmp.getContext('2d');
    tx.fillStyle = app.color; tx.fillRect(0, 0, c.width, c.height);
    tx.globalCompositeOperation = 'destination-in'; tx.drawImage(app.selection.mask, 0, 0);
    withUndo(app.history, c, 'Fill selection', (x) => x.drawImage(tmp, 0, 0), () => app.requestRender());
    app.changed();
  };
  const copyToLayer = (cut) => {
    const d = app.doc;
    if (d.mode === 'animate') { toast('Use Transform to move parts of a drawing in animation mode'); return; }
    const c = curCanvas(); if (!c || !app.canAddRaster()) return;
    const l = new Layer(d.width, d.height, { name: cut ? 'Cut' : 'Copy', panelMask: d.mode === 'webtoon' });
    const x = l.canvas.getContext('2d');
    x.drawImage(c, 0, 0); x.globalCompositeOperation = 'destination-in'; x.drawImage(app.selection.mask, 0, 0);
    if (cut) clearSelected();
    insertLayer(app, l);
    toast(cut ? 'Cut to a new layer' : 'Copied to a new layer');
  };
  return t;
}

export function transformTool(app) {
  const HANDLE = 24;
  const pref = (k, d) => store.prefs.get(k, d), setPref = (k, v) => store.prefs.set(k, v);
  const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y }), add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y }), mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const done = () => { t.commit(); app.setTool(app.prevTool && app.prevTool !== 'transform' ? app.prevTool : 'brush'); };
  // affine that scales by (kx, ky) along the shape's own axes e1/e2 around O
  const axisScale = (O, e1, e2, kx, ky) => {
    const B = new DOMMatrix([e1.x, e1.y, e2.x, e2.y, 0, 0]);
    if (Math.abs(e1.x * e2.y - e2.x * e1.y) < 1e-9) return new DOMMatrix();
    return new DOMMatrix().translate(O.x, O.y).multiply(B).scale(kx, ky).multiply(B.inverse()).translate(-O.x, -O.y);
  };
  const inBasis = (v, e1, e2) => { const den = e1.x * e2.y - e2.x * e1.y || 1e-9; return { a: (v.x * e2.y - e2.x * v.y) / den, b: (e1.x * v.y - v.x * e1.y) / den }; };
  const t = {
    get mode() { return pref('tf.mode', 'uniform'); },
    set mode(m) { setPref('tf.mode', m); },
    get snap() { return pref('tf.snap', true); },
    get fromCenter() { return pref('tf.center', false); },
    get snapPx() { return pref('tf.snapPx', 10); },
    guides: null,
    enter() {
      this.entered = true; app.timeline.stop();
      const tg = app.doc.getTarget(false);
      if (!tg) { toast('Select a raster layer to transform'); return; }
      snapshot(tg.canvas);
      app.transform = new FloatingTransform(tg, app.selection);
      if (this.mode === 'warp') { app.transform.toWarp(); app.transform.update(); }
      this.undoStack = [];
      app.requestRender(); app.updateCtxBar();
    },
    exit() { if (app.transform) this.commit(); this.entered = false; },
    toDoc(pt) { const T = app.transform; return T.target.matrix ? T.target.matrix.transformPoint(pt) : pt; },
    scr(pt) { const q = this.toDoc(pt); return app.docToScreen(q.x, q.y); },
    setMode(m) {
      this.mode = m;
      const T = app.transform;
      if (T && m === 'warp') { T.toWarp(); T.update(); app.requestRender(); }
      app.updateCtxBar(); app.requestRender();
    },
    handles() {
      const T = app.transform;
      if (this.mode === 'warp' && !T.warp) T.toWarp(); // warp mode always has its mesh
      const q = T.corners(), sc = q.map((p) => this.scr(p));
      const sides = [0, 1, 2, 3].map((i) => this.scr(mid(q[i], q[(i + 1) % 4])));
      const top = sides[0], cen = this.scr(T.center);
      const L = Math.hypot(top.x - cen.x, top.y - cen.y) || 1;
      const rot = { x: top.x + (top.x - cen.x) / L * 42, y: top.y + (top.y - cen.y) / L * 42 };
      const warp = T.warp ? T.warp.map((p) => this.scr(p)) : null;
      return { sc, sides, rot, cen, warp };
    },
    hit(p) {
      const T = app.transform, hd = this.handles(), m = this.mode, near = (c) => Math.hypot(p.sx - c.x, p.sy - c.y) < HANDLE;
      if (m === 'warp') {
        let best = -1, bd = HANDLE;
        hd.warp.forEach((c, i) => { const d = Math.hypot(p.sx - c.x, p.sy - c.y); if (d < bd) { bd = d; best = i; } });
        if (best >= 0) return { type: 'wpt', idx: best };
        return { type: this.inside(p) ? 'wfall' : 'move' };
      }
      if (near(hd.rot)) return { type: 'rotate' };
      for (let i = 0; i < 4; i++) if (near(hd.sc[i])) return { type: 'corner', idx: i };
      if (m !== 'uniform') for (let i = 0; i < 4; i++) if (near(hd.sides[i])) return { type: 'side', idx: i };
      return { type: 'move' };
    },
    inside(p) {
      const T = app.transform, pts = T.outline(16).map((q) => this.scr(q));
      let c = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const a = pts[i], b = pts[j];
        if ((a.y > p.sy) !== (b.y > p.sy) && p.sx < ((b.x - a.x) * (p.sy - a.y)) / (b.y - a.y) + a.x) c = !c;
      }
      return c;
    },
    down(p) {
      if (!app.transform) { this.enter(); if (!app.transform) return false; }
      const T = app.transform;
      this.drag = { ...this.hit(p), l0: T.target.toLocal(p.x, p.y), s0: T.state() };
    },
    move(p) {
      const T = app.transform, g = this.drag; if (!T || !g) return;
      const l = T.target.toLocal(p.x, p.y), dl = sub(l, g.l0), m = this.mode;
      T.setState(g.s0);
      this.guides = null;
      const q = T.corners().map((c) => ({ ...c })), C = T.center;
      const e1 = sub(q[1], q[0]), e2 = sub(q[3], q[0]);
      if (g.type === 'move') {
        let d = dl;
        if (this.snap) d = this.snapMove(T, d);
        T.affine(new DOMMatrix().translate(d.x, d.y));
      } else if (g.type === 'rotate') {
        let r = (Math.atan2(l.y - C.y, l.x - C.x) - Math.atan2(g.l0.y - C.y, g.l0.x - C.x)) * 180 / Math.PI;
        const base = Math.atan2(e1.y, e1.x) * 180 / Math.PI;
        if (this.snap) { const tot = base + r, sn = Math.round(tot / 15) * 15; if (Math.abs(tot - sn) < 3) r = sn - base; }
        T.affine(new DOMMatrix().translate(C.x, C.y).rotate(r).translate(-C.x, -C.y));
        app.showHud(Math.round((((base + r) % 360) + 360) % 360) + '°');
      } else if (g.type === 'corner') {
        const i = g.idx;
        if (m === 'distort') this.distortCorner(T, i, dl);
        else {
          const O = this.fromCenter ? C : q[(i + 2) % 4], v0 = sub(q[i], O), v = add(v0, dl);
          let kx, ky;
          if (m === 'uniform') { const k = (v.x * v0.x + v.y * v0.y) / ((v0.x * v0.x + v0.y * v0.y) || 1); kx = ky = k; }
          else { const b0 = inBasis(v0, e1, e2), b1 = inBasis(v, e1, e2); kx = Math.abs(b0.a) > 1e-6 ? b1.a / b0.a : 1; ky = Math.abs(b0.b) > 1e-6 ? b1.b / b0.b : 1; }
          T.affine(axisScale(O, e1, e2, kx, ky));
          this.sizeHud(T);
        }
      } else if (g.type === 'side') {
        const i = g.idx, sm = mid(q[i], q[(i + 1) % 4]);
        if (m === 'distort') { this.distortCorner(T, i, dl); this.distortCorner(T, (i + 1) % 4, dl); }
        else {
          const O = this.fromCenter ? C : mid(q[(i + 2) % 4], q[(i + 3) % 4]), v0 = sub(sm, O), v = add(v0, dl);
          const b0 = inBasis(v0, e1, e2), b1 = inBasis(v, e1, e2);
          const horiz = i === 1 || i === 3;
          const k = horiz ? (Math.abs(b0.a) > 1e-6 ? b1.a / b0.a : 1) : (Math.abs(b0.b) > 1e-6 ? b1.b / b0.b : 1);
          T.affine(axisScale(O, e1, e2, horiz ? k : 1, horiz ? 1 : k));
          this.sizeHud(T);
        }
      } else if (g.type === 'wpt') {
        T.warp[g.idx] = add(T.warp[g.idx], dl);
      } else if (g.type === 'wfall') {
        const cs = T.corners(), diag = Math.hypot(cs[2].x - cs[0].x, cs[2].y - cs[0].y) || 100, sg = diag * 0.28;
        T.warp = T.warp.map((w) => { const d2 = (w.x - g.l0.x) ** 2 + (w.y - g.l0.y) ** 2, k = Math.exp(-d2 / (2 * sg * sg)); return { x: w.x + dl.x * k, y: w.y + dl.y * k }; });
      }
      T.update(12); app.requestRender('active');
    },
    // move one corner; a warped shape follows with bilinear weights
    distortCorner(T, i, d) {
      if (!T.warp) { T.q[i] = add(T.q[i], d); return; }
      const cu = i === 1 || i === 2 ? 1 : 0, cv = i >= 2 ? 1 : 0;
      T.warp = T.warp.map((w, k) => { const u = (k % 4) / 3, v = Math.floor(k / 4) / 3, wt = (cu ? u : 1 - u) * (cv ? v : 1 - v); return { x: w.x + d.x * wt, y: w.y + d.y * wt }; });
    },
    sizeHud(T) {
      const q = T.corners(), b = T.bbox;
      const w = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y), hh = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y);
      app.showHud(`${Math.round(w)} × ${Math.round(hh)} px · ${Math.round((w / b.w) * 100)}%`);
    },
    // magnetic snapping of the shape's centre / edges to the canvas centre / edges
    snapMove(T, d) {
      const pts = T.outline(8).map((p) => this.toDoc(add(p, d))), D = app.doc, thr = this.snapPx / app.view.zoom;
      const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
      const bx = [Math.min(...xs), (Math.min(...xs) + Math.max(...xs)) / 2, Math.max(...xs)], by = [Math.min(...ys), (Math.min(...ys) + Math.max(...ys)) / 2, Math.max(...ys)];
      const best = (vals, targets) => { let o = null; for (const v of vals) for (const tg of targets) { const dd = tg - v; if (Math.abs(dd) < thr && (!o || Math.abs(dd) < Math.abs(o.d))) o = { d: dd, at: tg }; } return o; };
      const sx = best(bx, [0, D.width / 2, D.width]), sy = best(by, [0, D.height / 2, D.height]);
      this.guides = { x: sx ? sx.at : null, y: sy ? sy.at : null };
      return { x: d.x + (sx ? sx.d : 0), y: d.y + (sy ? sy.d : 0) };
    },
    up() {
      const T = app.transform;
      if (this.drag && T) { this.undoStack.push(this.drag.s0); if (this.undoStack.length > 50) this.undoStack.shift(); T.update(24); app.requestRender('active'); }
      this.drag = null; this.guides = null;
    },
    // a second finger landed (pinch / pan): only the drag that finger started is dropped, the
    // transform stays open
    abort() { const T = app.transform; if (T && this.drag) { T.setState(this.drag.s0); T.update(24); app.requestRender('active'); } this.drag = null; this.guides = null; },
    act(fn) { const T = app.transform; if (!T) return; this.undoStack.push(T.state()); fn(T); T.update(24); app.requestRender(); },
    stepBack() { const T = app.transform, s = this.undoStack && this.undoStack.pop(); if (!T || !s) return false; T.setState(s); T.update(24); app.requestRender(); return true; },
    commit() {
      const T = app.transform; if (!T) return;
      T.commit();
      app.transform = null;
      const cmd = pixelCmd(T.target.canvas, null, 'Transform', () => app.requestRender());
      if (cmd) app.history.push(cmd);
      if (app.selection.active) { app.selection.clear(); app.selectionChanged(); }
      app.changed();
    },
    cancel() {
      const T = app.transform; if (!T) return;
      T.cancel(); app.transform = null; app.requestRender();
      app.setTool(app.prevTool && app.prevTool !== 'transform' ? app.prevTool : 'brush');
    },
    overlay(ctx, px) {
      const T = app.transform; if (!T) return;
      ctx.save();
      ctx.lineWidth = 1.5 * px; ctx.strokeStyle = '#3d8bff';
      const out = T.outline(32).map((q) => this.toDoc(q));
      ctx.beginPath(); out.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y))); ctx.closePath(); ctx.stroke();
      if (T.warp && this.mode === 'warp') {
        // mesh lines through the patch
        const f = T.mapper(); ctx.lineWidth = 1 * px; ctx.strokeStyle = 'rgba(61,139,255,0.7)';
        for (let k = 1; k < 4; k++) for (const dir of [0, 1]) {
          ctx.beginPath();
          for (let s = 0; s <= 24; s++) { const q = this.toDoc(dir ? f(k / 4, s / 24) : f(s / 24, k / 4)); s ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y); }
          ctx.stroke();
        }
      }
      if (this.guides) {
        const D = app.doc; ctx.strokeStyle = '#ff9f1a'; ctx.lineWidth = 1 * px; ctx.setLineDash([6 * px, 4 * px]);
        if (this.guides.x != null) { ctx.beginPath(); ctx.moveTo(this.guides.x, 0); ctx.lineTo(this.guides.x, D.height); ctx.stroke(); }
        if (this.guides.y != null) { ctx.beginPath(); ctx.moveTo(0, this.guides.y); ctx.lineTo(D.width, this.guides.y); ctx.stroke(); }
      }
      ctx.restore();
    },
    overlayScreen(ctx) {
      if (!app.transform) return;
      const hd = this.handles(), m = this.mode;
      ctx.save();
      ctx.strokeStyle = '#3d8bff'; ctx.lineWidth = 1.5;
      const dot = (c, r, fill) => { ctx.beginPath(); ctx.arc(c.x, c.y, r, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill(); ctx.strokeStyle = '#3d8bff'; ctx.stroke(); };
      if (m === 'warp') { hd.warp.forEach((c, i) => dot(c, [0, 3, 12, 15].includes(i) ? 8 : 6, '#fff')); ctx.restore(); return; }
      ctx.beginPath(); ctx.moveTo(hd.sides[0].x, hd.sides[0].y); ctx.lineTo(hd.rot.x, hd.rot.y); ctx.stroke();
      for (const c of hd.sc) dot(c, 8, m === 'distort' ? '#ffe9a8' : '#fff');
      if (m !== 'uniform') for (const c of hd.sides) { ctx.beginPath(); ctx.roundRect ? ctx.roundRect(c.x - 6, c.y - 6, 12, 12, 3) : ctx.rect(c.x - 6, c.y - 6, 12, 12); ctx.fillStyle = '#fff'; ctx.fill(); ctx.stroke(); }
      dot(hd.rot, 9, '#3d8bff');
      ctx.restore();
    },
    // bounds of the shape in layer space
    bounds(T) { const o = T.outline(12), xs = o.map((p) => p.x), ys = o.map((p) => p.y); return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }; },
    fit(cover) {
      this.act((T) => {
        const d = app.doc, b = this.bounds(T), w = b.x1 - b.x0, hh = b.y1 - b.y0;
        const k = (cover ? Math.max : Math.min)(d.width / w, d.height / hh);
        const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
        T.affine(new DOMMatrix().translate(d.width / 2, d.height / 2).scale(k).translate(-cx, -cy));
      });
    },
    rotateBy(deg) { this.act((T) => { const C = T.center; T.affine(new DOMMatrix().translate(C.x, C.y).rotate(deg).translate(-C.x, -C.y)); }); },
    flip(hz) { this.act((T) => { const C = T.center; T.affine(new DOMMatrix().translate(C.x, C.y).scale(hz ? -1 : 1, hz ? 1 : -1).translate(-C.x, -C.y)); }); },
    more(anchor) {
      const T = app.transform;
      const body = h('div', { class: 'tf-more' },
        switchRow('Magnetic snapping (canvas centre & edges, 15° angles)', this.snap, (v) => { setPref('tf.snap', v); app.updateCtxBar(); }),
        field('Snapping distance', { min: 2, max: 40, step: 1, value: this.snapPx, fmt: (v) => v + ' px', onInput: (v) => setPref('tf.snapPx', v) }),
        switchRow('Scale from the centre (instead of the opposite corner)', this.fromCenter, (v) => setPref('tf.center', v)),
        h('div', { class: 'tf-grid' },
          cbBtn('↺ 90°', () => this.rotateBy(-90)), cbBtn('↻ 90°', () => this.rotateBy(90)),
          cbBtn('↺ 45°', () => this.rotateBy(-45)), cbBtn('180°', () => this.rotateBy(180)),
          cbBtn('Fill canvas', () => this.fit(true)), cbBtn('Centre', () => this.act((T2) => { const b = this.bounds(T2), d = app.doc; T2.affine(new DOMMatrix().translate(d.width / 2 - (b.x0 + b.x1) / 2, d.height / 2 - (b.y0 + b.y1) / 2)); })),
          cbBtn('Actual size', () => this.act((T2) => { const q = T2.corners(), b = T2.bbox, e1 = sub(q[1], q[0]), e2 = sub(q[3], q[0]); const kx = b.w / (Math.hypot(e1.x, e1.y) || 1), ky = b.h / (Math.hypot(e2.x, e2.y) || 1); T2.affine(axisScale(T2.center, e1, e2, kx, ky)); })),
          cbBtn('Straighten', () => this.act((T2) => { const q = T2.corners(), a = Math.atan2(q[1].y - q[0].y, q[1].x - q[0].x) * 180 / Math.PI, C = T2.center; T2.affine(new DOMMatrix().translate(C.x, C.y).rotate(-a).translate(-C.x, -C.y)); })),
          cbBtn('Undo step', () => { if (!this.stepBack()) toast('Nothing to undo in this transform'); }),
          cbBtn('Flatten warp', () => { this.act((T2) => { if (T2.warp) { const q = T2.corners().map((p) => ({ ...p })); T2.warp = null; T2.q = q; } else toast('No warp to remove'); }); if (this.mode === 'warp') this.setMode('distort'); }),
        ));
      openPopover(anchor, { title: 'Transform options', body, width: 330, key: 'tf-more' });
      return T;
    },
    bar() {
      const m = this.mode;
      const moreBtn = cbBtn('More…', (e) => this.more(e.currentTarget));
      // Done / Cancel first: they must never end up off the edge of a narrow screen
      return [
        cbBtn('Done', done, false, 'primary'), cbBtn('Cancel', () => t.cancel()), cbSep(),
        cbBtn('Freeform', () => this.setMode('freeform'), m === 'freeform'),
        cbBtn('Uniform', () => this.setMode('uniform'), m === 'uniform'),
        cbBtn('Distort', () => this.setMode('distort'), m === 'distort'),
        cbBtn('Warp', () => this.setMode('warp'), m === 'warp'), cbSep(),
        cbBtn('Snapping', () => { setPref('tf.snap', !this.snap); app.updateCtxBar(); }, this.snap),
        cbBtn('Flip H', () => this.flip(true)), cbBtn('Flip V', () => this.flip(false)),
        cbBtn('Rotate 45°', () => this.rotateBy(45)),
        cbBtn('Fit to canvas', () => this.fit(false)),
        cbBtn(app.transform && !app.transform.smooth ? 'Nearest' : 'Bilinear', () => this.act((T) => { T.smooth = !T.smooth; app.updateCtxBar(); }), !!(app.transform && app.transform.smooth)),
        cbBtn('Reset', () => this.act((T) => { T.reset(); if (this.mode === 'warp') { T.toWarp(); T.update(); } })),
        moreBtn,
      ];
    },
  };
  return t;
}

// Animation: drag the active track; with Perform armed + playing, motion is recorded live.
export function moveTool(app) {
  const t = {
    down(p) {
      const tr = app.doc.activeItem;
      if (!tr || tr.type !== 'track') return false;
      this.track = tr; this.p0 = p; this.last = p;
      this.t0 = { ...tr.transformAt(app.doc.playhead) };
      this.before = JSON.stringify(tr.keys);
      this.dragging = true;
      this.apply();
    },
    apply() {
      const f = app.doc.playhead, tr = this.track;
      tr.setKey(f, { ...tr.transformAt(f), x: this.t0.x + this.last.x - this.p0.x, y: this.t0.y + this.last.y - this.p0.y });
      app.requestRender('active');
    },
    tick() { if (this.dragging) this.apply(); },
    move(p) { this.last = p; this.apply(); },
    up() {
      this.dragging = false;
      const tr = this.track, before = this.before, after = JSON.stringify(tr.keys);
      if (before !== after) app.history.push({ label: 'Motion', undo() { tr.keys = JSON.parse(before); app.changed(); }, redo() { tr.keys = JSON.parse(after); app.changed(); } });
      app.changed(); app.updateCtxBar();
    },
    cancel() { this.dragging = false; },
    bar() {
      const tr = app.doc.activeItem;
      if (!tr || tr.type !== 'track') return [h('span', { class: 'cb-label' }, 'Select a track')];
      const f = app.doc.playhead, cur = tr.transformAt(f);
      const setKey = (patch) => {
        const before = JSON.stringify(tr.keys);
        tr.setKey(f, { ...tr.transformAt(f), ...patch });
        const after = JSON.stringify(tr.keys);
        app.history.push({ label: 'Key', undo() { tr.keys = JSON.parse(before); app.changed(); }, redo() { tr.keys = JSON.parse(after); app.changed(); } });
        app.changed();
      };
      const rng = (label, min, max, step, key, fmt) => {
        const out = h('span', { class: 'cb-label' }, label + ' ' + fmt(cur[key]));
        const r = h('input', { type: 'range', class: 'cb-range', min, max, step, value: String(cur[key]) });
        r.oninput = () => { tr.setKey(f, { ...tr.transformAt(f), [key]: parseFloat(r.value) }); out.textContent = label + ' ' + fmt(parseFloat(r.value)); app.requestRender(); };
        r.onchange = () => app.changed();
        return [out, r];
      };
      const key = tr.keys.find((k) => k.f === f);
      return [
        h('span', { class: 'cb-label' }, 'Drag canvas to move'), cbBtn('● Perform', () => { app.timeline.toggleRecord(); app.updateCtxBar(); }, app.timeline.recording),
        ...rng('Scale', 0.1, 4, 0.01, 's', (v) => Math.round(v * 100) + '%'),
        ...rng('Rotate', -360, 360, 1, 'r', (v) => Math.round(v) + '°'),
        ...rng('Opacity', 0, 1, 0.01, 'o', pct), cbSep(),
        ...['smooth', 'linear', 'hold'].map((e) => cbBtn(e[0].toUpperCase() + e.slice(1), () => setKey({ ease: e }), key && key.ease === e)),
        cbSep(),
        cbBtn('◆ Key', () => setKey({})),
        key && cbBtn('Delete key', () => { const before = JSON.stringify(tr.keys); tr.keys = tr.keys.filter((k) => k.f !== f); const after = JSON.stringify(tr.keys); app.history.push({ label: 'Delete key', undo() { tr.keys = JSON.parse(before); app.changed(); }, redo() { tr.keys = JSON.parse(after); app.changed(); } }); app.changed(); app.updateCtxBar(); }),
        cbBtn('Clear motion', () => { const before = JSON.stringify(tr.keys); tr.keys = []; app.history.push({ label: 'Clear motion', undo() { tr.keys = JSON.parse(before); app.changed(); }, redo() { tr.keys = []; app.changed(); } }); app.changed(); app.updateCtxBar(); }),
      ].filter(Boolean);
    },
  };
  return t;
}

// ───────── gallery ─────────
let thumbURLs = [];
// ───────── gallery folders (Procreate-style stacks) ─────────
// Folders live in prefs; each canvas's gallery entry (meta) records its folder id.
const getFolders = () => store.prefs.get('folders', []);
const setFolders = (f) => store.prefs.set('folders', f);
async function newFolder(name) {
  const f = { id: 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: name || 'Folder', created: Date.now(), mode: galTab() };
  setFolders([...getFolders(), f]);
  return f;
}
// The folder every Inkwell Learning canvas goes into (created on first use, found again even if renamed)
export const LEARNING_FOLDER = 'Inkwell Learning drafts';
export async function learningFolderId() {
  const fs = getFolders();
  const f = fs.find((x) => x.learning) || fs.find((x) => x.name === LEARNING_FOLDER);
  if (f) { if (!f.learning) setFolders(fs.map((x) => (x.id === f.id ? { ...x, learning: true } : x))); return f.id; }
  const n = await newFolder(LEARNING_FOLDER);
  setFolders(getFolders().map((x) => (x.id === n.id ? { ...x, learning: true } : x)));
  return n.id;
}
// once: move canvases made by Learning before this folder existed (recognised by their names)
export async function moveLearningDrafts(names) {
  if (store.prefs.get('mig.learnDrafts', false)) return 0;
  const metas = await store.listDocs().catch(() => []);
  const mine = metas.filter((m) => !m.folder && names.has(m.name));
  if (mine.length) { const id = await learningFolderId(); for (const m of mine) { m.folder = id; await store.saveMeta(m); } }
  store.prefs.set('mig.learnDrafts', true);
  return mine.length;
}
async function moveToFolder(app, m, folderId) {
  m.folder = folderId || null;
  await store.saveMeta(m);
  if (app.doc && app.doc.id === m.id) app.doc.folder = m.folder;
}

// gallery tabs: Illustrate / Animate / Webtoon each list only their own canvases and folders
export const galTab = () => store.prefs.get('galTab', 'paint');
export function setGalTab(app, mode) {
  if (galTab() === mode) { newDocDialog(app, mode); return; } // tapping the open tab again: new canvas of that kind
  store.prefs.set('galTab', mode); app.currentFolder = null; renderGallery(app);
}
export async function renderGallery(app) {
  const grid = $('#gal-grid'), crumb = $('#gal-crumb');
  const tab = galTab();
  // free the previous render's thumbnails once the new ones have had time to load
  const old = thumbURLs; setTimeout(() => old.forEach((u) => URL.revokeObjectURL(u)), 3000);
  thumbURLs = [];
  let all = [];
  try { all = await store.listDocs(); } catch (e) { console.warn(e); }
  all.sort((a, b) => b.updated - a.updated);
  // the tabs show how many canvases each mode has; the grid only this tab's
  const counts = { paint: 0, animate: 0, webtoon: 0 };
  const learnIds = new Set(getFolders().filter((f) => f.learning).map((f) => f.id));
  for (const m of all) if (!learnIds.has(m.folder)) counts[m.mode || 'paint'] = (counts[m.mode || 'paint'] || 0) + 1;
  for (const c of document.querySelectorAll('.mode-card')) {
    const on = c.dataset.mode === tab;
    c.classList.toggle('on', on); c.setAttribute('aria-selected', on);
    const n = counts[c.dataset.mode] || 0, cnt = c.querySelector('.mc-count');
    if (cnt) cnt.textContent = n === 1 ? '1 canvas' : `${n} canvases`;
  }
  const metas = all.filter((m) => (m.mode || 'paint') === tab);
  const fmode = (f) => f.mode || (all.find((m) => m.folder === f.id) || {}).mode || 'paint';
  let folders = getFolders().filter((f) => fmode(f) === tab);
  const known = new Set(folders.map((f) => f.id));
  const allKnown = new Set(getFolders().map((f) => f.id));
  for (const m of metas) if (m.folder && !allKnown.has(m.folder)) m.folder = null; // folder was deleted
  if (app.currentFolder && !known.has(app.currentFolder)) app.currentFolder = null;
  const cur = folders.find((f) => f.id === app.currentFolder) || null;
  grid.innerHTML = '';
  const thumbURL = (m) => { if (!m.thumb) return ''; const u = URL.createObjectURL(m.thumb); thumbURLs.push(u); return u; };

  // breadcrumb inside a folder (also a drop target to move artwork back out)
  crumb.hidden = !cur;
  crumb.innerHTML = '';
  if (cur) {
    const back = h('button', { class: 'crumb-back', onclick: () => { app.currentFolder = null; renderGallery(app); } }, '‹ Gallery');
    back.dataset.drop = 'root';
    crumb.append(back, h('span', { class: 'crumb-sep' }, '/'), h('b', {}, cur.name),
      h('button', { class: 'pill', onclick: () => folderMenu(app, cur) }, '⋯'));
  }

  const docs = metas.filter((m) => (m.folder || null) === (cur ? cur.id : null));
  if (!cur) {
    for (const f of folders.filter((x) => !x.learning)) {
      const inside = metas.filter((m) => m.folder === f.id);
      const stack = h('button', { class: 'gal-thumb gal-stack', onclick: () => { app.currentFolder = f.id; renderGallery(app); } });
      inside.slice(0, 3).reverse().forEach((m, i, arr) => {
        const u = thumbURL(m);
        stack.append(h('span', { class: 'stack-page', style: { backgroundImage: u ? `url(${u})` : '', transform: `rotate(${(arr.length - 1 - i) * -4}deg) translate(${(arr.length - 1 - i) * -6}px, ${(arr.length - 1 - i) * 3}px)` } }));
      });
      if (!inside.length) stack.append(h('span', { class: 'stack-empty', html: ICONS.folder }));
      const card = h('div', { class: 'gal-card folder' }, stack,
        h('button', { class: 'gal-more', onclick: () => folderMenu(app, f) }, '⋯'),
        h('div', { class: 'gal-meta' }, h('b', {}, f.name), h('span', { class: 'badge' }, `${inside.length}`)),
        h('small', { class: 'hint' }, inside.length === 1 ? '1 artwork' : `${inside.length} artworks`));
      card.dataset.drop = 'folder:' + f.id;
      grid.append(card);
    }
  }
  if (!docs.length && !(!cur && folders.length)) {
    const what = { paint: 'illustrations', animate: 'animations', webtoon: 'webtoons' }[tab];
    grid.append(h('div', { class: 'gal-empty' }, cur ? 'This folder is empty — drag artwork onto it, or tap ＋ New to create one here.' : `No ${what} yet — tap ＋ New to start one.`));
  }
  for (const m of docs) {
    const url = thumbURL(m);
    const thumb = h('button', { class: 'gal-thumb', style: { backgroundImage: url ? `url(${url})` : '', width: '100%', display: 'block' } });
    const card = h('div', { class: 'gal-card' }, thumb,
      h('button', { class: 'gal-more', onclick: () => galleryMenu(app, m) }, '⋯'),
      h('div', { class: 'gal-meta' }, h('b', {}, m.name), h('span', { class: 'badge ' + m.mode }, { paint: 'Illustration', animate: 'Animation', webtoon: 'Webtoon' }[m.mode] || m.mode)),
      h('small', { class: 'hint' }, `${m.width}×${m.height} · ${new Date(m.updated).toLocaleDateString()}`));
    card.dataset.drop = 'doc:' + m.id;
    if (app.galSel) { card.classList.add('selecting'); card.classList.toggle('picked', app.galSel.has(m.id)); card.append(h('span', { class: 'gal-check' })); }
    bindGalleryDrag(app, card, thumb, m, metas);
    grid.append(card);
  }
}

// ── Select several canvases and send them ── (each one as it looks on the canvas: its visible
// layers flattened, the frame on screen for animations)
export function toggleGallerySelect(app, on = !app.galSel) {
  app.galSel = on ? new Set() : null;
  const b = $('#gal-select'); if (b) { b.textContent = on ? 'Done' : 'Select'; b.classList.toggle('primary', on); }
  selBar(app); renderGallery(app);
}
function pickInGallery(app, m, card) {
  const S = app.galSel; if (S.has(m.id)) S.delete(m.id); else S.add(m.id);
  card.classList.toggle('picked', S.has(m.id)); selBar(app);
}
function selBar(app) {
  let bar = document.getElementById('gal-selbar');
  if (!app.galSel) { if (bar) bar.remove(); return; }
  if (!bar) { bar = h('div', { id: 'gal-selbar', class: 'glass' }); $('#gallery').append(bar); }
  const n = app.galSel.size;
  bar.innerHTML = '';
  bar.append(h('span', { class: 'gs-count' }, n ? (n === 1 ? '1 canvas selected' : n + ' canvases selected') : 'Tap canvases to select them'),
    h('button', { class: 'pill', onclick: async () => { const docs = (await store.listDocs()).filter((m) => (m.mode || 'paint') === galTab() && (m.folder || null) === (app.currentFolder || null)); const all = docs.every((m) => app.galSel.has(m.id)); app.galSel = new Set(all ? [] : docs.map((m) => m.id)); selBar(app); renderGallery(app); } }, 'All'),
    h('button', { class: 'pill primary', disabled: !n, onclick: () => sendDialog(app, [...app.galSel]) }, 'Send…'),
    h('button', { class: 'pill', onclick: () => toggleGallerySelect(app, false) }, 'Cancel'));
}
function sendDialog(app, ids) {
  const fmt = (label, sub, k) => ({ label: label + (sub ? ' — ' + sub : ''), onClick: () => { setTimeout(() => sendCanvases(app, ids, k), 30); } });
  dialog({ title: ids.length === 1 ? 'Send 1 canvas' : `Send ${ids.length} canvases`, body: h('p', { class: 'hint' }, 'Each canvas is sent as it looks: its visible layers, merged.'),
    actions: [fmt('PNG', 'one image each', 'png'), fmt('JPEG', 'one image each', 'jpeg'), fmt('PDF', 'one file, a page each', 'pdf1'), fmt('PDF', 'one file each', 'pdf'), fmt('Inkwell', 'the projects, with layers', 'inkwell'), { label: 'Cancel', primary: true }] });
}
async function sendCanvases(app, ids, kind) {
  const metas = await store.listDocs(), list = [], pages = [], used = new Set();
  const uniq = (base, ext) => { let n = base + ext, i = 2; while (used.has(n)) n = `${base} (${i++})${ext}`; used.add(n); return n; };
  let i = 0;
  try {
    for (const id of ids) {
      const m = metas.find((x) => x.id === id); if (!m) continue;
      toast(`Preparing ${++i} of ${ids.length}…`, 60000);
      await new Promise((r) => setTimeout(r, 20));
      const data = await store.loadDoc(id); if (!data) continue;
      const doc = await Doc.deserialize(data), base = safeName(doc.name || m.name);
      if (kind === 'inkwell') { list.push({ blob: await doc.toFile(), name: uniq(base, '.inkwell') }); continue; }
      const opaque = kind !== 'png';
      const c = doc.flatten({ bg: opaque ? true : doc.bgVisible, frame: doc.playhead });
      if (opaque && !doc.bgVisible) { const x = c.getContext('2d'); x.globalCompositeOperation = 'destination-over'; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); }
      if (kind === 'png' || kind === 'jpeg') list.push({ blob: await canvasToBlob(c, 'image/' + kind, 0.92), name: uniq(base, kind === 'png' ? '.png' : '.jpg') });
      else if (kind === 'pdf') list.push({ blob: await X.writePDF([c]), name: uniq(base, '.pdf') });
      else pages.push(c);
    }
    if (kind === 'pdf1' && pages.length) list.push({ blob: await X.writePDF(pages), name: pages.length === 1 ? uniq('Inkwell', '.pdf') : `Inkwell (${pages.length} canvases).pdf` });
    if (!list.length) { toast('Nothing to send'); return; }
    toast('Ready to share', 1500);
    await downloadMany(list, 'Inkwell (' + list.length + ' canvases).zip');
  } catch (e) { console.error(e); toast('Couldn’t send: ' + (e && e.message || e), 5000); }
}

// tap = open · hold & drag = move onto a folder, onto another artwork (new folder) or onto "‹ Gallery"
function bindGalleryDrag(app, card, thumb, m, metas) {
  thumb.addEventListener('pointerdown', (e) => {
    const st = { x: e.clientX, y: e.clientY, lifted: false, cancelled: false };
    let ghost = null, over = null;
    st.timer = setTimeout(() => {
      if (st.cancelled) return;
      st.lifted = true;
      const r = card.getBoundingClientRect();
      ghost = card.cloneNode(true); ghost.classList.add('gal-ghost');
      Object.assign(ghost.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px' });
      document.body.append(ghost); card.classList.add('dragging');
      st.dx = e.clientX - r.left; st.dy = e.clientY - r.top;
      navigator.vibrate && navigator.vibrate(8);
    }, e.pointerType === 'mouse' ? 160 : 260);
    const move = (ev) => {
      if (!st.lifted) { if (Math.hypot(ev.clientX - st.x, ev.clientY - st.y) > 8) { st.cancelled = true; clearTimeout(st.timer); } return; }
      ev.preventDefault();
      ghost.style.left = ev.clientX - st.dx + 'px'; ghost.style.top = ev.clientY - st.dy + 'px';
      ghost.hidden = true;
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      ghost.hidden = false;
      const t = el && el.closest('[data-drop]');
      if (over && over !== t) over.classList.remove('drop-over');
      over = t && t !== card ? t : null;
      if (over) over.classList.add('drop-over');
    };
    const block = (ev) => { if (st.lifted) ev.preventDefault(); };
    const up = async () => {
      clearTimeout(st.timer);
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      document.removeEventListener('touchmove', block);
      if (!st.lifted) { if (!st.cancelled) { if (app.galSel) pickInGallery(app, m, card); else openSaved(app, m); } return; }
      ghost.remove(); card.classList.remove('dragging');
      if (!over) return;
      over.classList.remove('drop-over');
      const [kind, id] = over.dataset.drop.split(':');
      if (kind === 'root') await moveToFolder(app, m, null);
      else if (kind === 'folder') await moveToFolder(app, m, id);
      else if (kind === 'doc') {
        const other = metas.find((x) => x.id === id);
        const name = await promptDialog('New folder name', 'Folder');
        if (name == null) return;
        const f = await newFolder(name);
        await moveToFolder(app, m, f.id); if (other) await moveToFolder(app, other, f.id);
        toast(`Created "${f.name}"`);
      }
      renderGallery(app);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
    document.addEventListener('touchmove', block, { passive: false });
  });
}

export async function createFolderFlow(app) {
  const name = await promptDialog('New folder', 'Folder');
  if (name == null) return;
  await newFolder(name.trim() || 'Folder');
  renderGallery(app);
}

function folderMenu(app, f) {
  dialog({
    title: f.name, body: '',
    actions: [
      { label: 'Rename', onClick: async () => { const n = await promptDialog('Rename folder', f.name); if (!n) return; setFolders(getFolders().map((x) => (x.id === f.id ? { ...x, name: n } : x))); renderGallery(app); } },
      { label: 'Delete folder', danger: true, onClick: async () => {
        if (!(await confirmDialog(`Delete the folder "${f.name}"? Its artwork moves back to the Gallery.`, 'Delete folder', true))) return;
        for (const m of (await store.listDocs()).filter((x) => x.folder === f.id)) await moveToFolder(app, m, null);
        setFolders(getFolders().filter((x) => x.id !== f.id));
        if (app.currentFolder === f.id) app.currentFolder = null;
        renderGallery(app);
      } },
      { label: 'Close', primary: true },
    ],
  });
}

function moveDialog(app, m, after = () => renderGallery(app)) {
  const folders = getFolders();
  dialog({
    title: `Move "${m.name}"`, body: '',
    actions: [
      ...folders.filter((f) => f.id !== m.folder).map((f) => ({ label: '📁 ' + f.name, onClick: async () => { await moveToFolder(app, m, f.id); after(); } })),
      m.folder && { label: 'Gallery (no folder)', onClick: async () => { await moveToFolder(app, m, null); after(); } },
      { label: '＋ New folder…', onClick: async () => { const n = await promptDialog('New folder', 'Folder'); if (n == null) return; const f = await newFolder(n.trim() || 'Folder'); await moveToFolder(app, m, f.id); after(); } },
      { label: 'Cancel', primary: true },
    ].filter(Boolean),
  });
}

// Some layer images couldn't be read (iPad storage bug in earlier versions). Put the newest picture
// we still have (the last time-lapse frame, else the gallery thumbnail) on a Multiply layer on top so
// the work isn't lost.
async function recoverInto(doc, m) {
  const tryImg = async (blob) => { if (!blob) return null; const u = URL.createObjectURL(blob); try { return await loadImage(u); } catch { return null; } finally { setTimeout(() => URL.revokeObjectURL(u), 1000); } };
  let img = null, from = '';
  const tl = doc.timelapse;
  if (tl && tl.count) {
    for (let n = tl.count - 1; n >= Math.max(0, tl.count - 6) && !img; n--) {
      const rec = await store.getTimelapse(doc.id + ':' + Math.floor(n / 40)).catch(() => null);
      img = await tryImg(rec && rec.frames[n % 40]);
    }
    if (img) from = 'time-lapse';
  }
  if (!img && m.thumb) { img = await tryImg(m.thumb); if (img) from = 'gallery preview'; }
  const names = doc.unreadable.join(', ');
  if (!img) return `Couldn’t read: ${names}. Those layers open empty.`;
  const l = new Layer(doc.width, doc.height, { name: `Recovered (${from})`, blend: 'multiply' });
  const x = l.canvas.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, doc.width, doc.height);
  touch(l.canvas);
  doc.layers.push(l);
  const ix = doc.items.indexOf(l); if (ix >= 0) doc.active = ix;
  return `Couldn’t read: ${names}. The last picture from the ${from} was added as the layer “Recovered” (Multiply) so you can keep working or trace over it.`;
}

// Copy a canvas. Fast path: copy the stored record. If that fails (images saved by older versions
// can be unreadable as-is on iPad), decode the drawing layer by layer and save it fresh.
async function duplicateDoc(app, m) {
  toast('Duplicating…', 8000);
  const id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name = m.name + ' copy';
  const meta = { ...m, id, name, updated: Date.now(), created: Date.now() };
  try {
    const data = await store.loadDoc(m.id);
    if (!data) throw new Error('Canvas not found');
    try {
      await store.saveDoc({ ...data, id, name, timelapse: data.timelapse ? { ...data.timelapse, count: 0 } : null }, meta);
    } catch (e) {
      console.warn('fast duplicate failed, re-encoding', e);
      const doc = await Doc.deserialize(data);
      doc.id = id; doc.name = name; doc.timelapse = doc.timelapse ? { ...doc.timelapse, count: 0 } : null;
      const out = await doc.serialize(); out.id = id; out.name = name;
      let thumb = null; try { thumb = m.thumb ? new Blob([await m.thumb.arrayBuffer()], { type: m.thumb.type }) : null; } catch { /* no preview */ }
      await store.saveDoc(out, { ...meta, thumb });
    }
    toast('Duplicated as “' + name + '”', 2000);
  } catch (e) { console.error(e); toast('Couldn’t duplicate: ' + (e && e.message || e)); }
  renderGallery(app);
}

async function openSaved(app, m) {
  toast('Opening…', 6000);
  try {
    // a save still finishing in the background must land first, or we'd open the older copy
    if (app.saving && app.savePromise) await Promise.race([app.savePromise.catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);
    const data = await store.loadDoc(m.id);
    if (!data) { toast('Document not found'); return; }
    const doc = await Doc.deserialize(data);
    doc.folder = m.folder || null;
    const lost = doc.unreadable && doc.unreadable.length ? await recoverInto(doc, m) : null;
    await app.openDoc(doc);
    $('#toast').hidden = true;
    if (lost) { app.dirtySave = true; toast(lost, 9000); }
  } catch (e) { console.error(e); toast('Could not open: ' + e.message); }
}

// `after` refreshes whichever screen shows the canvas (the Gallery, or Learning › My drafts)
function galleryMenu(app, m, after = () => renderGallery(app)) {
  dialog({
    title: m.name, body: '',
    actions: [
      { label: 'Move to folder…', onClick: () => { setTimeout(() => moveDialog(app, m, after), 0); } },
      { label: 'Rename', onClick: async () => { const n = await promptDialog('Rename', m.name); if (!n) return; try { const data = await store.loadDoc(m.id); data.name = n; await store.saveDoc(data, { ...m, name: n }); } catch (e) { console.error(e); toast('Couldn’t rename: ' + (e && e.message || e)); } after(); } },
      { label: 'Duplicate', onClick: () => duplicateDoc(app, m).then(after) },
      { label: 'Export project', onClick: async () => { const doc = await Doc.deserialize(await store.loadDoc(m.id)); download(await doc.toFile(), safeName(m.name) + '.inkwell'); } },
      { label: 'Delete', danger: true, onClick: async () => { if (await confirmDialog(`Delete "${m.name}"? This can't be undone.`, 'Delete', true)) { await store.deleteDoc(m.id); store.deleteTimelapse(m.id).catch(() => {}); after(); } } },
      { label: 'Close', primary: true },
    ],
  });
}

export { openSaved as openSavedCanvas, galleryMenu as canvasMenu };

const PRESETS = {
  paint: [['Square', 2048, 2048], ['Screen size', 0, 0], ['A4 · 300dpi', 2480, 3508], ['4K', 3840, 2160], ['Portrait post', 1080, 1350], ['Comic page (B4)', 2508, 3541]],
  animate: [['HD 1080p', 1920, 1080], ['HD 720p', 1280, 720], ['Square', 1080, 1080], ['Vertical (Reels)', 1080, 1920]],
  webtoon: [['Webtoon · 800 wide', 800, 6400], ['Tapas · 940 wide', 940, 6000], ['HD · 1080 wide', 1080, 8000], ['Short strip', 800, 3200]],
};

export function newDocDialog(app, mode = 'paint') {
  let sel = 0, W = 0, H = 0;
  const name = h('input', { class: 'text-in', value: { paint: 'Illustration', animate: 'Animation', webtoon: 'Episode 1' }[mode] });
  const wIn = h('input', { class: 'text-in', type: 'number' }), hIn = h('input', { class: 'text-in', type: 'number' });
  const fps = h('select', {}, ...[6, 8, 12, 15, 24, 30, 60].map((f) => h('option', { value: f, selected: f === 12 }, f + ' fps')));
  const len = h('input', { class: 'text-in', type: 'number', value: 24 });
  const grid = h('div', { class: 'preset-grid' });
  const animRow = h('div', { class: 'row2' }, h('div', {}, h('label', {}, 'Frame rate'), fps), h('div', {}, h('label', {}, 'Length (frames)'), len));
  const renderPresets = () => {
    grid.innerHTML = '';
    PRESETS[mode].forEach(([label, w, hh], i) => {
      if (!w) { w = Math.round(innerWidth * Math.min(2, devicePixelRatio || 1)); hh = Math.round(innerHeight * Math.min(2, devicePixelRatio || 1)); }
      const b = h('button', { class: 'preset' + (i === sel ? ' on' : ''), onclick: () => { sel = i; W = w; H = hh; wIn.value = w; hIn.value = hh; renderPresets(); } }, h('b', {}, label), h('small', {}, `${w} × ${hh}`));
      if (i === sel) { W = w; H = hh; wIn.value = w; hIn.value = hh; }
      grid.append(b);
    });
    animRow.hidden = mode !== 'animate';
  };
  const modeSeg = seg([['paint', 'Illustrate'], ['animate', 'Animate'], ['webtoon', 'Webtoon']], mode, (v) => { mode = v; sel = 0; name.value = { paint: 'Illustration', animate: 'Animation', webtoon: 'Episode 1' }[v]; renderPresets(); });
  renderPresets();
  dialog({
    title: 'New canvas', wide: true,
    body: h('div', {}, modeSeg, grid,
      h('div', { class: 'row2' }, h('div', {}, h('label', {}, 'Width (px)'), wIn), h('div', {}, h('label', {}, 'Height (px)'), hIn)),
      animRow, h('div', { class: 'stack' }, h('label', {}, 'Name'), name)),
    actions: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: async () => {
      W = clamp(parseInt(wIn.value) || W, 16, 16384); H = clamp(parseInt(hIn.value) || H, 16, 16384);
      if (W * H > 16.7e6) { toast('Canvas too large for iPad Safari (max ~16.7 megapixels). Try a smaller size.'); return false; }
      const doc = Doc.create({ name: name.value || 'Untitled', mode, width: W, height: H });
      doc.folder = app.currentFolder || null;
      if (mode === 'animate') { doc.anim.fps = parseInt(fps.value); doc.anim.length = clamp(parseInt(len.value) || 24, 1, 2000); }
      await app.openDoc(doc);
      app.dirtySave = true; app.saveNow();
    } }],
  });
}

export async function importAny(app) {
  const files = await pickFile('.inkwell,.json,image/*,.sut,.brush,.brushset,.abr,' + Pal.PALETTE_ACCEPT + ',.inkwellbackup,.clip,.pose,.bodyproportion', true);
  if (files.length) await handleFiles(app, files);
}

// Any file handed to the app — from Import, or opened from Files / Safari / "Open in…" on iPad:
// brushes (Clip Studio .sut, Procreate .brush/.brushset), palettes, backups, projects, images.
export async function handleFiles(app, files) {
  const ext = (f) => (f.name.split('.').pop() || '').toLowerCase();
  // palettes
  const pals = files.filter((f) => ['swatches', 'aco', 'ase', 'gpl', 'hex', 'txt'].includes(ext(f)));
  for (const f of pals) {
    try {
      const list = Pal.loadPalettes();
      for (const pl of await Pal.importPaletteFile(f)) list.push({ id: uid(), name: pl.name, colors: pl.colors });
      Pal.savePalettes(list); toast(`Palette “${f.name.replace(/\.[^.]+$/, '')}” added`, 2500);
    } catch (e) { toast(`${f.name}: ${e.message || e}`, 3500); }
  }
  // a full backup
  for (const f of files.filter((f) => ext(f) === 'inkwellbackup')) {
    if (!(await confirmDialog(`Restore “${f.name}”? Canvases, brushes and settings in it are added back (nothing is deleted).`, 'Restore'))) continue;
    try { const r = await Backup.importBackup(f); toast(`Restored ${r.canvases} canvas${r.canvases === 1 ? '' : 'es'}`, 3000); if (!app.doc) renderGallery(app); } catch (e) { toast('Couldn’t restore: ' + (e.message || e), 4000); }
  }
  // Clip Studio poses / body types: into the 3D figure's Clip Studio pose library
  const cspFiles = files.filter((f) => /\.(pose|bodyproportion)$/i.test(f.name));
  if (cspFiles.length) {
    try { const T3 = await import('./three3d.js'); const r = await T3.importCspFiles(cspFiles); toast(`Added ${r.poses} Clip Studio pose${r.poses === 1 ? '' : 's'}${r.bodies ? ` and ${r.bodies} body type${r.bodies === 1 ? '' : 's'}` : ''} — 3D figure › Pose › Clip Studio poses…`, 4500); }
    catch (e) { toast('Couldn’t read: ' + (e.message || e), 4000); }
  }
  const brushFiles = files.filter((f) => /\.(sut|brush|brushset|abr)$/i.test(f.name));
  if (brushFiles.length) {
    const { brushes, notes } = await importBrushFiles(brushFiles);
    for (const b of brushes) { await preloadBrush(b); app.brushes.push(b); await store.saveBrush(b); }
    toast(notes.join(' · '), 4000);
  }
  for (const f of files) {
    if (/\.(inkwell|json)$/i.test(f.name)) {
      try {
        const data = JSON.parse(await f.text());
        data.id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
        const doc = await Doc.deserialize(data);
        doc.folder = app.currentFolder || null;
        await app.openDoc(doc); app.dirtySave = true; await app.saveNow();
      } catch (e) { toast('Not a valid project: ' + e.message); }
    } else if (/\.clip$/i.test(f.name)) {
      // Clip Studio canvas: a new canvas of the same size, with its 3D layer rebuilt in Inkwell
      try {
        const CF = await import('./clipfile.js');
        const info = await CF.readClip(new Uint8Array(await f.arrayBuffer()));
        if (!info.scenes.length) { toast(`${f.name}: no 3D layer in it (only Clip Studio 3D layers are imported)`, 4500); continue; }
        const k = Math.min(1, Math.sqrt(16e6 / ((info.width || 1600) * (info.height || 1200))));
        const doc = Doc.create({ name: f.name.replace(/\.[^.]+$/, ''), mode: 'paint', width: Math.round((info.width || 1600) * k), height: Math.round((info.height || 1200) * k) });
        doc.folder = app.currentFolder || null;
        await app.openDoc(doc);
        const T3 = await import('./three3d.js');
        await T3.add3DLayer(app);
        await app.tools['3d'].importClip(f);
        app.dirtySave = true; await app.saveNow();
      } catch (e) { console.error(e); toast(`${f.name}: ${e.message || e}`, 5000); }
    } else if (f.type.startsWith('image/')) {
      const img = await createImageBitmap(f);
      let w = img.width, hh = img.height;
      const k = Math.min(1, Math.sqrt(16e6 / (w * hh)));
      w = Math.round(w * k); hh = Math.round(hh * k);
      const doc = Doc.create({ name: f.name.replace(/\.[^.]+$/, ''), mode: 'paint', width: w, height: hh });
      doc.layers[0].canvas.getContext('2d').drawImage(img, 0, 0, w, hh);
      doc.layers[0].name = 'Image';
      doc.folder = app.currentFolder || null;
      await app.openDoc(doc); app.dirtySave = true; await app.saveNow();
    }
  }
}
