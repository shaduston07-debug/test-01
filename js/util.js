// Small DOM / math / color helpers shared across the app.
import { isNative, nativeSave, webShare, pickerAccept } from './platform.js';

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);

let _uid = Date.now() % 1e9;
export const uid = () => (++_uid).toString(36) + Math.random().toString(36).slice(2, 6);

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (typeof v !== 'string' && k in el) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function makeCanvas(w, hgt) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(hgt));
  return c;
}

// iPadOS gives a page only so much canvas memory. Past it a new canvas looks normal, but whatever
// is drawn on it is silently dropped, for good. So a canvas that will hold a drawing is tried out
// once (one pixel, read through a tiny canvas so the big one stays on the GPU).
export const memory = { free: null }; // free(): the app lets go of what it can rebuild
let probe = null;
export function canvasAlive(c) {
  if (c._alive) return true;
  if (!probe) { probe = makeCanvas(1, 1); probe.getContext('2d', { willReadFrequently: true }); }
  const p = probe.getContext('2d'), x = c.getContext('2d'); if (!x) return false;
  const read = () => { p.clearRect(0, 0, 1, 1); p.drawImage(c, 0, 0, 1, 1, 0, 0, 1, 1); return p.getImageData(0, 0, 1, 1).data[3] > 0; };
  if (!read()) {
    x.save(); x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over'; x.fillStyle = '#000'; x.fillRect(0, 0, 1, 1);
    const ok = read(); x.clearRect(0, 0, 1, 1); x.restore(); if (!ok) return false;
  }
  return (c._alive = true);
}
// a canvas to keep a drawing on; when memory is full, room is made first (check canvasAlive after)
export function drawingCanvas(w, hgt) {
  let c = makeCanvas(w, hgt);
  if (!canvasAlive(c) && memory.free) { c.width = c.height = 0; memory.free(); c = makeCanvas(w, hgt); }
  return c;
}

export function cloneCanvas(src) {
  const c = makeCanvas(src.width, src.height);
  c.getContext('2d').drawImage(src, 0, 0);
  return c;
}

// ── rects ──
export const emptyRect = () => ({ x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
export function growRect(r, x, y, pad = 0) {
  if (x - pad < r.x0) r.x0 = x - pad;
  if (y - pad < r.y0) r.y0 = y - pad;
  if (x + pad > r.x1) r.x1 = x + pad;
  if (y + pad > r.y1) r.y1 = y + pad;
}
export function clampRect(r, w, hgt) {
  const x = clamp(Math.floor(r.x0), 0, w), y = clamp(Math.floor(r.y0), 0, hgt);
  const x2 = clamp(Math.ceil(r.x1), 0, w), y2 = clamp(Math.ceil(r.y1), 0, hgt);
  return { x, y, w: x2 - x, h: y2 - y };
}

// ── color ──
export function hsvToRgb(hh, s, v) {
  const f = (n) => { const k = (n + hh / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [Math.round(f(5) * 255), Math.round(f(3) * 255), Math.round(f(1) * 255)];
}
export function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let hh = 0;
  if (d) {
    if (mx === r) hh = ((g - b) / d) % 6;
    else if (mx === g) hh = (b - r) / d + 2;
    else hh = (r - g) / d + 4;
    hh *= 60; if (hh < 0) hh += 360;
  }
  return [hh, mx ? d / mx : 0, mx];
}
export const rgbToHex = (r, g, b) => '#' + [r, g, b].map((x) => clamp(Math.round(x), 0, 255).toString(16).padStart(2, '0')).join('');
export function hexToRgb(hex) {
  let s = String(hex).replace('#', '').trim();
  if (s.length === 3) s = s.split('').map((c) => c + c).join('');
  const n = parseInt(s.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0, 0, 0];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// ── UI feedback ──
let toastTimer;
export function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

export function dialog({ title, body, actions = [{ label: 'OK', primary: true }], wide = false, docked = false, onClose }) {
  const root = $('#modal-root');
  const foot = h('div', { class: 'modal-foot' });
  const box = h('div', { class: 'modal' + (wide ? ' wide' : '') + (docked ? ' docked' : '') }, title ? h('h2', {}, title) : null, h('div', { class: 'modal-body' }, body), foot);
  const bg = h('div', { class: 'modal-bg' + (docked ? ' docked-bg' : '') }, box);
  let closed = false;
  const close = (val) => {
    if (closed) return; closed = true;
    bg.remove(); onClose && onClose(val);
  };
  for (const a of actions) {
    foot.append(h('button', {
      class: 'pill' + (a.primary ? ' primary' : '') + (a.danger ? ' danger' : ''),
      onclick: async () => {
        if (a.onClick) { const keep = await a.onClick(); if (keep === false) return; }
        close(a.value ?? a.label);
      },
    }, a.label));
  }
  bg.addEventListener('pointerdown', (e) => { if (e.target === bg) close(null); });
  root.append(bg);
  return { close, el: box };
}

export function confirmDialog(msg, okLabel = 'OK', danger = false) {
  return new Promise((res) => {
    dialog({
      title: msg, body: '',
      actions: [{ label: 'Cancel', value: false }, { label: okLabel, primary: !danger, danger, value: true }],
      onClose: (v) => res(v === true),
    });
  });
}

export function promptDialog(title, value = '', multiline = false) {
  return new Promise((res) => {
    const input = multiline
      ? h('textarea', { class: 'text-in' }, value)
      : h('input', { class: 'text-in', value });
    let out = null;
    dialog({
      title, body: input,
      actions: [{ label: 'Cancel' }, { label: 'OK', primary: true, onClick: () => { out = input.value; } }],
      onClose: () => res(out),
    });
    setTimeout(() => { input.focus(); input.select && input.select(); }, 50);
  });
}

export async function download(blob, filename) {
  if (isNative) {
    try { await nativeSave(blob, filename); toast('Saved to Files › Inkwell Studio › Exports'); return; }
    catch (e) { console.warn('native save failed', e); }
  }
  if (await webShare(blob, filename)) return;
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// several files at once: one share sheet; a .zip where files can't be shared together
export async function downloadMany(list, zipName = 'Inkwell.zip') {
  if (list.length === 1) return download(list[0].blob, list[0].name);
  const P = await import('./platform.js');
  if (P.isNative) {
    try { await P.nativeSaveMany(list); toast('Saved to Files › Inkwell Studio › Exports'); return; }
    catch (e) { console.warn('native save failed', e); }
  }
  if (P.isIOS && await P.webShareMany(list)) return;
  const { loadZip } = await import('./ui.js'), JSZip = await loadZip(), zip = new JSZip();
  for (const { blob, name } of list) zip.file(name, blob);
  return download(await zip.generateAsync({ type: 'blob' }), zipName);
}

export function pickFile(accept, multiple = false) {
  return new Promise((res) => {
    const inp = h('input', { type: 'file', accept: pickerAccept(accept) || null, multiple });
    inp.style.display = 'none';
    inp.addEventListener('change', () => { res([...inp.files]); inp.remove(); });
    document.body.append(inp);
    inp.click();
  });
}

const scripts = {};
export function loadScript(src) {
  return (scripts[src] ||= new Promise((res, rej) => {
    const s = h('script', { src });
    s.onload = res; s.onerror = () => { delete scripts[src]; rej(new Error('Failed to load ' + src)); };
    document.head.append(s);
  }));
}

// OffscreenCanvas encoding when available: Chromium delays canvas.toBlob until idle time
export const canvasToBlob = (c, type = 'image/png', q) => {
  if (typeof OffscreenCanvas !== 'undefined' && OffscreenCanvas.prototype.convertToBlob && c.width && c.height) {
    try { const oc = new OffscreenCanvas(c.width, c.height); oc.getContext('2d').drawImage(c, 0, 0); return oc.convertToBlob({ type, quality: q }).catch(() => new Promise((res) => c.toBlob(res, type, q))); } catch { /* fall back */ }
  }
  return new Promise((res) => c.toBlob(res, type, q));
};
export const blobToDataURL = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
export async function dataURLToBlob(u) { return (await fetch(u)).blob(); }
export function loadImage(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
}
export async function blobToCanvas(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const c = makeCanvas(img.naturalWidth, img.naturalHeight);
    c.getContext('2d').drawImage(img, 0, 0);
    return c;
  } finally { URL.revokeObjectURL(url); }
}

// Range slider row used throughout panels
export function field(label, { min = 0, max = 1, step = 0.01, value = 0, fmt = (v) => v, onInput }) {
  const out = h('output', {}, fmt(value));
  const inp = h('input', { type: 'range', min, max, step, value: String(value) });
  inp.addEventListener('input', () => { const v = parseFloat(inp.value); out.textContent = fmt(v); onInput && onInput(v); });
  const el = h('div', { class: 'field' }, h('label', {}, label), out, inp);
  el.set = (v) => { inp.value = v; out.textContent = fmt(v); };
  return el;
}
export function switchRow(label, on, onChange) {
  const sw = h('button', { class: 'switch' + (on ? ' on' : '') });
  sw.addEventListener('click', () => { sw.classList.toggle('on'); onChange(sw.classList.contains('on')); });
  return h('div', { class: 'toggle-row' }, h('span', {}, label), sw);
}
export function seg(options, value, onChange) {
  const el = h('div', { class: 'seg' });
  for (const [v, label] of options) {
    const b = h('button', { class: v === value ? 'on' : '' }, label);
    b.addEventListener('click', () => { for (const x of el.children) x.classList.remove('on'); b.classList.add('on'); onChange(v); });
    el.append(b);
  }
  return el;
}
export const pct = (v) => Math.round(v * 100) + '%';

// ───────── step buttons for every range slider ─────────
// Every <input type=range> in the app gets −10 −1 +1 +10 buttons next to it (dragging still
// works as before). One step is 1 % for 0–1 sliders, otherwise the slider's own step; the big
// buttons move ten steps. Holding a button keeps stepping.
function stepUnit(inp) {
  const min = parseFloat(inp.min || '0'), max = parseFloat(inp.max || '100'), step = parseFloat(inp.step) || 1;
  return max - min <= 1.0001 ? Math.max(step, 0.01) : step;
}
function nudge(inp, mult) {
  const min = parseFloat(inp.min || '0'), max = parseFloat(inp.max || '100'), step = parseFloat(inp.step) || 1;
  const u = stepUnit(inp);
  let v = parseFloat(inp.value) + u * mult;
  v = Math.min(max, Math.max(min, v));
  v = Math.round((v - min) / step) * step + min; // stay on the slider's own grid
  const dec = (String(step).split('.')[1] || '').length;
  inp.value = String(+v.toFixed(Math.min(6, dec + 2)));
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.dispatchEvent(new Event('change', { bubbles: true }));
}
function stepButton(inp, label, mult) {
  const b = h('button', { type: 'button', class: 'rstep-b' + (Math.abs(mult) > 1 ? ' big' : ''), 'aria-label': (mult > 0 ? 'plus ' : 'minus ') + Math.abs(mult) }, label);
  let t = null, rep = null;
  const stop = () => { clearTimeout(t); clearInterval(rep); t = rep = null; };
  // a finger steps on a tap (not as it lands), so scrolling past the buttons changes nothing;
  // holding still keeps stepping. Mouse and pencil step at once, as before.
  let start = null, fired = false;
  b.addEventListener('pointerdown', (e) => {
    e.stopPropagation(); fired = false;
    if (e.pointerType !== 'touch') { e.preventDefault(); fired = true; nudge(inp, mult); }
    start = { x: e.clientX, y: e.clientY };
    t = setTimeout(() => { if (!start) return; if (!fired) { fired = true; nudge(inp, mult); } rep = setInterval(() => nudge(inp, mult), 70); }, 380);
  });
  b.addEventListener('pointermove', (e) => { if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) { start = null; stop(); } });
  b.addEventListener('pointerup', () => { if (start && !fired) nudge(inp, mult); start = null; stop(); });
  for (const ev of ['pointercancel', 'pointerleave']) b.addEventListener(ev, () => { start = null; stop(); });
  b.addEventListener('click', (e) => e.preventDefault());
  return b;
}
export function enhanceRange(inp) {
  if (!inp || inp.dataset.rstep || inp.dataset.nostep !== undefined || !inp.parentNode) return;
  inp.dataset.rstep = '1';
  const wrap = h('span', { class: 'rstep' });
  inp.parentNode.insertBefore(wrap, inp);
  wrap.append(stepButton(inp, '−10', -10), stepButton(inp, '−1', -1), inp, stepButton(inp, '+1', 1), stepButton(inp, '+10', 10));
  scrollGuard(inp);
}
// A finger that lands on a slider while scrolling a panel moves it. If the finger goes mostly up
// or down, it was a scroll: the slider goes back to where it was and stays there until the finger lifts.
function scrollGuard(inp) {
  let g = null;
  inp.addEventListener('pointerdown', (e) => { g = e.pointerType === 'touch' ? { x: e.clientX, y: e.clientY, v: inp.value, mode: null } : null; }, true);
  inp.addEventListener('pointermove', (e) => {
    if (!g || g.mode) return;
    const dx = Math.abs(e.clientX - g.x), dy = Math.abs(e.clientY - g.y);
    if (dx > 8 && dx > dy) g.mode = 'slide';
    else if (dy > 10 && dy > dx * 1.2) {
      g.mode = 'scroll';
      if (inp.value !== g.v) { inp.value = g.v; g.reverting = true; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); g.reverting = false; }
    }
  }, true);
  const swallow = (e) => { if (g && g.mode === 'scroll' && !g.reverting) { e.stopImmediatePropagation(); inp.value = g.v; } };
  inp.addEventListener('input', swallow, true); inp.addEventListener('change', swallow, true);
  inp.addEventListener('pointerup', () => { setTimeout(() => { g = null; }, 0); }, true);
  // the browser took the touch over to scroll the panel: nothing it did to the slider counts
  inp.addEventListener('pointercancel', () => {
    if (g && g.mode !== 'slide' && inp.value !== g.v) { inp.value = g.v; g.reverting = true; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); }
    setTimeout(() => { g = null; }, 0);
  }, true);
}
export function enhanceAllRanges(root = document) {
  for (const inp of root.querySelectorAll('input[type=range]')) enhanceRange(inp);
}
if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
  const mo = new MutationObserver((list) => {
    for (const m of list) for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.matches && n.matches('input[type=range]')) enhanceRange(n);
      else if (n.querySelectorAll) enhanceAllRanges(n);
    }
  });
  const start = () => { mo.observe(document.body, { childList: true, subtree: true }); enhanceAllRanges(); };
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
}

// Pressure curve: a cubic Bézier from (0,0) to (1,1) with two control points
// [x1, y1, x2, y2] (like Procreate's). Returns a 257-entry lookup table, input → output.
export function pressureCurveLUT(c) {
  const [x1, y1, x2, y2] = c.map((v) => clamp(v, 0, 1));
  const N = 256, out = new Float32Array(N + 1), S = 2048;
  let j = 0, px = 0, py = 0;
  for (let i = 1; i <= S; i++) {
    const t = i / S, u = 1 - t;
    const x = 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t;
    const y = 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t;
    while (j <= N && j / N <= x) { const k = x > px ? (j / N - px) / (x - px) : 1; out[j] = py + (y - py) * k; j++; }
    px = x; py = y;
  }
  for (; j <= N; j++) out[j] = 1;
  return out;
}
export function lookupCurve(lut, v) {
  const f = clamp(v, 0, 1) * 256, i = Math.min(255, Math.floor(f));
  return clamp(lut[i] + (lut[i + 1] - lut[i]) * (f - i), 0, 1);
}
