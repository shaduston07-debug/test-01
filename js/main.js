// Inkwell Studio — app core: view, input & gestures, tools, rendering, persistence.
import { $, $$, h, clamp, pressureCurveLUT, lookupCurve, emptyRect, growRect, toast, makeCanvas, canvasAlive, memory, rgbToHex, hexToRgb, canvasToBlob, dist, confirmDialog } from './util.js';
import { ICONS } from './icons.js';
import { Doc, Layer } from './doc.js';
import { History, snapshot, pixelCmd, withUndo, setOwnerResolver } from './history.js';
import * as HS from './histstore.js';
import { StrokeEngine, detectShape, shapePoints } from './engine.js';
import { DEFAULT_BRUSHES, preloadBrush } from './brushes.js';
import { IBIS_PRESETS } from './ibis.js';
import { Selection, FloatingTransform, regionToCanvas, tracePath } from './tools.js';
import { liquifyTool } from './liquify.js';
import * as Pal from './palettes.js';
import { fillRegionAsync, warmUp } from './pool.js';
import * as store from './storage.js';
import * as UI from './ui.js';
import { Timeline } from './anim.js';
import * as Toon from './webtoon.js';
import * as Three3D from './three3d.js';
import { syncMotion } from './motion.js';
import { Timelapse } from './timelapse.js';
import { Reference } from './reference.js';
import * as Learn from './learn/learn.js';
import * as AutoBackup from './autobackup.js';
import * as Classic from './classic.js';
import * as Keys from './keystore.js';
import { drawGuide as drawPerspGuide, snapper as perspSnapper, perspTool } from './perspective.js';

// Apple M-series iPads (M1–M4) report 8+ cores and have 8–16 GB of RAM: give layers a
// bigger budget there. Older devices keep a conservative one.
function defaultMemoryMB() {
  const cores = navigator.hardwareConcurrency || 4;
  return cores >= 8 ? 2000 : cores >= 6 ? 1000 : 600;
}
const SETTINGS_VERSION = 3;

const DEFAULT_SETTINGS = {
  rightHanded: false, penOnly: 'auto', pressureGamma: 1, pressureCurve: null, pressureFloor: 0.35, quickShape: true, quickShapeDelay: 800,
  fillTolerance: 0.12, fillGap: 2, fillExpand: 2, fillRef: 'all', memoryMB: defaultMemoryMB(), fingerSmudge: false,
  gestures: true, pinchFit: false, pinchFitAmount: 0.5, pinchFitTime: 0.35, rotateSnap: true, rotateSnapDeg: 4, autosave: true, cursor: true, cursorPaint: true, steadyInk: true, holdRepeat: true, rapidUndoDelay: 0.35, pressureSource: 'auto', liftAmount: 0, blobAmount: 0,
};

class App {
  constructor() {
    this.canvas = $('#view');
    this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.contentVer = 0;
    this.settings = { ...DEFAULT_SETTINGS, ...store.prefs.get('settings', {}) };
    // one-time: fill reads all layers (line art on its own layer), closes hairline gaps and
    // tucks 2 px under anti-aliased edges, so it no longer floods the canvas or leaves halos
    if (!store.prefs.get('mig.fill2', false)) {
      Object.assign(this.settings, { fillRef: 'all', fillGap: Math.max(2, this.settings.fillGap || 0), fillExpand: Math.max(2, this.settings.fillExpand || 0) });
      store.prefs.set('settings', this.settings); store.prefs.set('mig.fill2', true);
    }
    if ((this.settings.v || 1) < SETTINGS_VERSION) {
      // older builds stored a 700 MB budget; move up to the device-appropriate default
      if (this.settings.memoryMB <= 700) this.settings.memoryMB = defaultMemoryMB();
      // QuickShape used to fire after a 0.55 s pause, often when just lifting the pen
      if (this.settings.quickShapeDelay === 550) this.settings.quickShapeDelay = 800;
      this.settings.v = SETTINGS_VERSION;
    }
    this.history = new History(() => this.updateUndoButtons());
    memory.free = () => { this.trimMemory(); this.timeline && this.timeline.freeMemory(); };
    // which layer (or animation cel) a canvas belongs to: pixel steps are saved by layer id
    setOwnerResolver((canvas) => {
      const d = this.doc; if (!d) return null;
      for (const it of d.items) {
        if (it.canvas === canvas && it.id) return { lid: it.id };
        if (it.cels) for (const c of it.cels) if (c.canvas === canvas) return { tid: it.id, start: c.start };
      }
      return null;
    });
    this.engine = new StrokeEngine();
    this.view = { x: 0, y: 0, zoom: 1, rot: 0, flip: 1 };
    this.ptrs = new Map();
    this.tool = 'brush';
    this.prevTool = 'brush';
    this.color = store.prefs.get('color', '#1d1d24');
    this.colorHistory = store.prefs.get('colorHistory', []);
    this.colorListeners = new Set();
    this.palette = store.prefs.get('palette', null);
    this.toolBrush = store.prefs.get('toolBrush', { brush: 'studio-pen', smudge: 'blender', eraser: 'soft-air' });
    this.sizes = store.prefs.get('sizes', {});
    this.symmetry = { mode: 'off', count: 6 };
    this.brushes = [...DEFAULT_BRUSHES, ...IBIS_PRESETS];
    this.penSeen = store.prefs.get('penSeen', false);
    this.penHasPressure = store.prefs.get('penHasPressure', false);
    this.flatStrokes = 0;
    this.doc = null;
    this.tools = this.makeTools();
    this.timeline = new Timeline(this);
    this.tlapse = new Timelapse(this);
    this.reference = new Reference(this);
    this.add3DLayer = () => Three3D.add3DLayer(this);
    this.addText = (shape) => {
      if (this.doc.mode === 'animate') { toast('Text and bubbles are available in Illustrate and Webtoon canvases'); return; }
      this.setTool('balloon');
      this.tools.balloon.defaults.shape = shape;
      this.tools.balloon.sel = null;
      this.updateCtxBar();
      toast(shape === 'none' ? 'Tap the canvas to place text (drag to size the box)' : 'Tap or drag on the canvas to add a speech bubble');
    };
    this.dirtySave = false;
  }

  // undo any page shift / stale size so pen input and the drawn line line up again
  resync() {
    const se = document.scrollingElement || document.documentElement;
    if (window.scrollX || window.scrollY || se.scrollTop || se.scrollLeft || document.body.scrollTop) {
      window.scrollTo(0, 0); se.scrollTop = 0; se.scrollLeft = 0; document.body.scrollTop = 0;
    }
    const st = $('#studio'); if (st) { st.scrollTop = 0; st.scrollLeft = 0; }
    if (this.doc) { this.resize(); this.requestRender('view'); }
  }

  // ───────── boot ─────────
  async init() {
    this.applySettings();
    this.buildChrome();
    this.bindInput();
    window.addEventListener('resize', () => this.resize());
    this.resize();
    try {
      const user = await store.listBrushes();
      for (const b of user) {
        const i = this.brushes.findIndex((x) => x.id === b.id);
        if (i >= 0) this.brushes[i] = { ...this.brushes[i], ...b, builtin: true, override: true };
        else this.brushes.push(b);
      }
    } catch (e) { console.warn('brush store', e); }
    await Promise.all(this.brushes.map(preloadBrush));
    Toon.loadSavedFonts();
    setTimeout(() => warmUp(), 1500);
    store.requestPersistence();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { this.saveNow(); clearTimeout(this.trimT); this.trimT = setTimeout(() => { if (document.hidden) this.trimMemory(); }, 2500); }
      else { clearTimeout(this.trimT); this.resync(); if (this.doc) this.requestRender(); }
    });
    // iPadOS can leave the whole web view shifted after the on-screen keyboard closes (or after
    // Split View / rotation / returning to the app); then the line no longer lands under the pen.
    // Put the page back and re-measure the canvas whenever that can happen.
    const later = () => { clearTimeout(this.resyncT); this.resyncT = setTimeout(() => this.resync(), 60); };
    document.addEventListener('focusout', later);
    window.addEventListener('pageshow', later);
    window.addEventListener('orientationchange', later);
    window.addEventListener('focus', later);
    if (window.visualViewport) { visualViewport.addEventListener('resize', later); visualViewport.addEventListener('scroll', later); }
    window.addEventListener('pagehide', () => this.saveNow());
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) navigator.serviceWorker.register('sw.js').catch(() => {});
    UI.renderGallery(this);
    Learn.initLearning(this);
    this.restoreSession();
    AutoBackup.runSoon(this, 20000);
  }

  applySettings() {
    // undo history may use about a third of the memory budget (≈700 MB on an 8 GB iPad)
    if (this.history) this.history.maxBytes = Math.max(260e6, (this.settings.memoryMB || 1000) * 1e6 * 0.35);
    document.body.classList.toggle('right-handed', !!this.settings.rightHanded);
    // interface style: 'glass' (default), 'liquid' (clear liquid glass) or 'solid' (no transparency)
    const st = this.settings.uiStyle || (this.settings.solidUI ? 'solid' : 'glass');
    document.body.classList.toggle('solid-ui', st === 'solid');
    document.body.classList.toggle('liquid-ui', st === 'liquid');
    document.body.classList.toggle('classic-ui', !!this.settings.classicUI);
    Classic.syncClassic(this);
    // accent: the colour of selected tools, the active layer and primary buttons
    const ac = /^#[0-9a-f]{6}$/i.test(this.settings.accent || '') ? this.settings.accent : '#2f7dff';
    const [r, g, b] = hexToRgb(ac), lite = [r, g, b].map((v) => Math.round(v + (255 - v) * 0.38));
    const rs = document.documentElement.style;
    rs.setProperty('--accent', ac); rs.setProperty('--accent-rgb', `${r}, ${g}, ${b}`);
    rs.setProperty('--accent-2', rgbToHex(...lite)); rs.setProperty('--accent-2-rgb', lite.join(', '));
    rs.setProperty('--on-accent', r * 0.299 + g * 0.587 + b * 0.114 > 170 ? '#111' : '#fff');
    store.prefs.set('settings', this.settings);
  }

  // In the background iOS (and signing / container apps that run Inkwell inside their own
  // process) stop apps that hold a lot of memory. Everything that can be rebuilt is let go
  // while the app is hidden: render caches, redo steps, scratch canvases. The drawing itself
  // was saved a moment earlier.
  trimMemory() {
    if (this.engine && this.engine.active) return;
    try {
      this.dropCaches();
      if (this._pick1) this._pick1 = null;
      const hst = this.history;
      if (hst && hst.r && hst.r.length) { for (const c of hst.r) { hst.bytes -= c.bytes || 0; try { c.dispose && c.dispose(); } catch { /* ignore */ } } hst.r.length = 0; this.updateUndoButtons(); }
      if (this.doc && this.doc._tmp) { for (const c of this.doc._tmp) if (c && c.width) c.width = c.height = 0; this.doc._tmp = []; }
    } catch (e) { console.warn('trim', e); }
  }
  // If the app was stopped while a canvas was open (in the background, or by a crash), open
  // that canvas again on the next launch instead of dropping back to the Gallery.
  async restoreSession() {
    const sess = store.prefs.get('session.doc', null);
    if (!sess || !sess.id || this.doc) return;
    store.prefs.set('session.doc', null); // one try: a canvas that fails to open must not loop
    try {
      const m = (await store.listDocs()).find((q) => q.id === sess.id);
      if (!m || this.doc) return;
      await UI.openSavedCanvas(this, m);
      if (this.doc) toast('Back where you left off', 1800);
    } catch (e) { console.warn('restore', e); }
  }

  // The logo is the door between the two layouts: the view dives INTO the coloured square,
  // the layout changes while the square fills the screen, then it pulls back out and snaps
  // into place with a little overshoot. Going back plays it the other way round.
  toggleClassic() {
    if (this.switching) return;
    const to = !this.settings.classicUI, logo = $('#gallery .brand .logo'), gal = $('#gallery');
    const apply = () => {
      this.settings.classicUI = to;
      this.applySettings();
      UI.dockClassic(this);
      if (this.doc) { this.fitView(); this.requestRender('view'); }
    };
    if (!logo || !gal || gal.hidden || !gal.animate || (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) { apply(); return; }
    this.switching = true;
    document.body.classList.add('zooming');
    const origin = () => { const r = logo.getBoundingClientRect(), g = gal.getBoundingClientRect(); return `${r.left + r.width / 2 - g.left + gal.scrollLeft}px ${r.top + r.height / 2 - g.top + gal.scrollTop}px`; };
    const veil = $('#logo-veil') || document.body.appendChild(h('div', { id: 'logo-veil', class: 'logo-veil' }));
    const BIG = 40;
    // exponential zoom (constant perceived speed, moving from the very first frame), sampled
    // densely so the browser interpolates linearly between samples
    const zoom = (from, to, n = 14) => Array.from({ length: n + 1 }, (_, i) => ({ transform: `scale(${(from * Math.pow(to / from, i / n)).toFixed(4)})` }));
    const play = (el, frames, ms, easing = 'linear') => el.animate(frames, { duration: ms, easing, fill: 'forwards' });
    gal.style.transformOrigin = origin();
    // in: entering dives straight in; leaving first gives a tiny squeeze (the reverse of the snap)
    const inFrames = to ? zoom(1, BIG) : [{ transform: 'scale(1)' }, { transform: 'scale(0.95)', offset: 0.14 }, ...zoom(0.95, BIG).slice(1).map((f, i, a) => ({ ...f, offset: 0.14 + 0.86 * (i + 1) / a.length }))];
    const tIn = to ? 260 : 300;
    const a1 = play(gal, inFrames, tIn, to ? 'cubic-bezier(0.3, 0, 0.8, 0.6)' : 'linear');
    play(veil, [{ opacity: 0 }, { opacity: 0.25, offset: 0.35 }, { opacity: 1 }], tIn, 'cubic-bezier(0.4, 0, 1, 1)');
    a1.onfinish = () => {
      apply();
      gal.style.transformOrigin = origin();
      // out: entering pulls back past its size and snaps into place; leaving settles plainly
      const outFrames = to
        ? [...zoom(BIG, 0.93, 12).map((f, i) => ({ ...f, offset: 0.7 * i / 12 })), { transform: 'scale(1.03)', offset: 0.84 }, { transform: 'scale(0.995)', offset: 0.93 }, { transform: 'scale(1)' }]
        : zoom(BIG, 1, 14);
      const tOut = to ? 420 : 280;
      const a2 = play(gal, outFrames, tOut, to ? 'linear' : 'cubic-bezier(0.2, 0.6, 0.35, 1)');
      play(veil, [{ opacity: 1 }, { opacity: 0, offset: 0.45 }, { opacity: 0 }], tOut, 'linear');
      a2.onfinish = () => { a1.cancel(); a2.cancel(); gal.style.transformOrigin = ''; veil.getAnimations().forEach((x) => x.cancel()); document.body.classList.remove('zooming'); this.switching = false; };
    };
  }

  buildChrome() {
    $('#btn-actions').innerHTML = ICONS.actions;
    $('#btn-adjust').innerHTML = ICONS.adjust;
    $('#btn-layers').innerHTML = ICONS.layers;
    $('#btn-modify').innerHTML = ICONS.eyedropper;
    $('#btn-undo').innerHTML = ICONS.undo;
    $('#btn-redo').innerHTML = ICONS.redo;
    for (const b of $$('.tool')) {
      b.innerHTML = ICONS[b.dataset.tool] || '';
      b.addEventListener('click', () => {
        const t = b.dataset.tool;
        if (b._held) { b._held = false; return; } // a long press already acted
        if (this.tool === t && ['brush', 'smudge', 'eraser'].includes(t)) UI.openBrushLibrary(this, b);
        // like Procreate: tapping Selection again drops the selection
        else if (t === 'select' && this.tool === 'select' && this.selection.active) this.selectionCmd('Deselect', () => this.selection.clear(), 'Deselected');
        else this.setTool(t);
      });
      // like Procreate: long-press Selection to bring back the last selection
      if (b.dataset.tool === 'select') {
        let hold = null;
        b.addEventListener('pointerdown', () => { clearTimeout(hold); hold = setTimeout(() => { b._held = true; this.reselect(); }, 500); });
        for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) b.addEventListener(ev, () => clearTimeout(hold));
      }
    }
    // pointerup as well as click: on iPad a click can be dropped when the finger/pencil moves a
    // little or another touch is still down, which made Gallery sometimes do nothing
    const gal = $('#btn-gallery');
    gal.onclick = () => this.closeDoc();
    gal.addEventListener('pointerup', (e) => { if (e.button === 0 || e.pointerType !== 'mouse') this.closeDoc(); });
    $('#btn-actions').onclick = (e) => UI.openActions(this, e.currentTarget);
    $('#btn-adjust').onclick = (e) => UI.openAdjustments(this, e.currentTarget);
    $('#btn-layers').onclick = (e) => UI.openLayers(this, e.currentTarget);
    $('#btn-modify').onclick = () => { this.setTool('eyedropper', true); toast('Tap the canvas to pick a color'); };
    this.bindHoldRepeat($('#btn-undo'), () => this.undo());
    this.bindHoldRepeat($('#btn-redo'), () => this.redo());
    UI.bindColorButton(this, $('#btn-color'));
    this.sizeSlider = UI.vslider(this, $('#sl-size'), 'size');
    this.opSlider = UI.vslider(this, $('#sl-opacity'), 'opacity');
    $('#gal-new').onclick = () => UI.newDocDialog(this, UI.galTab());
    $('#gal-import').onclick = () => UI.importAny(this);
    $('#gal-backup').onclick = () => UI.backupDialog(this);
    $('#btn-points').innerHTML = ICONS.bookmark;
    $('#btn-points').onclick = () => UI.openPoints(this, $('#btn-points'));
    // the size and Pencil pressure: MAX = the size is full pressure's line (lighter = thinner),
    // BASE = the size is the lightest touch's line and pressing harder goes thicker
    { const pm = $('#btn-pmode'); const show = () => { pm.textContent = this.settings.sizeMode === 'base' ? 'BASE' : 'MAX'; };
      show(); pm.onclick = () => { this.settings.sizeMode = this.settings.sizeMode === 'base' ? 'max' : 'base'; this.applySettings(); show();
        this.showHud(this.settings.sizeMode === 'base' ? 'Size = lightest touch · press harder to go thicker' : 'Size = full pressure · lighter goes thinner', 1800); }; }
    // hold the bookmark: save the current size + opacity as a point straight away
    { const bp = $('#btn-points'); let ht = null;
      bp.addEventListener('pointerdown', () => { clearTimeout(ht); ht = setTimeout(() => { bp._held = true; UI.quickSavePoint(this); }, 500); });
      for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) bp.addEventListener(ev, () => clearTimeout(ht));
      bp.addEventListener('click', (e) => { if (bp._held) { bp._held = false; e.stopImmediatePropagation(); } }, true); }
    $('#gal-folder').onclick = () => UI.createFolderFlow(this);
    $('#gal-select').onclick = () => UI.toggleGallerySelect(this);
    $('#gal-settings').onclick = () => UI.openSettings(this);
    for (const c of $$('.mode-card')) c.onclick = () => UI.setGalTab(this, c.dataset.mode);
    // hidden switch: the logo toggles the classic docked layout
    const brand = $('#gallery .brand');
    if (brand) brand.onclick = () => this.toggleClassic();
    // the colour veil exists (invisible) from the start: nothing has to be created or painted
    // for the first time when the logo is tapped
    if (!$('#logo-veil')) document.body.append(h('div', { id: 'logo-veil', class: 'logo-veil' }));
    if (brand) brand.addEventListener('pointerdown', () => { const g = $('#gallery'), r = brand.querySelector('.logo').getBoundingClientRect(), gr = g.getBoundingClientRect(); g.style.transformOrigin = `${r.left + r.width / 2 - gr.left + g.scrollLeft}px ${r.top + r.height / 2 - gr.top + g.scrollTop}px`; });
    this.updateColorChip();
  }

  bindHoldRepeat(el, fn) {
    let stop = null;
    const end = () => { if (stop) { stop(); stop = null; } };
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); fn();
      if (this.settings.holdRepeat !== false) stop = this.repeatSteps(fn, this.rapidDelay);
    });
    el.addEventListener('pointerup', end); el.addEventListener('pointerleave', end); el.addEventListener('pointercancel', end);
  }
  // Procreate-style rapid undo / redo: after `delay` ms, repeat fn faster and faster (15 → 120
  // steps a second, several per frame at full speed). fn returns false when there's nothing
  // left. Returns stop().
  repeatSteps(fn, delay, onStep) {
    let alive = true, n = 0, t0 = 0, last = 0, carry = 0, raf = 0;
    const loop = (now) => {
      if (!alive) return;
      if (!t0) { t0 = last = now; carry = 1; }
      const rate = Math.min(120, 15 + 70 * (now - t0) / 1000);
      carry += rate * (now - last) / 1000; last = now;
      while (carry >= 1) {
        carry--;
        const ok = fn(); n++; onStep && onStep(n, ok);
        if (ok === false) return;
      }
      raf = requestAnimationFrame(loop);
    };
    const timer = setTimeout(() => { raf = requestAnimationFrame(loop); }, delay);
    return () => { alive = false; clearTimeout(timer); cancelAnimationFrame(raf); return n; };
  }
  get rapidDelay() { return Math.round((this.settings.rapidUndoDelay ?? 0.35) * 1000); }

  // ───────── documents ─────────
  async openDoc(doc) {
    this.lastSelection = null; this._lastSelVer = null;
    this.doc = doc;
    store.prefs.set('session.doc', { id: doc.id, t: Date.now() }); // reopened if the app is stopped while it is open
    // back in the gallery, the tab of this canvas's kind is shown
    store.prefs.set('galTab', doc.mode || 'paint');
    this.selection = new Selection(doc.width, doc.height);
    this.history.clear();
    // the undo history saved with this canvas comes back (after its layers are in place)
    setTimeout(() => HS.loadHistory(this, doc).catch((e) => console.warn('history', e)), 0);
    this.transform = null;
    $('#gallery').hidden = true; $('#learning').hidden = true; $('#studio').hidden = false;
    setTimeout(() => { UI.dockClassic(this); Classic.syncClassic(this); }, 0); // classic layout: Colours + Layers docked
    document.body.classList.remove('mode-paint', 'mode-animate', 'mode-webtoon');
    document.body.classList.add('mode-' + doc.mode);
    $('#doc-title').textContent = doc.name;
    this.resize();
    this.fitView();
    if (this.tool === 'panel' && doc.mode !== 'webtoon') this.tool = 'brush';
    if (this.tool === 'balloon' && doc.mode === 'animate') this.tool = 'brush';
    if (this.tool === 'move' && doc.mode !== 'animate') this.tool = 'brush';
    // tools that act as soon as they are entered (the 3D tool adds a 3D layer, Transform lifts
    // the layer's pixels) must not carry over from the previous canvas into a newly opened one
    if (['3d', 'transform', 'liquify'].includes(this.tool)) { const o = this.tools[this.tool]; if (o) o.entered = false; this.tool = 'brush'; }
    this.setTool(this.tool);
    this.timeline.mount(doc.mode === 'animate');
    this.tlapse.attach(doc);
    this.resync();
    this.reference.restore();
    this.reference.changed();
    this.updateSliders();
    this.requestRender();
  }

  // Back to the gallery. Never gets stuck: every step is guarded, a save already running is
  // waited for (then saved again if needed), and a save that hangs (e.g. iOS storage stalling)
  // gives up waiting after a while — it keeps going in the background with its own copy.
  async closeDoc() {
    if (!this.doc || this.closing) return;
    this.closing = true;
    const btn = $('#btn-gallery'); btn && btn.classList.add('busy');
    const step = (fn) => { try { fn(); } catch (e) { console.error(e); } };
    const within = (p, ms) => Promise.race([Promise.resolve(p).catch((e) => console.error(e)), new Promise((r) => setTimeout(() => r('timeout'), ms))]);
    try {
      step(() => { this.active = null; this.ptrs && this.ptrs.clear(); this.gesture = null; });
      step(() => this.flushStroke());
      step(() => this.finishTransient());
      step(() => { if (this.engine.active) { const c = this.engine.end(); if (c) this.history.push(c); } });
      step(() => this.timeline.stop());
      step(() => UI.closePopover());
      step(() => UI.closeAllFloats());
      clearTimeout(this.saveTimer);
      const slow = setTimeout(() => toast('Saving…', 4000), 400);
      // save this drawing: after any save already running, and never block the way back
      // for more than a few seconds — the save carries on in the background with its own doc
      const d = this.doc, prev = this.saving && !this.saveStuck() ? this.savePromise : null;
      this.saving = true; this.saveStarted = performance.now();
      const job = (this.savePromise = within(prev, 4000).then(() => this.doSave(d)));
      const r = await within(job, 6000);
      clearTimeout(slow);
      if (r === 'timeout') { toast('Still saving in the background…', 3000); job.then(() => { if (!this.doc) UI.renderGallery(this); }); }
      else toast(this.dirtySave ? 'Couldn’t save — try again from the gallery menu' : 'Saved ✓', 1400);
      await within(this.tlapse.detach(), 3000);
    } finally {
      step(() => { this.doc = null; this.dropCaches(); store.prefs.set('session.doc', null); });
      $('#studio').hidden = true;
      // back to the tab you came from: the Gallery, or Inkwell Learning (challenge canvases)
      let toLearn = false;
      step(() => { toLearn = Learn.afterClose(); });
      $('#gallery').hidden = toLearn;
      step(() => UI.renderGallery(this));
      step(() => AutoBackup.runSoon(this));
      btn && btn.classList.remove('busy');
      this.closing = false;
    }
  }

  changed(kind) {
    this.dirtySave = true;
    // 'patched': pixels changed but the tool already marked the area (markDirty)
    this.requestRender(kind === 'active' ? 'active' : kind === 'patched' ? 'view' : undefined);
    UI.onDocChanged(this);
    if (this.doc && this.doc.mode === 'animate') this.timeline.refreshSoon();
    this.tlapse.schedule();
    this.reference.changed();
    clearTimeout(this.saveTimer);
    // autosave: soon after drawing stops, and a safety save even with the setting off
    this.saveTimer = setTimeout(() => this.saveNow(), this.settings.autosave ? 9000 : 30000);
  }

  async saveNow(force) {
    if (!this.doc || (!this.dirtySave && !force)) return;
    // a colouring-stack preview is on the canvas: never save its temporary layers
    if (this.stackPreview) { if (force) this.stackPreview.end(); else { clearTimeout(this.saveTimer); this.saveTimer = setTimeout(() => this.saveNow(), 4000); return; } }
    if (this.engine.active || (this.saving && !this.saveStuck())) return this.savePromise;
    this.saving = true; this.saveStarted = performance.now();
    return (this.savePromise = this.doSave(this.doc));
  }
  // a save that has run for 20 s is treated as hung (iOS storage can stall) so it can't block later saves
  saveStuck() { return performance.now() - (this.saveStarted || 0) > 20000; }
  async doSave(d) {
    const seq = (this.saveSeq = (this.saveSeq || 0) + 1);
    try {
      if (!d) return;
      await this.tlapse.flush();
      const hu = [...this.history.u], hr = [...this.history.r]; // the history that goes with this state
      const data = await d.serialize();
      const s = Math.min(1, 420 / Math.max(d.width, d.mode === 'webtoon' ? d.width * 1.4 : d.height));
      const th = d.flatten({ width: Math.max(1, d.width * s), height: Math.max(1, (d.mode === 'webtoon' ? Math.min(d.height, d.width * 1.4) : d.height) * s), frame: d.playhead });
      const thumb = await canvasToBlob(th, 'image/jpeg', 0.8);
      await store.saveDoc(data, { id: d.id, name: d.name, mode: d.mode, width: d.width, height: d.height, updated: Date.now(), created: d.created, folder: d.folder || null, thumb });
      if (d === this.doc) { try { await HS.saveHistory(d, hu, hr); } catch (e) { console.warn('history save', e); } }
      this.dirtySave = false;
      AutoBackup.noteChange();
    } catch (e) {
      console.error(e);
      toast('Could not save: ' + (e.message || e));
    } finally { if (seq === this.saveSeq) this.saving = false; }
  }

  maxRaster() { return Math.max(2, Math.floor((this.settings.memoryMB * 1e6) / this.doc.pixelBytes) - 5); }
  canAddRaster(n = 1) {
    if (this.doc.rasterCount() + n > this.maxRaster()) {
      toast(`Memory limit reached (${this.maxRaster()} layers at this canvas size). Merge or delete layers, or raise the limit in Settings.`, 3500);
      return false;
    }
    return true;
  }

  // ───────── brushes & tools ─────────
  brushFor(tool = this.tool) {
    const key = tool === 'smudge' ? 'smudge' : tool === 'eraser' ? 'eraser' : 'brush';
    return this.brushes.find((b) => b.id === this.toolBrush[key]) || this.brushes[0];
  }
  setBrush(id, tool = this.tool) {
    this.flushStroke();
    const key = tool === 'smudge' ? 'smudge' : tool === 'eraser' ? 'eraser' : 'brush';
    this.toolBrush[key] = id;
    store.prefs.set('toolBrush', this.toolBrush);
    // Recents (most recent first)
    const rec = [id, ...store.prefs.get('brushRecents', []).filter((x) => x !== id)].slice(0, 15);
    store.prefs.set('brushRecents', rec);
    this.updateSliders();
  }
  paintToolName() { return ['smudge', 'eraser'].includes(this.tool) ? this.tool : 'brush'; }
  sizeKey() { const t = this.paintToolName(); return t + ':' + this.brushFor(t).id; }
  // the size a stroke is drawn with: in BASE mode (pen with pressure) the chosen size is the
  // lightest touch, so the brush's full size is scaled up by its own pressure range
  strokeSize(b, type) {
    const s = this.getSize();
    if (this.settings.sizeMode !== 'base' || type !== 'pen' || this.pressureSource() === 'off' || !b) return s;
    const floor = clamp(this.settings.pressureFloor ?? 0.35, 0, 1);
    const minF = Math.max(floor, 1 - (b.sizePressure || 0), b.minSize || 0);
    return minF >= 0.999 ? s : Math.min(s / minF, Math.max(s, b.maxSize || s / minF));
  }
  getSize() { const b = this.brushFor(this.paintToolName()); return clamp(this.sizes[this.sizeKey()]?.size ?? b.size, 1, b.maxSize); }
  getOpacity() { const b = this.brushFor(this.paintToolName()); return this.sizes[this.sizeKey()]?.opacity ?? b.opacity; }
  setSize(v) { const k = this.sizeKey(); this.sizes[k] = { ...this.sizes[k], size: v }; store.prefs.set('sizes', this.sizes); }
  setOpacity(v) { const k = this.sizeKey(); this.sizes[k] = { ...this.sizes[k], opacity: v }; store.prefs.set('sizes', this.sizes); }
  updateSliders() { this.sizeSlider && this.sizeSlider.sync(); this.opSlider && this.opSlider.sync(); this.onBrushValues && this.onBrushValues(); }

  // the border eraser: the eraser takes the layer's border effect away instead of the drawing
  setBorderEraser(on) {
    this.borderEraser = !!on;
    document.body.classList.toggle('border-eraser', this.borderEraser);
    if (on && this.tool !== 'eraser') this.setTool('eraser');
  }
  setTool(name, oneShot = false) {
    this.flushStroke();
    if (!this.tools[name]) return;
    if (name !== 'eraser' && this.borderEraser) this.setBorderEraser(false);
    if (name !== this.tool) {
      this.finishTransient();
      const old = this.tools[this.tool];
      old && old.exit && old.exit();
      if (!oneShot) this.prevTool = this.tool;
      else this.oneShotReturn = this.tool;
      this.tool = name;
      const t = this.tools[name];
      t.enter && t.enter();
    } else {
      const t = this.tools[name];
      t.enter && !t.entered && t.enter();
    }
    for (const b of $$('.tool')) b.classList.toggle('active', b.dataset.tool === this.tool);
    this.updateSliders();
    this.updateCtxBar();
    this.requestRender('active');
  }

  finishTransient() {
    if (this.transform) this.tools.transform.commit();
    if (this.engine.active) { const c = this.engine.end(); if (c) this.history.push(c); }
  }

  updateCtxBar() {
    const t = this.tools[this.tool];
    const bar = $('#ctxbar');
    bar.innerHTML = '';
    const items = t && t.bar ? t.bar() : null;
    if (!items || !items.length || !this.doc) { bar.hidden = true; return; }
    bar.append(...items); bar.hidden = false;
  }

  setColor(hex, remember = true) {
    this.color = hex;
    store.prefs.set('color', hex);
    this.updateColorChip();
  }
  // history holds colours actually used on the canvas (painted or filled), like Procreate
  noteColorUsed(hex = this.color) {
    if (this.colorHistory[0] === hex) return;
    this.colorHistory = [hex, ...this.colorHistory.filter((c) => c !== hex)].slice(0, 20);
    store.prefs.set('colorHistory', this.colorHistory);
    for (const f of this.colorListeners) f(this.color);
  }
  updateColorChip() {
    $('#btn-color span').style.background = this.color;
    for (const f of this.colorListeners) f(this.color);
  }

  // ───────── view ─────────
  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.dpr = dpr;
    const r = this.canvas.getBoundingClientRect();
    const fitted = this.isFitted(), w0 = this.vw, h0 = this.vh;
    this.vw = r.width || innerWidth; this.vh = r.height || innerHeight;
    const W = Math.round(this.vw * dpr), H = Math.round(this.vh * dpr);
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    if (fitted && w0 && (w0 !== this.vw || h0 !== this.vh) && !this.active) this.fitView(); // turned, or the window resized
    this.requestRender('view');
  }
  // the view is still the one that fits the page (nobody zoomed or moved it since)
  isFitted() { const v = this.view, f = this._fit; return !!(f && v && this.doc && this.doc.id === f.id && this.doc.mode !== 'webtoon' && v.x === f.x && v.y === f.y && v.zoom === f.zoom && v.rot === f.rot); }
  refit() { if (this.isFitted() && !this.active) this.fitView(); }

  fitView(o = {}) {
    if (!this.doc) return;
    // the classic layout docks panels around the canvas: fit into what is left
    const cl = !!this.settings.classicUI, wide = this.vw > 900;
    const d = this.doc, top = cl ? 124 : 70, bottom = (d.mode === 'animate' ? (this.timeline.height || 100) + 20 : 20) + (cl ? 34 : 0), side = 70;
    const sideL = cl ? (wide ? 300 : 268) : side, sideR = cl ? (wide ? 304 : 252) : side;
    // webtoon: fit the width but stay at the part of the strip being worked on
    const keepY = o.keepPlace && d.mode === 'webtoon' && this.view ? this.screenToDoc(this.vw / 2, (o.at && o.at.y) || this.vh / 2).y : null;
    const aw = Math.max(120, this.vw - sideL - sideR), ah = this.vh - top - bottom;
    let z;
    if (d.mode === 'webtoon') z = Math.min(aw / d.width, 1.2);
    else z = Math.min(aw / d.width, ah / d.height);
    this.view = { x: 0, y: 0, zoom: z, rot: 0, flip: this.view.flip || 1 };
    const cx = sideL + aw / 2, cy = d.mode === 'webtoon' ? top + (d.width * z * 0.0) : top + ah / 2;
    if (d.mode === 'webtoon' && keepY != null) this.setViewAt({ x: d.width / 2, y: clamp(keepY, 0, d.height) }, { x: cx, y: (o.at && o.at.y) || this.vh / 2 });
    else if (d.mode === 'webtoon') this.setViewAt({ x: d.width / 2, y: 0 }, { x: cx, y: top + 10 });
    else this.setViewAt({ x: d.width / 2, y: d.height / 2 }, { x: cx, y: cy });
    this._fit = { ...this.view, id: d.id };
    this.requestRender('view');
  }

  viewMatrix() {
    const v = this.view;
    return new DOMMatrix().translate(v.x, v.y).rotate(v.rot * 180 / Math.PI).scale(v.zoom * v.flip, v.zoom);
  }
  docToScreen(x, y) { const p = this.viewMatrix().transformPoint({ x, y }); return { x: p.x, y: p.y }; }
  screenToDoc(x, y) { const p = this.viewMatrix().inverse().transformPoint({ x, y }); return { x: p.x, y: p.y }; }
  // place doc point d at screen point s, keeping zoom/rot
  setViewAt(d, s) {
    const v = this.view, c = Math.cos(v.rot), sn = Math.sin(v.rot);
    const dx = d.x * v.zoom * v.flip, dy = d.y * v.zoom;
    v.x = s.x - (dx * c - dy * sn);
    v.y = s.y - (dx * sn + dy * c);
  }
  zoomBy(f, sx = this.vw / 2, sy = this.vh / 2) {
    const d = this.screenToDoc(sx, sy);
    this.view.zoom = clamp(this.view.zoom * f, 0.02, 64);
    this.setViewAt(d, { x: sx, y: sy });
    this.showHud(Math.round(this.view.zoom * 100) + '%');
    this.requestRender('view');
  }
  showHud(text, ms = 700) {
    const hud = $('#hud'); hud.textContent = text; hud.hidden = false;
    clearTimeout(this.hudT); this.hudT = setTimeout(() => (hud.hidden = true), ms);
  }

  // ───────── input ─────────
  bindInput() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this.onDown(e));
    c.addEventListener('pointermove', (e) => this.onMove(e));
    c.addEventListener('pointerup', (e) => this.onUp(e));
    c.addEventListener('pointercancel', (e) => this.onUp(e, true));
    c.addEventListener('pointerleave', () => { this.hover = null; this.requestRender('view'); });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    // stop iOS from turning gestures into page zoom / text selection
    for (const ev of ['gesturestart', 'gesturechange', 'touchmove']) document.addEventListener(ev, (e) => { if (e.target === c || ev !== 'touchmove') e.preventDefault(); }, { passive: false });
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') this.spaceDown = false; });
  }

  // raw: optional {pressure, time} replacing the event's own values (see onMove)
  pt(e, raw, rect) {
    const r = rect || this.canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const d = this.screenToDoc(sx, sy);
    let pressure = 1, tilt = 0;
    if (e.pointerType === 'pen') {
      // iPadOS sometimes reports 0 pressure (pen-down, some coalesced samples): reuse the last real value
      let pr = raw && raw.pressure != null ? raw.pressure : e.pressure;
      if (e.buttons && raw == null) this.notePenPressure(e.pressure);
      if (!(pr > 0)) pr = this.penPressure || 0.35;
      else if (e.buttons) this.penPressure = pr;
      let t = 0, hasTilt = false;
      const te = (raw && raw.tiltFrom) || e;
      if (typeof te.altitudeAngle === 'number' && te.altitudeAngle > 0) { t = 1 - te.altitudeAngle / (Math.PI / 2); hasTilt = true; }
      else if (te.tiltX || te.tiltY) { t = Math.min(1, Math.hypot(te.tiltX, te.tiltY) / 90); hasTilt = true; }
      tilt = clamp((t - 0.4) / 0.6, 0, 1);
      // styluses without pressure (Apple Pencil USB-C, Logitech Crayon, generic pens) can
      // drive "pressure" from tilt or speed instead
      const src = this.pressureSource();
      const time = raw && raw.time != null ? raw.time : e.timeStamp;
      if (src === 'tilt') pr = hasTilt ? 0.25 + 0.75 * clamp((t - 0.17) / 0.55, 0, 1) : 0.6; // upright ≈ fine, leaning ≈ full
      else if (src === 'speed') pr = this.speedPressure(sx, sy, time);
      else if (src === 'off') pr = 1;
      this.penRaw = clamp(pr, 0.01, 1);
      pressure = this.pressureMap(this.penRaw);
      this.penOut = pressure;
    }
    return { x: d.x, y: d.y, sx, sy, pressure, tilt, type: e.pointerType, time: raw && raw.time != null ? raw.time : e.timeStamp };
  }

  // 'pressure' | 'tilt' | 'speed' | 'off'. Auto: real pressure once the pen has shown it really
  // senses pressure; until then (and for pens without a sensor) every brush draws at full
  // strength — pressure is a bonus, never needed for a brush to look right.
  // the user's pressure curve (Settings › Pencil): raw Pencil pressure → brush pressure
  pressureMap(v) {
    // sensitivity: this much pressure already counts as full (the size / save point); a normal
    // firm press rarely reaches the Pencil's 100%
    const full = Math.max(0.2, Math.min(1, this.settings.pressureFull ?? 0.7));
    v = Math.min(1, v / full);
    const c = this.settings.pressureCurve;
    if (Array.isArray(c) && c.length === 4) {
      const key = c.join(',');
      if (this._pcKey !== key) { this._pcKey = key; this._pcLut = pressureCurveLUT(c); }
      return Math.max(0.01, lookupCurve(this._pcLut, v));
    }
    return Math.pow(v, this.settings.pressureGamma || 1);
  }
  pressureSource() {
    const s = this.settings.pressureSource || 'auto';
    if (s !== 'auto') return s;
    const st = this.penStat;
    return this.penHasPressure || (st && st.max - st.min >= 0.01) ? 'pressure' : 'off';
  }
  // per stroke, note whether the pen's pressure ever changes. Once a Pencil has shown real
  // pressure, Auto keeps using it (a few light, even strokes used to switch it off for good)
  notePenPressure(v) {
    const st = this.penStat || (this.penStat = { n: 0, min: 1, max: 0, zero: 0 });
    if (v > 0) { st.n++; st.min = Math.min(st.min, v); st.max = Math.max(st.max, v); } else st.zero++;
  }
  endPenStat() {
    const st = this.penStat; this.penStat = null;
    if (!st) return;
    this.lastPenStat = st; // shown in Settings › Pencil
    if (st.n >= 6 && st.max - st.min >= 0.01 && !this.penHasPressure) { this.penHasPressure = true; store.prefs.set('penHasPressure', true); }
  }
  // simulated pressure from pen speed: slow = heavy, fast = light (screen px per ms)
  speedPressure(sx, sy, t) {
    const L = this.spdLast;
    if (L && t > L.t) {
      const v = Math.hypot(sx - L.sx, sy - L.sy) / (t - L.t);
      this.spdV += (v - this.spdV) * (1 - Math.exp(-(t - L.t) / 40));
    } else if (!L) this.spdV = 0;
    this.spdLast = { sx, sy, t };
    return clamp(1.05 - this.spdV * 0.35, 0.3, 1);
  }

  touchesDown() { let n = 0; for (const p of this.ptrs.values()) if (p.type === 'touch' && !p.ignored) n++; return n; }
  // the Apple Pencil is drawing, or lifted a moment ago: a hand resting on the screen then is a
  // palm, not an undo tap
  penRecent() { return (this.active && this.active.type === 'pen') || !!this.pendingStroke || performance.now() - (this.lastPenUp || 0) < 700; }
  fingerDraws() {
    const s = this.settings.penOnly;
    if (s === 'on') return false;
    if (s === 'off') return true;
    return !this.penSeen;
  }

  onDown(e) {
    if (!this.doc) return;
    e.preventDefault();
    if (!UI.popoverSticky()) UI.closePopover();
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.lastMoveTime = e.timeStamp;
    if (e.pointerType === 'pen' && !this.pendingStroke) { this.spdLast = null; this.penStat = null; }
    const p = this.pt(e);
    if (this.recordPen) this.logPen('down', e);
    if (this.pendingStroke) {
      const ps = this.pendingStroke, lu = ps.lastUp;
      const gapT = performance.now() - lu.t, reach = 24 + Math.min(400, (lu.v || 0) * gapT * 1.6);
      if (e.pointerType === 'pen' && !this.active && ps === this.tools[this.tool] && gapT < 110 && dist(p.sx, p.sy, lu.sx, lu.sy) < reach) {
        this.ptrs.set(e.pointerId, { id: e.pointerId, type: e.pointerType, sx: p.sx, sy: p.sy, x0: p.sx, y0: p.sy, t0: performance.now() });
        this.active = { id: e.pointerId, tool: this.tool, type: 'pen', t0: performance.now() };
        ps.resume(p); this.requestRender('active');
        return;
      }
      ps.finish();
    }
    this.ptrs.set(e.pointerId, { id: e.pointerId, type: e.pointerType, sx: p.sx, sy: p.sy, x0: p.sx, y0: p.sy, t0: performance.now() });
    if (e.pointerType === 'pen' && !this.penSeen) {
      this.penSeen = true; store.prefs.set('penSeen', true);
      if (this.settings.penOnly === 'auto') toast('Apple Pencil detected — fingers now navigate, pencil draws');
    }

    if (e.pointerType === 'touch') {
      // palms: a large contact, or any touch while the pencil is drawing, is left out entirely
      // (no undo tap, no zoom in the middle of a line)
      const rec = this.ptrs.get(e.pointerId);
      if (Math.max(e.width || 0, e.height || 0) > 70 || (this.active && this.active.type === 'pen')) { rec.ignored = true; return; }
      const n = this.touchesDown();
      if (n >= 2 || this.gesture) {
        // a finger stroke that just started becomes a gesture instead
        if (this.active && this.active.type === 'touch') {
          const young = performance.now() - this.active.t0 < 260;
          const at = this.tools[this.active.tool];
          // abort(): the tool drops just this touch (cancel() would close a whole transform)
          if (young) (at.abort ? at.abort() : at.cancel?.()); else at.up?.(p);
          this.active = null;
        }
        this.cancelHold();
        if (this.pan1) this.pan1 = null;
        this.startGesture();
        return;
      }
      // manipulation tools (3D, transform, panels, balloons) take a single finger even when the
      // Apple Pencil is the drawing tool, like Clip Studio's 3D manipulator
      const ft = this.tools[this.tool];
      if ((!this.fingerDraws() && !(ft && ft.fingers)) || this.spaceDown) {
        this.pan1 = { id: e.pointerId, sx: p.sx, sy: p.sy, view: { ...this.view } };
        this.startHold(e.pointerId, p);
        return;
      }
    }
    if (e.pointerType === 'mouse' && (e.button === 1 || e.button === 2 || this.spaceDown)) {
      this.pan1 = { id: e.pointerId, sx: p.sx, sy: p.sy, view: { ...this.view } };
      return;
    }
    if (this.active) return; // one drawing pointer at a time
    // an adjustment (gradient map, curves…) is previewing: the view can move, nothing is drawn
    if (UI.popoverSticky()) { if (e.pointerType === 'touch') this.pan1 = { id: e.pointerId, sx: p.sx, sy: p.sy, view: { ...this.view } }; return; }
    const toolName = this.tool;
    const tool = this.tools[toolName];
    if (!tool || !tool.down) return;
    this.active = { id: e.pointerId, tool: toolName, type: e.pointerType, t0: performance.now() };
    if (tool.down(p, e) === false) this.active = null;
    this.requestRender('active');
  }

  onMove(e) {
    if (!this.doc) return;
    if (this.recordPen && e.pointerType === 'pen' && e.buttons) this.logPen('move', e);
    const rec = this.ptrs.get(e.pointerId);
    const prevPen = this.penPressure;
    const p = this.pt(e);
    if (!rec) {
      // hover (mouse / Apple Pencil hover)
      if (e.pointerType !== 'touch') { this.hover = p; this.requestRender('cursor'); }
      return;
    }
    rec.sx = p.sx; rec.sy = p.sy;
    if (rec.ignored) return;
    if (this.gesture) { this.updateGesture(); return; }
    if (this.hold && this.hold.id === e.pointerId) {
      if (this.hold.picking) { this.updatePicker(p); return; }
      if (dist(p.sx, p.sy, this.hold.sx, this.hold.sy) > 10) this.cancelHold();
    }
    if (this.pan1 && this.pan1.id === e.pointerId) {
      const v = this.pan1.view;
      this.view.x = v.x + p.sx - this.pan1.sx; this.view.y = v.y + p.sy - this.pan1.sy;
      this.requestRender('view');
      return;
    }
    if (this.active && this.active.id === e.pointerId) {
      const tool = this.tools[this.active.tool];
      if (tool.coalesced && e.getCoalescedEvents) {
        const list = e.getCoalescedEvents();
        if (list.length > 1) {
          // Apple Pencil samples between frames. Some arrive with no pressure or with the
          // frame's timestamp: fill those in from their neighbours so strokes stay even.
          const r = this.canvas.getBoundingClientRect(), n = list.length;
          const p0 = prevPen || e.pressure || 0.5, p1 = e.pressure > 0 ? e.pressure : p0;
          const t0 = this.lastMoveTime != null && this.lastMoveTime < e.timeStamp ? this.lastMoveTime : e.timeStamp - n * 4;
          let lastT = -Infinity;
          for (let j = 0; j < n; j++) {
            const ce = list[j], f = (j + 1) / n;
            let tm = ce.timeStamp;
            if (!(tm > lastT) || tm > e.timeStamp) tm = t0 + (e.timeStamp - t0) * f;
            lastT = tm;
            // pressure / tilt always come from the frame's own event, interpolated: iPadOS may
            // give in-between samples 0 or a placeholder 0.5, which alternates with the real value
            tool.move(this.pt(ce, { pressure: p0 + (p1 - p0) * f, time: tm, tiltFrom: e }, r), ce);
          }
        } else tool.move(list.length ? this.pt(list[0]) : p, e);
      } else tool.move && tool.move(p, e);
      this.hover = p; this.lastMoveTime = e.timeStamp;
      this.requestRender('active');
    }
  }

  onUp(e, cancelled) {
    if (!this.doc) return;
    if (this.recordPen) this.logPen(cancelled ? 'cancel' : 'up', e);
    if (e.pointerType === 'pen') { this.endPenStat(); this.lastPenUp = performance.now(); }
    const rec = this.ptrs.get(e.pointerId);
    this.ptrs.delete(e.pointerId);
    if (rec && rec.ignored) return;
    const p = this.pt(e);
    if (this.gesture) {
      this.gesture.maxTouches = Math.max(this.gesture.maxTouches, this.gesture.ids.length);
      if (this.touchesDown() === 0) this.endGesture();
      else this.startGesture(true);
      return;
    }
    if (this.hold && this.hold.id === e.pointerId) {
      const picking = this.hold.picking;
      this.cancelHold();
      if (picking) { this.endPicker(); this.pan1 = null; return; }
    }
    if (this.pan1 && this.pan1.id === e.pointerId) { this.pan1 = null; return; }
    if (this.active && this.active.id === e.pointerId) {
      const tool = this.tools[this.active.tool];
      this.active = null;
      if (e.pointerType === 'touch') this.hover = null; // fingers have no hover: drop the cursor
      else this.hover = p;
      if (cancelled && tool.cancel) tool.cancel(); else tool.up && tool.up(p, e);
      this.requestRender('active');
    }
    if (!rec) return;
  }

  onWheel(e) {
    if (!this.doc) return;
    e.preventDefault();
    const r = this.canvas.getBoundingClientRect();
    if (e.ctrlKey || e.metaKey) this.zoomBy(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
    else { this.view.x -= e.deltaX; this.view.y -= e.deltaY; this.requestRender('view'); }
  }

  // ── two+ finger gestures: pinch-zoom, rotate, pan; taps = undo / redo / hide UI ──
  startGesture(keep) {
    this.flushStroke();
    const ids = [...this.ptrs.values()].filter((p) => p.type === 'touch' && !p.ignored).map((p) => p.id);
    const prev = this.gesture;
    // a real two / three finger tap lands all fingers together; a hand settling onto the screen
    // one contact at a time, or right after the pencil, isn't one
    const t0s = ids.map((id) => this.ptrs.get(id).t0), spread = Math.max(...t0s) - Math.min(...t0s);
    // while an edit is open (transform, an adjustment previewing) two fingers only move / zoom
    // the view: a tap or a resting pair must not undo, which would cancel the edit and close it
    const editing = !!this.transform || UI.popoverSticky() || this.engine.active;
    const noTap = (keep && prev && prev.noTap) || this.penRecent() || spread > 200 || editing;
    this.gesture = {
      ids, view: { ...this.view }, start: ids.map((id) => ({ ...this.ptrs.get(id) })),
      t0: keep && prev ? prev.t0 : performance.now(), maxTouches: Math.max(ids.length, prev && keep ? prev.maxTouches : 0),
      moved: keep && prev ? prev.moved : false, zoom0: keep && prev ? prev.zoom0 : this.view.zoom,
      repeat: keep && prev ? prev.repeat : null, repeating: keep && prev ? prev.repeating : false,
      // how far the fingers have moved over the whole gesture (kept when one finger lifts first)
      noTap, travel: keep && prev ? (prev.travel || 0) : 0, lastC: keep && prev ? prev.lastC : null, base: keep && prev ? (prev.base || 0) + (prev.travelNow || 0) : 0,
    };
    // hold two fingers = keep undoing, three = keep redoing (until they lift or move)
    const g = this.gesture;
    if (!g.repeating && !g.noTap && this.settings.holdRepeat !== false && (ids.length === 2 || ids.length === 3)) {
      if (g.repeat) g.repeat();
      const redo = ids.length === 3, label = redo ? 'Redo' : 'Undo';
      let first = true;
      g.repeat = this.repeatSteps(() => {
        if (this.gesture !== g || g.moved) return false;
        if (first) { first = false; g.repeating = true; this.view = { ...g.view }; this.requestRender('view'); }
        const can = redo ? this.history.canRedo : this.history.canUndo;
        if (!can) return false;
        redo ? this.redo() : this.undo();
        return true;
      }, this.rapidDelay, (n, ok) => this.showHud(ok === false ? `Nothing more to ${label.toLowerCase()}` : `${label} ×${n}`));
    }
  }
  updateGesture() {
    const g = this.gesture;
    const cur = g.ids.map((id) => this.ptrs.get(id)).filter(Boolean);
    if (cur.length < 1) return;
    if (g.repeating) return; // rapid undo / redo in progress: keep the view still
    for (const c of cur) if (dist(c.sx, c.sy, c.x0, c.y0) > this.tapSlack().move) g.moved = true;
    if (!this.settings.gestures) return;
    const s0 = g.start;
    const cx0 = s0.reduce((a, p) => a + p.sx, 0) / s0.length, cy0 = s0.reduce((a, p) => a + p.sy, 0) / s0.length;
    const cx = cur.reduce((a, p) => a + p.sx, 0) / cur.length, cy = cur.reduce((a, p) => a + p.sy, 0) / cur.length;
    this.view = { ...g.view };
    const anchor = this.screenToDoc(cx0, cy0);
    if (cur.length >= 2 && s0.length >= 2) {
      const d0 = dist(s0[0].sx, s0[0].sy, s0[1].sx, s0[1].sy), d1 = dist(cur[0].sx, cur[0].sy, cur[1].sx, cur[1].sy);
      const a0 = Math.atan2(s0[1].sy - s0[0].sy, s0[1].sx - s0[0].sx), a1 = Math.atan2(cur[1].sy - cur[0].sy, cur[1].sx - cur[0].sx);
      if (d0 > 10) this.view.zoom = clamp(g.view.zoom * d1 / d0, 0.02, 64);
      let rot = g.view.rot + (a1 - a0);
      // snap to right angles when close
      const snap = Math.round(rot / (Math.PI / 2)) * (Math.PI / 2);
      if (this.settings.rotateSnap !== false && Math.abs(rot - snap) < (this.settings.rotateSnapDeg ?? 4) * Math.PI / 180) rot = snap;
      this.view.rot = rot;
    }
    g.travelNow = dist(cx, cy, cx0, cy0); g.travel = Math.max(g.travel || 0, (g.base || 0) + g.travelNow); g.lastC = { x: cx, y: cy };
    this.setViewAt(anchor, { x: cx, y: cy });
    this.showHud(Math.round(this.view.zoom * 100) + '%' + (this.view.rot ? ` · ${Math.round(((this.view.rot * 180 / Math.PI) % 360 + 360) % 360)}°` : ''));
    this.requestRender('view');
  }
  // Undo / redo taps: how long the fingers may rest and how far they may slide and still count
  // as a tap. Sensitivity 1 (only crisp taps) … 10 (lenient); 5 is the old fixed behaviour.
  tapSlack() { const k = clamp(this.settings.tapSensitivity ?? 5, 1, 10); return { time: 150 + k * 40, move: 4 + k * 1.6 }; }
  endGesture() {
    const g = this.gesture; this.gesture = null;
    this.requestRender('view');
    if (g.repeat) g.repeat();
    if (g.repeating) return;
    const dt = performance.now() - g.t0;
    if (!g.moved && !g.noTap && dt < this.tapSlack().time) {
      if (g.maxTouches === 2) { if (this.settings.tapUndo !== false) this.undo(); }
      else if (g.maxTouches === 3) { if (this.settings.tapUndo !== false) this.redo(); }
      else if (g.maxTouches >= 4) document.body.classList.toggle('ui-hidden');
    } else if (this.settings.pinchFit && dt < (this.settings.pinchFitTime ?? 0.35) * 1000 && this.view.zoom < g.zoom0 * (this.settings.pinchFitAmount ?? 0.5) && (g.travel || 0) < 160) {
      // quick pinch → fit (only a real pinch: a fast two-finger scroll whose fingers drift
      // together must not count). Long webtoon canvases stay where you are.
      this.fitView({ keepPlace: this.doc.mode === 'webtoon', at: g.lastC });
    }
  }

  // ── touch-and-hold eyedropper ──
  startHold(id, p) {
    this.cancelHold();
    this.hold = { id, sx: p.sx, sy: p.sy, timer: setTimeout(() => { if (this.hold) { this.hold.picking = true; this.pan1 = null; this.updatePicker(this.hold.last || p); } }, 480), last: p };
  }
  cancelHold() { if (this.hold) clearTimeout(this.hold.timer); this.hold = null; }
  updatePicker(p) {
    const col = this.sampleColor(p.x, p.y);
    if (this.hold) this.hold.last = p;
    this.picked = col;
    const l = $('#loupe');
    l.hidden = false; l.style.left = p.sx + 'px'; l.style.top = (p.sy - 70) + 'px';
    l.style.background = this.color; l.firstChild.style.background = col;
  }
  endPicker() {
    $('#loupe').hidden = true;
    if (this.picked) this.setColor(this.picked);
    this.picked = null;
  }
  // Samples one pixel: the cached layers below / above plus the live active group are drawn
  // into a 1×1 canvas, so moving the loupe never re-composites the whole stack.
  sampleColor(x, y) {
    const d = this.doc;
    const c = this._pick1 || (this._pick1 = makeCanvas(1, 1)), cx = c.getContext('2d', { willReadFrequently: true });
    cx.setTransform(1, 0, 0, 1, 0, 0); cx.globalCompositeOperation = 'source-over'; cx.globalAlpha = 1;
    cx.fillStyle = d.bgVisible ? d.bg : '#ffffff'; cx.fillRect(0, 0, 1, 1);
    cx.translate(-Math.floor(x), -Math.floor(y));
    if (this.timeline.playing) d.composite(cx, { preview: (cv) => this.previewFor(cv) });
    else {
      this.ensureCaches();
      const [gs, ge] = this.group;
      cx.drawImage(this.belowCache, 0, 0, d.width, d.height);
      d.composite(cx, { from: gs, to: ge, bg: false, preview: (cv) => this.previewFor(cv) });
      if (ge < d.items.length) { if (this.aboveFlat) cx.drawImage(this.aboveCache, 0, 0, d.width, d.height); else d.composite(cx, { from: ge, bg: false }); }
    }
    const p = cx.getImageData(0, 0, 1, 1).data;
    return rgbToHex(p[0], p[1], p[2]);
  }

  onKey(e) {
    if (!this.doc || e.target.matches('input, textarea, select')) return;
    const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); this.redo(); return; }
    if (mod && k === 's') { e.preventDefault(); this.saveNow(true).then(() => toast('Saved')); return; }
    if (mod && k === 'd') { e.preventDefault(); this.selection.clear(); this.requestRender('view'); return; }
    if (mod) return;
    if (e.code === 'Space') { this.spaceDown = true; e.preventDefault(); return; }
    const map = { b: 'brush', e: 'eraser', s: 'smudge', v: 'transform', g: 'fill', i: 'eyedropper', m: 'move', p: 'panel', t: 'balloon', d: '3d', r: 'persp', l: null };
    if (k in map) {
      if (k === 'l') UI.openLayers(this, $('#btn-layers'));
      else if (this.tools[map[k]] && this.toolAvailable(map[k])) this.setTool(map[k]);
      return;
    }
    if (k === '[' || k === ']') { const b = this.brushFor(this.paintToolName()); this.setSize(clamp(this.getSize() * (k === ']' ? 1.15 : 1 / 1.15), 1, b.maxSize)); this.updateSliders(); this.showHud(Math.round(this.getSize()) + ' px'); return; }
    if (k === '0') { this.fitView(); return; }
    if (k === '=' || k === '+') { this.zoomBy(1.25); return; }
    if (k === '-') { this.zoomBy(0.8); return; }
    if (k === 'tab') { e.preventDefault(); document.body.classList.toggle('ui-hidden'); return; }
    if (k === 'enter' && this.transform) { this.tools.transform.commit(); this.setTool(this.prevTool || 'brush'); return; }
    if (k === 'escape' && this.transform) { this.tools.transform.cancel(); return; }
    if ((k === 'delete' || k === 'backspace') && this.tools[this.tool].onDelete) { this.tools[this.tool].onDelete(); return; }
    if (k === ',' && this.doc.mode === 'animate') { this.timeline.step(-1); return; }
    if (k === '.' && this.doc.mode === 'animate') { this.timeline.step(1); return; }
    if (k === 'enter' && this.doc.mode === 'animate') { this.timeline.toggle(); }
  }
  toolAvailable(t) {
    if (t === '3d') return true;
    if (t === 'panel') return this.doc.mode === 'webtoon';
    if (t === 'balloon') return this.doc.mode !== 'animate';
    if (t === 'move') return this.doc.mode === 'animate';
    return true;
  }

  // ── Pencil recorder (Settings): raw pointer data of a few strokes, to share for support ──
  logPen(kind, e) {
    const L = this.penLog || (this.penLog = []);
    const row = (ev) => [Math.round(ev.timeStamp * 100) / 100, Math.round(ev.clientX * 100) / 100, Math.round(ev.clientY * 100) / 100, Math.round((ev.pressure || 0) * 1000) / 1000, Math.round((ev.altitudeAngle || 0) * 100) / 100, ev.buttons];
    const co = kind === 'move' && e.getCoalescedEvents ? e.getCoalescedEvents().map(row) : [];
    L.push({ k: kind, id: e.pointerId, type: e.pointerType, e: row(e), co });
    if (kind === 'up' || kind === 'cancel') {
      clearTimeout(this.penLogT);
      this.penLogT = setTimeout(() => this.finishPenLog(), 2500);
    }
  }
  finishPenLog() {
    this.recordPen = false;
    const data = { ua: navigator.userAgent, dpr: devicePixelRatio, zoom: this.view.zoom, brush: this.brushFor('brush').id, size: this.getSize(), events: this.penLog || [] };
    this.penLog = [];
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    UI.sharePenLog(blob);
  }

  // a stroke held open for a possible Pencil re-touch is committed before anything else
  flushStroke() { if (this.pendingStroke) this.pendingStroke.finish(); }

  undo() {
    // a tool with its own in-progress steps (e.g. an open lasso) undoes those first
    const tl = this.tools && this.tools[this.tool];
    if (tl && tl.undoStep && tl.undoStep()) return;
    this.flushStroke();
    if (this.engine.active) return;
    if (this.transform) { if (!this.tools.transform.stepBack()) this.tools.transform.cancel(); return; }
    const c = this.stepHistory(() => this.history.undo());
    if (c) this.showHud('Undo ' + (c.label || ''));
  }
  redo() {
    const tl = this.tools && this.tools[this.tool];
    if (tl && tl.redoStep && tl.redoStep()) return;
    this.flushStroke();
    if (this.engine.active || this.transform) return;
    const c = this.stepHistory(() => this.history.redo());
    if (c) this.showHud('Redo ' + (c.label || ''));
  }
  // Runs an undo / redo step. When the step only changes pixels of a layer in the active
  // group (a stroke, a fill, an erase…), just that area of the cached scene is repainted;
  // the layers below and above are not re-blended. Anything else rebuilds as before.
  stepHistory(run) {
    this.quietContent = true;
    let c;
    try { c = run(); } finally { this.quietContent = false; }
    if (!c) return null;
    const d = this.doc, px = c.pixel;
    let fast = false;
    if (px && d && d.mode !== 'animate' && this.cacheKey && this.fullCache && this.fullDirty !== 'all') {
      const [gs, ge] = d.activeGroup();
      const it = d.items.slice(gs, ge).find((q) => q.canvas === px.canvas && q.type === 'raster');
      if (it && this.group && this.group[0] === gs && this.group[1] === ge) {
        const pad = 2 + (it.border ? (it.borderWidth || 0) + 2 : 0);
        this.markDirty({ x: px.x - pad, y: px.y - pad, w: px.w + pad * 2, h: px.h + pad * 2 });
        this.changed('patched');
        fast = true;
      }
    }
    if (!fast) this.changed();
    return c;
  }
  updateUndoButtons() {
    $('#btn-undo').disabled = !this.history.canUndo;
    $('#btn-redo').disabled = !this.history.canRedo;
  }

  // ───────── rendering ─────────
  // kind: 'view' = only the viewport/overlays changed, 'active' = only the active layer
  // group changed (it is always drawn live), anything else = layer content changed.
  // kind: 'view' (pan/zoom/overlays), 'active' (the stroke in progress changed), 'cursor'
  // (only the brush outline moved) or nothing (content changed: caches are rebuilt).
  // Frames that only need 'active' / 'cursor' repaint just the changed part of the screen.
  requestRender(kind) {
    // the 3D tool redraws a 3D layer without its manipulator once another layer is picked
    if (this.tools && this.tools['3d'] && this.doc) this.tools['3d'].watchLayer();
    // an undo / redo step is running: it reports what changed itself (stepHistory)
    if (this.quietContent && kind == null) kind = 'view';
    if (kind !== 'view' && kind !== 'active' && kind !== 'cursor') this.contentVer++;
    // a partial repaint is only safe for the brush engine's own stroke area (or the cursor);
    // any other 'active' change (3D layer, text, transform, fill…) repaints the whole frame
    const en = this.engine, f = en && en.frame;
    const strokeArea = en && (en.active || (f && f.x1 > f.x0 && f.y1 > f.y0));
    // the whole-scene cache: a stroke only invalidates its own area, other edits all of it
    if (kind === 'active') {
      const b = en && en.bounds;
      if (strokeArea && b && b.x1 > b.x0) { if (this.fullDirty !== 'all') { const r = this.fullDirty || (this.fullDirty = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }); r.x0 = Math.min(r.x0, b.x0); r.y0 = Math.min(r.y0, b.y0); r.x1 = Math.max(r.x1, b.x1); r.y1 = Math.max(r.y1, b.y1); } }
      else this.fullDirty = 'all';
    } else if (kind !== 'view' && kind !== 'cursor') this.fullDirty = 'all';
    if (kind === 'cursor' || (kind === 'active' && strokeArea)) { if (this.pendingPartial !== false) this.pendingPartial = true; }
    else this.pendingPartial = false;
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.renderFrame(); });
  }
  renderFrame() {
    const partial = this.pendingPartial === true;
    this.pendingPartial = null;
    this.render(partial);
  }

  // Screen rectangle (device pixels) that changed since the last frame, or null to repaint all.
  partialRect() {
    const d = this.doc, t = this.tools[this.tool];
    if (!d || this.timeline.playing || this.transform || this.gesture || (t && (t.overlay || t.overlayScreen))) return null;
    if (this.canvas.width !== this.lastFrameW || this.canvas.height !== this.lastFrameH) return null;
    const r = emptyRect(), dpr = this.dpr;
    const f = this.engine.takeFrame();
    if (f) {
      const m = this.viewMatrix();
      // pad: 2 document pixels (image filtering reaches neighbours) + 3 screen pixels
      const pad = 2 + Math.max(0, 1.5 / this.view.zoom);
      for (const [x, y] of [[f.x0 - pad, f.y0 - pad], [f.x1 + pad, f.y0 - pad], [f.x0 - pad, f.y1 + pad], [f.x1 + pad, f.y1 + pad]]) growRect(r, (m.a * x + m.c * y + m.e) * dpr, (m.b * x + m.d * y + m.f) * dpr, 3);
    }
    for (const c of [this.lastCursorRect, this.cursorRect()]) if (c) { growRect(r, c.x0, c.y0, 2); growRect(r, c.x1, c.y1, 2); }
    if (!(r.x1 > r.x0 && r.y1 > r.y0)) return { x: 0, y: 0, w: 0, h: 0 };
    const x = Math.max(0, Math.floor(r.x0)), y = Math.max(0, Math.floor(r.y0));
    const w = Math.min(this.canvas.width, Math.ceil(r.x1)) - x, h = Math.min(this.canvas.height, Math.ceil(r.y1)) - y;
    // a big change is cheaper as one full repaint
    if (w * h > this.canvas.width * this.canvas.height * 0.6) return null;
    return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
  }
  // brush outline circle (device pixels), or null when it isn't shown
  cursorRect() {
    const painting = this.active && this.active.id != null;
    if (!this.hover || !(painting ? this.settings.cursorPaint : this.settings.cursor) || !['brush', 'eraser', 'smudge'].includes(this.tool) || this.gesture) return null;
    const b = painting && this.brushFor(this.paintToolName());
    const pr = b && b.sizePressure ? 1 - b.sizePressure + b.sizePressure * clamp(this.hover.pressure || 0.5, 0, 1) : 1;
    const r = Math.max(1.5, (this.getSize() * pr * this.view.zoom) / 2) + 2, dpr = this.dpr;
    return { x0: (this.hover.sx - r) * dpr, y0: (this.hover.sy - r) * dpr, x1: (this.hover.sx + r) * dpr, y1: (this.hover.sy + r) * dpr, sx: this.hover.sx, sy: this.hover.sy, r: r - 2 };
  }

  // Layers below the active group are flattened into one cached image, and so are the
  // layers above it (when they all blend normally). A frame is then ~3 image draws.
  // Caches are built at the resolution the screen can actually show: when zoomed far out
  // on a big canvas they shrink (½, ¼, ⅛), so building and drawing them touches far fewer
  // pixels. The active layer is always drawn at full resolution.
  cacheScale() {
    const k = this.view.zoom * this.dpr;
    if (k >= 0.5) return 1;
    return Math.max(0.125, Math.pow(2, Math.ceil(Math.log2(k * 1.5))));
  }
  cacheCanvas(name, sc) {
    const d = this.doc, w = Math.max(1, Math.round(d.width * sc)), h = Math.max(1, Math.round(d.height * sc));
    let c = this[name];
    if (!c || c.width !== w || c.height !== h) c = this[name] = makeCanvas(w, h);
    const x = c.getContext('2d');
    x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
    x.clearRect(0, 0, c.width, c.height);
    x.setTransform(sc, 0, 0, sc, 0, 0);
    x.imageSmoothingQuality = 'medium';
    return c;
  }
  ensureCaches() {
    const d = this.doc, [gs, ge] = d.activeGroup(), n = d.items.length;
    syncMotion(d, d.playhead); // figures playing a motion take this frame's pose first
    // keep the current resolution during a pinch; re-evaluate when it ends
    const sc = this.gesture && this.cacheSc ? this.cacheSc : this.cacheScale();
    const key = [this.contentVer, gs, ge, n, d.playhead, d.width, d.height, d.bgVisible, d.bg, d.anim.onion.on, sc, d.mode === 'animate' ? d.layers.map((l) => (l.type === '3d' ? `${l.visible}${l._editing}${l._rv}` : '')).join(',') : ''].join('|');
    if (key === this.cacheKey) return;
    this.cacheKey = key; this.cacheSc = sc;
    const below = this.cacheCanvas('belowCache', sc);
    d.composite(below.getContext('2d'), { to: gs, bg: d.bgVisible, underlay: d.mode === 'animate' ? (x) => this.timeline.drawOnion(x) : null });
    this.aboveFlat = d.canFlattenRange(ge, n);
    if (this.aboveFlat && ge < n) {
      const above = this.cacheCanvas('aboveCache', sc);
      d.composite(above.getContext('2d'), { from: ge, bg: false });
    }
    this.group = [gs, ge];
    this.fullDirty = 'all';
  }
  // Whole scene (all layers + paper) at cache resolution: frames that only move the view draw
  // one image instead of re-blending every layer. Strokes patch just their area; other edits
  // rebuild it once things settle (until then frames composite live).
  fullScene() {
    const d = this.doc, dirty = this.fullDirty;
    if (!dirty && this.fullCache) return this.fullCache;
    const sc = this.cacheSc;
    const paint = (x, reg) => {
      const d = this.doc, [gs, ge] = this.group;
      x.drawImage(this.belowCache, 0, 0, d.width, d.height);
      d.composite(x, { from: gs, to: ge, bg: false, preview: (c) => this.previewFor(c), region: reg });
      if (ge < d.items.length) { if (this.aboveFlat && this.aboveCache) x.drawImage(this.aboveCache, 0, 0, d.width, d.height); else d.composite(x, { from: ge, bg: false, region: reg }); }
    };
    if (dirty === 'all' || !this.fullCache || this.fullCache.width !== Math.max(1, Math.round(d.width * sc))) {
      // a full rebuild costs one whole composite: wait until edits pause
      if (!this.fullTimer) this.fullTimer = setTimeout(() => {
        this.fullTimer = 0;
        if (!this.doc || this.engine.active) return;
        this.ensureCaches();
        const c = this.cacheCanvas('fullCache', this.cacheSc);
        paint(c.getContext('2d'), null);
        this.fullDirty = null; this.fullKey = this.cacheKey;
        this.requestRender('view');
      }, 220);
      return null;
    }
    // patch the stroke's area (64 px grid, like partial frames)
    const G = 64, p = 3;
    const x0 = Math.max(0, Math.floor((dirty.x0 - p) / G) * G), y0 = Math.max(0, Math.floor((dirty.y0 - p) / G) * G);
    const x1 = Math.min(d.width, Math.ceil((dirty.x1 + p) / G) * G), y1 = Math.min(d.height, Math.ceil((dirty.y1 + p) / G) * G);
    this.fullDirty = null;
    if (x1 > x0 && y1 > y0) {
      const x = this.fullCache.getContext('2d'), reg = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      x.save(); x.setTransform(sc, 0, 0, sc, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
      x.beginPath(); x.rect(x0, y0, x1 - x0, y1 - y0); x.clip(); x.clearRect(x0, y0, x1 - x0, y1 - y0);
      paint(x, reg);
      x.restore();
    }
    return this.fullCache;
  }
  // a tool changed pixels of the active layer in rect (doc px): patch just that area
  markDirty(r) {
    if (this.fullDirty !== 'all') { const d = this.fullDirty || (this.fullDirty = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }); d.x0 = Math.min(d.x0, r.x); d.y0 = Math.min(d.y0, r.y); d.x1 = Math.max(d.x1, r.x + r.w); d.y1 = Math.max(d.y1, r.y + r.h); }
    this.requestRender('view');
  }
  dropCaches() { clearTimeout(this.fullTimer); this.fullTimer = 0; this.fullDirty = 'all'; this._clipMask = null; for (const k of ['belowCache', 'aboveCache', 'fullCache']) if (this[k]) { this[k].width = this[k].height = 0; this[k] = null; } this.cacheKey = null; }

  previewFor(canvas) {
    const e = this.engine.previewFor(canvas);
    if (e) return e;
    if (this.transform && canvas === this.transform.target.canvas) return this.transform.preview;
    return null;
  }

  render(partial = false) {
    if (!this.doc) return;
    const clip = partial ? this.partialRect() : null;
    if (!clip) this.engine.takeFrame(); // full repaint: the stroke's pending area is covered
    if (clip && (clip.w <= 0 || clip.h <= 0)) return;
    const ctx = this.ctx;
    ctx.save();
    if (clip) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.beginPath(); ctx.rect(clip.x, clip.y, clip.w, clip.h); ctx.clip(); }
    // the changed area in document pixels: clipping groups only rebuild that part
    this.partialDoc = null;
    if (clip) {
      const inv = this.viewMatrix().inverse(), dpr = this.dpr, xs = [], ys = [];
      for (const [x, y] of [[clip.x, clip.y], [clip.x + clip.w, clip.y], [clip.x, clip.y + clip.h], [clip.x + clip.w, clip.y + clip.h]]) { const q = inv.transformPoint({ x: x / dpr, y: y / dpr }); xs.push(q.x); ys.push(q.y); }
      // margin: image filtering when zoomed out reads several document pixels per screen pixel
      const d = this.doc, pad = 3 + Math.ceil(4 / Math.min(1, this.view.zoom));
      const x0 = Math.max(0, Math.floor(Math.min(...xs)) - pad), y0 = Math.max(0, Math.floor(Math.min(...ys)) - pad);
      const x1 = Math.min(d.width, Math.ceil(Math.max(...xs)) + pad), y1 = Math.min(d.height, Math.ceil(Math.max(...ys)) + pad);
      // snap to a 64 px grid so the browser's downscaling filters the tile exactly like the
      // whole image (its reduced-size levels line up with the full canvas)
      const G = 64, ax0 = Math.floor(x0 / G) * G, ay0 = Math.floor(y0 / G) * G;
      const ax1 = Math.min(d.width, Math.ceil(x1 / G) * G), ay1 = Math.min(d.height, Math.ceil(y1 / G) * G);
      this.partialDoc = ax1 > ax0 && ay1 > ay0 ? { x: ax0, y: ay0, w: ax1 - ax0, h: ay1 - ay0 } : null;
    }
    this.renderScene();
    ctx.restore();
    this.lastFrameW = this.canvas.width; this.lastFrameH = this.canvas.height;
  }

  renderScene() {
    const ctx = this.ctx, d = this.doc, v = this.view, dpr = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = this.settings.classicUI ? '#58585c' : '#2a2a2e'; ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    const m = this.viewMatrix();
    ctx.setTransform(dpr * m.a, dpr * m.b, dpr * m.c, dpr * m.d, dpr * m.e, dpr * m.f);
    // paper + cheap shadow (shadowBlur on a big rect is very slow in Safari)
    const px0 = 1 / v.zoom;
    ctx.fillStyle = 'rgba(0,0,0,0.18)'; ctx.fillRect(-3 * px0, -1 * px0, d.width + 6 * px0, d.height + 7 * px0);
    ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.fillRect(-1 * px0, 0, d.width + 2 * px0, d.height + 3 * px0);
    ctx.fillStyle = d.bgVisible ? d.bg : '#ffffff';
    ctx.fillRect(0, 0, d.width, d.height);
    if (!d.bgVisible) {
      if (!this.checker) {
        const c = makeCanvas(16, 16), x = c.getContext('2d');
        x.fillStyle = '#fff'; x.fillRect(0, 0, 16, 16); x.fillStyle = '#d9d9de'; x.fillRect(0, 0, 8, 8); x.fillRect(8, 8, 8, 8);
        this.checker = ctx.createPattern(c, 'repeat');
      }
      this.checker.setTransform && this.checker.setTransform(new DOMMatrix().scale(1 / v.zoom));
      ctx.fillStyle = this.checker; ctx.fillRect(0, 0, d.width, d.height);
    }
    ctx.imageSmoothingEnabled = v.zoom < 2.5;
    // cheap bilinear while navigating; painting keeps the same filtering (frames are partial)
    ctx.imageSmoothingQuality = this.gesture || this.pan1 || this.transform ? 'low' : 'medium';
    if (this.engine.active) this.engine.updatePreview();
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, d.width, d.height); ctx.clip();
    const preview = (c) => this.previewFor(c);
    const overlay = this.engine.active ? (c) => this.engine.overlayFor(c) : null;
    if (this.timeline.playing) {
      // every frame differs during playback: composite directly
      d.composite(ctx, { preview, overlay, bg: d.bgVisible });
    } else {
      this.ensureCaches();
      const [gs, ge] = this.group;
      const full = !this.engine.active && !this.transform ? this.fullScene() : null;
      if (full) ctx.drawImage(full, 0, 0, d.width, d.height);
      else {
        ctx.drawImage(this.belowCache, 0, 0, d.width, d.height);
        d.composite(ctx, { from: gs, to: ge, bg: false, preview, overlay, region: this.partialDoc });
        if (ge < d.items.length) {
          if (this.aboveFlat) ctx.drawImage(this.aboveCache, 0, 0, d.width, d.height);
          else d.composite(ctx, { from: ge, bg: false, region: this.partialDoc });
        }
      }
    }
    ctx.restore();
    // doc-space overlays
    const px = 1 / v.zoom;
    if (d.mode === 'webtoon') Toon.drawGuides(this, ctx, px);
    if (this.symmetry.mode !== 'off') this.drawSymmetryGuide(ctx, px);
    if (d.persp) drawPerspGuide(this, ctx, px);
    if (this.selection && this.selection.active) this.drawSelection(ctx, px);
    const t = this.tools[this.tool];
    t && t.overlay && t.overlay(ctx, px);
    // screen-space overlays
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // brush outline; while painting it shows the size the current pressure produces
    const cr = this.cursorRect();
    if (cr) {
      ctx.beginPath(); ctx.arc(cr.sx, cr.sy, cr.r, 0, Math.PI * 2);
      ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.stroke();
      ctx.beginPath(); ctx.arc(cr.sx, cr.sy, cr.r + 1, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,255,255,0.7)'; ctx.stroke();
    }
    this.lastCursorRect = cr;
    t && t.overlayScreen && t.overlayScreen(ctx);
  }

  drawSymmetryGuide(ctx, px) {
    const d = this.doc, cx = d.width / 2, cy = d.height / 2;
    ctx.save(); ctx.lineWidth = 1.5 * px; ctx.strokeStyle = 'rgba(61,139,255,0.8)'; ctx.setLineDash([8 * px, 6 * px]);
    ctx.beginPath();
    const m = this.symmetry.mode;
    if (m === 'vertical' || m === 'quad') { ctx.moveTo(cx, 0); ctx.lineTo(cx, d.height); }
    if (m === 'horizontal' || m === 'quad') { ctx.moveTo(0, cy); ctx.lineTo(d.width, cy); }
    if (m === 'radial') {
      const n = this.symmetry.count, R = Math.hypot(cx, cy);
      for (let k = 0; k < n; k++) { const a = (k / n) * Math.PI * 2 - Math.PI / 2; ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); }
    }
    ctx.stroke(); ctx.restore();
  }

  drawSelection(ctx, px) {
    const s = this.selection;
    ctx.save();
    // dim the unselected area slightly (rebuilt only when the selection changes)
    if (!this.selTint || this.selTintVer !== s.ver) {
      const c = this.selTint && this.selTint.width === s.w && this.selTint.height === s.h ? this.selTint : makeCanvas(s.w, s.h);
      const x = c.getContext('2d');
      x.globalCompositeOperation = 'copy'; x.fillStyle = 'rgba(40,60,120,0.28)'; x.fillRect(0, 0, s.w, s.h);
      x.globalCompositeOperation = 'destination-out'; x.drawImage(s.mask, 0, 0);
      x.globalCompositeOperation = 'source-over';
      this.selTint = c; this.selTintVer = s.ver;
    }
    ctx.drawImage(this.selTint, 0, 0);
    if (s.vector && s.paths.length) {
      ctx.lineWidth = 1.2 * px;
      for (const [col, off] of [['#000', 0], ['#fff', 5]]) {
        ctx.strokeStyle = col; ctx.setLineDash([5 * px, 5 * px]); ctx.lineDashOffset = off * px;
        ctx.beginPath();
        for (const p of s.paths) tracePath(ctx, p.shape);
        ctx.stroke();
      }
    } else {
      const sm = ctx.imageSmoothingEnabled; ctx.imageSmoothingEnabled = false;
      ctx.drawImage(s.edges(), 0, 0);
      ctx.imageSmoothingEnabled = sm;
    }
    ctx.restore();
  }
  selectionChanged() {
    // remember the latest selection, so a long press on Selection can bring it back after deselecting
    const S = this.selection;
    if (S.active && S.ver !== this._lastSelVer) { this._lastSelVer = S.ver; this.lastSelection = S.snapshot(); }
    this.requestRender('view');
  }
  // undoable change of the selection
  selectionCmd(label, fn, hud) {
    const S = this.selection, before = S.snapshot();
    fn();
    const after = S.snapshot(), app = this;
    this.history.push({ label, bytes: S.w * S.h * 8, undo() { S.restore(before); app.selectionChanged(); app.updateCtxBar(); }, redo() { S.restore(after); app.selectionChanged(); app.updateCtxBar(); }, ser: async () => ({ k: 'sel' }) });
    this.selectionChanged(); this.updateCtxBar();
    if (hud) this.showHud(hud, 700);
  }
  reselect() {
    if (!this.doc) return;
    if (!this.lastSelection || !this.lastSelection.mask) { toast('No earlier selection to bring back'); return; }
    const snap = this.lastSelection;
    this.selectionCmd('Reselect', () => this.selection.restore(snap), 'Reselected');
    if (this.tool !== 'select') this.setTool('select');
  }

  // ───────── fill ─────────
  async fillAt(x, y, color = this.color, tolerance = null) {
    const d = this.doc;
    this.timeline.stop();
    const target = d.getTarget(true);
    if (!target) { toast(d.isLocked(d.activeItem) ? 'This layer is locked' : 'Pick a raster layer to fill'); return; }
    const s = this.settings;
    let ref;
    if (s.fillRef === 'layer') {
      if (!target.matrix) ref = target.canvas;
      else { ref = makeCanvas(d.width, d.height); const r = ref.getContext('2d'); const mm = target.matrix; r.setTransform(mm.a, mm.b, mm.c, mm.d, mm.e, mm.f); r.drawImage(target.canvas, 0, 0); }
    } else if (s.fillRef === 'reference') {
      const hasRef = d.items.some((it) => it.reference);
      if (!hasRef) toast('No reference layer set — using all layers. Mark one in the Layers panel.');
      ref = d.flatten({ bg: false, filter: hasRef ? (it) => it.reference : null });
    } else ref = d.flatten({ bg: false });
    // the flood fill itself runs on a worker core; the UI stays responsive on big canvases
    const w = ref.width, hh = ref.height;
    const src = ref.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, hh).data;
    const sel = this.selection.active ? this.selection.mask : null;
    const region = await fillRegionAsync(src, w, hh, x, y, { tolerance: tolerance ?? s.fillTolerance, gap: s.fillGap, expand: s.fillExpand, color: hexToRgb(color) });
    if (!region || this.doc !== d) return false;
    const fill = regionToCanvas(region, w, hh, color, sel);
    withUndo(this.history, target.canvas, 'Fill', (c) => {
      c.save();
      if (target.matrix) { const inv = target.matrix.inverse(); c.setTransform(inv.a, inv.b, inv.c, inv.d, inv.e, inv.f); }
      c.globalCompositeOperation = target.layer.alphaLock ? 'source-atop' : 'source-over';
      c.drawImage(fill, 0, 0); c.restore();
    }, () => this.requestRender(), target.matrix ? null : fill.bbox);
    this.changed('active');
    this.noteColorUsed(color);
    return true;
  }

  // Painting on a clipping layer: paint that lands outside the base is trimmed away when the
  // stroke ends (setting), so un-clipping the layer later shows no hidden stray strokes.
  // Returns the mask the stroke is limited to (base alpha, combined with any selection).
  clipTrimMask(layer) {
    const d = this.doc, sel = this.selection.active ? this.selection.mask : null;
    if (this.settings.clipTrim === false || !layer || !layer.clip || d.mode === 'animate') return sel;
    const i = d.items.indexOf(layer), bi = i >= 0 ? d.clipBase(i) : -1;
    if (bi < 0) return sel;
    const base = d.items[bi];
    // a plain layer base with no selection is used as the mask directly (no copy per stroke);
    // anything else is built once and reused until the base or the selection changes
    if (base.type !== 'group' && base.canvas && !sel) return base.canvas;
    const members = base.type === 'group' ? d.items.filter((it) => it.groupId === base.id) : [base];
    if (!members.length || members.some((it) => !it.canvas && it.type === 'raster')) return sel;
    const key = base.id + '|' + members.map((it) => (it.canvas ? it.canvas._ver || 0 : 0) + (it.visible ? 'v' : 'h') + it.opacity).join(',') + '|' + (sel ? this.selection.ver : '-') + '|' + d.width + 'x' + d.height;
    const c = this._clipMask;
    if (c && c.key === key) return c.canvas;
    let m;
    if (base.type === 'group') m = d.flatten({ bg: false, filter: (it) => it.groupId === base.id });
    else { m = makeCanvas(d.width, d.height); m.getContext('2d').drawImage(base.canvas, 0, 0); }
    if (sel) { const x = m.getContext('2d'); x.globalCompositeOperation = 'destination-in'; x.drawImage(sel, 0, 0); }
    this._clipMask = { key, canvas: m };
    return m;
  }

  // ───────── tools ─────────
  makeTools() {
    const app = this;
    const paint = (kind) => ({
      coalesced: true,
      down(p) {
        const d = app.doc;
        app.timeline.stop(); // a line belongs to the frame you see, not to one that is passing by
        const target = d.getTarget(true);
        if (target && !canvasAlive(target.canvas)) {
          d.reviveTarget(target).then((ok) => { toast(ok ? 'Memory was full: this drawing was reloaded, you can draw on it again' : 'The iPad is out of memory for this drawing. Close other apps, or delete layers or frames you don’t need', 4500); app.changed(); });
          return false;
        }
        if (!target) {
          const a = d.activeItem;
          toast(!a ? 'Add a layer first' : d.isLocked(a) ? `"${a.name}" is locked — unlock it in the Layers panel` : a.type === '3d' ? '3D layer — use the 3D tool, or Rasterize it to paint on it' : a.type === 'group' ? 'Pick a layer inside the group to paint on' : `"${a.name}" isn't a paint layer — pick or add a raster layer`);
          return false;
        }
        if (!target.layer.visible) toast('Layer is hidden');
        const toolName = kind === 'paint' ? 'brush' : kind === 'erase' ? 'eraser' : 'smudge';
        // border eraser: the eraser paints the layer's border mask (taking the border away there)
        // instead of erasing the drawing
        const beL = kind === 'erase' && app.borderEraser && target.layer.type === 'raster' && !target.cel ? target.layer : null;
        if (kind === 'erase' && app.borderEraser && !beL) toast('The border eraser works on a raster layer');
        if (beL && !beL.border) toast(`"${beL.name}" has no border effect — turn it on in the layer's options`);
        if (kind === 'paint') app.noteColorUsed();
        const tgt = beL ? { ...target, canvas: beL.ensureBorderErase(), layer: { ...beL, opacity: 1, blend: 'source-over', alphaLock: false }, borderMask: true } : target;
        app.engine.begin(tgt, app.brushFor(toolName), {
          ...(beL ? { kind: 'paint', color: '#000000', noFast: true } : {}),
          kind: beL ? 'paint' : kind, color: beL ? '#000000' : app.color, size: app.strokeSize(app.brushFor(toolName), p.type), opacity: beL ? 1 : app.getOpacity(), symmetry: app.symmetry,
          selection: kind === 'paint' ? app.clipTrimMask(target.layer) : app.selection.active ? app.selection.mask : null, simTaper: p.type !== 'pen', viewZoom: app.view.zoom,
          steadyInk: kind === 'paint' && app.settings.steadyInk !== false, solidColor: app.settings.solidColor !== false, pressureFloor: clamp(app.settings.pressureFloor ?? 0.35, 0, 1), liftAmount: app.settings.liftAmount ?? (app.settings.liftEffects ? 1 : 0), blobAmount: app.settings.blobAmount ?? 0,
          onChange: () => app.changed(),
        });
        this.target = target; this.raw = [p]; this.shape = null; this.anchor = p;
        // perspective guide with Snap on: the stroke follows the nearest guide direction
        // (a finger on the screen while drawing = free stroke)
        const g = d.persp;
        this.pSnap = kind !== 'smudge' && !app.engine.mix && g && g.snap && g.visible && app.touchesDown() === 0 ? perspSnapper(app, g, p) : null;
        app.engine.add(p);
        if (!this.pSnap) this.armQuickShape(p);
      },
      armQuickShape(p) {
        clearTimeout(this.qs);
        if (!app.settings.quickShape || kind === 'smudge' || app.engine.mix) return;
        this.qs = setTimeout(() => this.snap(), app.settings.quickShapeDelay);
      },
      move(p) {
        if (!app.engine.active) return;
        if (this.shape) { this.adjustShape(p); return; }
        if (this.pSnap) { for (const q of this.pSnap.feed(p)) { this.raw.push(q); app.engine.add(q); } return; }
        this.raw.push(p);
        app.engine.add(p);
        if (dist(p.sx, p.sy, this.anchor.sx, this.anchor.sy) > 5) { this.anchor = p; this.armQuickShape(p); }
      },
      snap() {
        if (!app.engine.active || this.shape) return;
        const sh = detectShape(this.raw, app.view.zoom);
        if (!sh) return;
        this.shape = sh; this.base = { ...sh };
        this.pressure = app.engine.avgPressure();
        const last = this.raw[this.raw.length - 1];
        this.grab = { x: last.x, y: last.y };
        this.redrawShape();
        // the drawn stroke's pressure along its length, replayed along the clean shape
        const L = [0]; for (let i = 1; i < this.raw.length; i++) L.push(L[i - 1] + dist(this.raw[i].x, this.raw[i].y, this.raw[i - 1].x, this.raw[i - 1].y));
        const tot = L[L.length - 1] || 1;
        this.profile = this.raw.map((q, i) => [L[i] / tot, q.pressure ?? this.pressure]);
        const name = sh.type === 'poly' ? (sh.closed ? (sh.rect ? 'Rectangle' : sh.pts.length === 3 ? 'Triangle' : 'Polygon') : 'Polyline') : sh.type === 'ellipse' ? (sh.rx === sh.ry ? 'Circle' : 'Ellipse') : sh.type === 'arc' ? 'Arc' : 'Line';
        app.showHud(name + ' — keep holding & drag to adjust', 1400);
      },
      adjustShape(p) {
        const sh = this.shape, b = this.base, constrain = app.touchesDown() > 0;
        if (sh.type === 'line' || sh.type === 'arc') {
          let x2 = p.x, y2 = p.y;
          if (constrain && sh.type === 'line') {
            const a = Math.atan2(y2 - b.y1, x2 - b.x1), L = Math.hypot(x2 - b.x1, y2 - b.y1);
            const sa = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
            x2 = b.x1 + Math.cos(sa) * L; y2 = b.y1 + Math.sin(sa) * L;
          }
          sh.x2 = x2; sh.y2 = y2;
        } else if (sh.type === 'poly') {
          // scale about the centre (the corner under the pen follows it)
          const cx = b.pts.reduce((a, q) => a + q.x, 0) / b.pts.length, cy = b.pts.reduce((a, q) => a + q.y, 0) / b.pts.length;
          const k = Math.hypot(p.x - cx, p.y - cy) / (Math.hypot(this.grab.x - cx, this.grab.y - cy) || 1);
          sh.pts = b.pts.map((q) => ({ x: cx + (q.x - cx) * k, y: cy + (q.y - cy) * k }));
        } else if (sh.type === 'ellipse') {
          const k0 = Math.hypot(this.grab.x - b.cx, this.grab.y - b.cy) || 1;
          const k = Math.hypot(p.x - b.cx, p.y - b.cy) / k0;
          sh.rx = b.rx * k; sh.ry = b.ry * k;
          if (constrain) sh.rx = sh.ry = (sh.rx + sh.ry) / 2;
        }
        this.redrawShape();
      },
      redrawShape() {
        const raw = shapePoints(this.shape, this.pressure), prof = this.profile || [[0, this.pressure], [1, this.pressure]];
        const pAt = (f) => { let i = 0; while (i < prof.length - 2 && prof[i + 1][0] < f) i++; const a = prof[i], b = prof[i + 1] || a, t = b[0] > a[0] ? (f - a[0]) / (b[0] - a[0]) : 0; return a[1] + (b[1] - a[1]) * Math.max(0, Math.min(1, t)); };
        const pts = raw.map((q, i) => ({ ...this.target.toLocal(q.x, q.y), p: pAt(i / Math.max(1, raw.length - 1)), t: 0 }));
        app.engine.reshape(pts);
        app.requestRender('active');
      },
      up(p, e) {
        clearTimeout(this.qs);
        // Apple Pencil can lose contact for a moment on a light, fast stroke (iPadOS then sends
        // up + down). Keep the stroke open briefly so it continues instead of starting a new one
        // (which would add a second start / end fade in the middle of the line).
        if (e && e.pointerType === 'pen' && !this.shape && app.engine.active && p) {
          // remember how fast the pen was going: a quick stroke covers a lot of ground in the gap
          this.lastUp = { sx: p.sx, sy: p.sy, t: performance.now(), v: app.engine.speed || 0 };
          clearTimeout(this.joinT);
          this.joinT = setTimeout(() => this.finish(), 110);
          app.pendingStroke = this;
          return;
        }
        this.finish();
      },
      finish() {
        clearTimeout(this.joinT); this.joinT = null;
        if (app.pendingStroke === this) app.pendingStroke = null;
        if (!app.engine.active) return;
        if (this.pSnap) { for (const q of this.pSnap.flush()) { this.raw.push(q); app.engine.add(q); } this.pSnap = null; }
        const cmd = app.engine.end(kind === 'paint' ? 'Stroke' : kind === 'erase' ? 'Erase' : 'Smudge');
        if (cmd) app.history.push(cmd);
        this.shape = null;
        app.changed('active');
      },
      resume(p) { clearTimeout(this.joinT); this.joinT = null; app.pendingStroke = null; this.move(p); },
      cancel() { clearTimeout(this.qs); clearTimeout(this.joinT); if (app.pendingStroke === this) app.pendingStroke = null; app.engine.cancel(); this.shape = null; app.requestRender('active'); },
      bar() { return app.doc && app.doc.mode === 'animate' ? null : null; },
    });

    const tools = {
      brush: paint('paint'),
      eraser: paint('erase'),
      smudge: paint('smudge'),
      eyedropper: {
        down(p) { app.updatePicker(p); },
        move(p) { app.updatePicker(p); },
        up() {
          app.endPicker();
          if (app.oneShotReturn) { const t = app.oneShotReturn; app.oneShotReturn = null; app.setTool(t); }
        },
        cancel() { $('#loupe').hidden = true; },
      },
      // tap to fill; keep holding and slide sideways to change the threshold live (like
      // Procreate's ColorDrop) — each step replaces the previous fill
      fill: {
        down(p) {
          this.p0 = p; this.tol = app.settings.fillTolerance; this.cur = this.tol; this.dragged = false;
          this.job = app.fillAt(p.x, p.y).then((ok) => { this.filled = !!ok; });
        },
        move(p) {
          if (!this.p0) return;
          const dx = p.sx - this.p0.sx;
          if (!this.dragged && Math.abs(dx) < 10) return;
          this.dragged = true;
          this.want = clamp(this.tol + dx / 500, 0, 1);
          app.showHud('Threshold ' + Math.round(this.want * 100) + '%');
          if (this.running) return;
          const step = async () => {
            this.running = true;
            await this.job;
            while (this.want != null && Math.abs(this.want - this.cur) > 0.004) {
              const t = this.want; this.cur = t;
              if (this.filled) { app.history.undo(); }
              this.filled = await app.fillAt(this.p0.x, this.p0.y, app.color, t);
            }
            this.running = false;
          };
          this.job = step();
        },
        async up() {
          if (this.dragged) { await this.job; app.settings.fillTolerance = this.cur; app.applySettings(); }
          this.p0 = null; this.want = null;
        },
        bar() { return UI.fillBar(app); },
      },
      select: UI.selectTool(app),
      transform: UI.transformTool(app),
      liquify: liquifyTool(app),
      move: UI.moveTool(app),
      panel: Toon.panelTool(app),
      '3d': Three3D.tool3d(app),
      balloon: Toon.balloonTool(app),
      persp: perspTool(app),
    };
    for (const k of ['3d', 'transform', 'panel', 'balloon', 'move', 'persp']) if (tools[k]) tools[k].fingers = true;
    return tools;
  }

  // the main colours of an inserted picture become a palette of this project (not the global
  // palettes: the ☆ on it in the Colours panel copies it there)
  pictureP(img, name) {
    if (this.settings.picturePalette === false) return;
    try {
      const colors = Pal.paletteFromSource(img, 12);
      if (!colors.length) return;
      const d = this.doc;
      d.projPalettes.unshift({ id: 'pp' + Date.now().toString(36), name: name || 'Picture', colors, starred: false });
      if (d.projPalettes.length > 24) d.projPalettes.length = 24;
      this.dirtySave = true;
      UI.refreshPalettes && UI.refreshPalettes();
      toast(`Colours of “${name}” saved in this project’s palettes · tap ☆ to keep them for all projects`, 3200);
    } catch { /* unreadable picture: no palette */ }
  }

  // Add an image (File/Blob) as a new layer, scaled to fit.
  // source: File / Blob / canvas / ImageBitmap. opts.private keeps it out of the time-lapse.
  async insertImage(source, opts = {}) {
    const d = this.doc;
    const img = await decodeImage(source);
    const name = opts.name || (source.name ? source.name.replace(/\.[^.]+$/, '') : 'Image');
    const place = (c) => {
      const s = Math.min(1, d.width / img.width, d.height / img.height);
      c.drawImage(img, (d.width - img.width * s) / 2, (d.height - img.height * s) / 2, img.width * s, img.height * s);
    };
    this.pictureP(img, name);
    if (d.mode === 'animate') {
      const t = d.activeItem; if (!t) return;
      const target = d.getTarget(true);
      withUndo(this.history, target.canvas, 'Insert image', place, () => this.requestRender());
      if (opts.private) t.private = true;
      this.changed();
      return;
    }
    if (!this.canAddRaster()) return;
    const l = new Layer(d.width, d.height, { name: opts.private ? '🔒 ' + name : name, private: !!opts.private, panelMask: d.mode === 'webtoon' });
    place(l.canvas.getContext('2d'));
    UI.insertLayer(this, l);
    if (opts.private) toast('Private: this layer never appears in the time-lapse');
    this.setTool('transform');
  }

}

// Blob/File → drawable image. createImageBitmap first; WebKit sometimes rejects camera JPEGs
// there, so fall back to an <img> element (which also honours EXIF orientation).
async function decodeImage(source) {
  if (!(source instanceof Blob)) return source;
  try { return await createImageBitmap(source); } catch { /* fall back */ }
  const url = URL.createObjectURL(source);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const c = makeCanvas(img.naturalWidth, img.naturalHeight); c.getContext('2d').drawImage(img, 0, 0);
    return c;
  } catch { throw new Error('this image format can’t be read'); }
  finally { URL.revokeObjectURL(url); }
}

// Out of canvas memory while creating a layer → explain instead of failing silently
const oom = (e) => {
  const m = (e && (e.message || (e.reason && e.reason.message))) || '';
  if (!m.includes('OUT_OF_MEMORY')) return;
  e.preventDefault && e.preventDefault();
  toast("This iPad is out of canvas memory for another layer — merge or delete layers, or lower Settings › Memory budget.", 4500);
};
window.addEventListener('error', oom);
window.addEventListener('unhandledrejection', oom);

// keys and setup kept in the iOS Keychain come back before anything reads them (fresh install)
const restoredKeys = await Keys.restore();
const app = new App();
window.inkwell = app;
// files opened from outside the app (iPad: Files, Safari downloads, "Open in…") — see SceneDelegate
async function drainOpened() {
  const list = window.__inkwellOpen || [];
  window.__inkwellOpen = [];
  const files = [];
  for (const it of list) {
    try { const blob = await (await fetch(it.url)).blob(); files.push(new File([blob], it.name, { type: blob.type })); }
    catch (e) { toast(`Couldn’t open ${it.name}`); }
  }
  if (files.length) { toast('Importing ' + files.map((f) => f.name).join(', ') + '…', 2500); await UI.handleFiles(app, files); }
}
window.addEventListener('inkwellopen', drainOpened);
window.inkwellReady = true;
drainOpened();
app.init();
if (restoredKeys) setTimeout(() => toast('Your keys, cloud backup and settings were restored from the Keychain', 4000), 1500);
