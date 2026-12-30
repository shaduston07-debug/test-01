// Animation studio: multi-track timeline (each track = flipbook drawings + keyframed motion),
// live "performance" motion capture, onion skinning, and GIF / video / PNG export.
import { $, h, clamp, toast, dialog, field, switchRow, seg, makeCanvas, canvasAlive, canvasToBlob, download } from './util.js';
import { ICONS } from './icons.js';
import { encodeGif } from './gif.js';
import * as UI from './ui.js';
import { Track } from './doc.js';
import { hooks, motionLen, motionEnd } from './motion.js';
import * as store from './storage.js';

const CELL = 28;                                   // a frame in the tracks
const CARD = 52, HOLD = 16, GAP = 6, ADDW = 44;    // the filmstrip: card height, a held frame, space, the + card

// does a drawing have any paint? cached per canvas until it changes (history bumps _ver)
function hasInk(c) {
  if (!c) return false;
  const v = c._ver || 0;
  if (c._inkVer === v && c._ink != null) return c._ink;
  let ink = false;
  try {
    const d = new Uint32Array(c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data.buffer);
    for (let i = 0; i < d.length; i++) if (d[i] >>> 24) { ink = true; break; } // alpha byte (little-endian RGBA)
  } catch { ink = true; }
  c._ink = ink; c._inkVer = v;
  return ink;
}

export class Timeline {
  constructor(app) {
    this.app = app;
    this.el = $('#timeline');
    this.playing = false;
    this.recording = false;
    this.thumbs = new Map(); this.segs = [];
    // while a line is being drawn the bar steps back, so nothing sits on the picture
    const view = $('#view'), busy = (on) => document.body.classList.toggle('tl-drawing', on);
    if (view) { view.addEventListener('pointermove', (e) => { if (e.buttons && !this.el.hidden && app.active) busy(true); }); for (const t of ['pointerup', 'pointercancel']) view.addEventListener(t, () => busy(false)); }
  }
  get doc() { return this.app.doc; }

  mount(show) {
    this.stop();
    this.el.hidden = !show;
    this.thumbs.clear(); this.closeBubble(); this.height = 0; document.body.classList.remove('tl-drawing');
    if (show) this.build();
  }

  // The bar has three sizes, like a sheet: a pill (play, step, add), the filmstrip (big pictures
  // of the drawings on one track) and the full tracks. The handle on top, or its buttons, switch.
  get size() { return store.prefs.get('tlSmall', false) ? 'pill' : store.prefs.get('tlView', 'strip'); }
  setSize(s) {
    if (s === this.size) return;
    if (s === 'pill') store.prefs.set('tlSmall', true); else { store.prefs.set('tlSmall', false); store.prefs.set('tlView', s); }
    this.build();
  }

  build() {
    const a = this.doc.anim, size = this.size, el = this.el;
    this.closeBubble(); el.innerHTML = ''; this.film = this.grid = this.names = this.playheadEl = this.bead = null; this.filmSig = '';
    el.className = 'tl-' + size + (size === 'pill' ? ' collapsed' : '');
    document.body.classList.toggle('tl-collapsed', size === 'pill');
    const icon = (ic, label, fn, cls = '', title = label) => h('button', { class: 'tl-ib ' + cls, onclick: fn, title, 'aria-label': title }, h('i', { html: ICONS[ic] }), label && size === 'strip' ? h('small', {}, label) : null);
    const text = (label, fn, title = '', cls = '') => h('button', { class: 'cb-btn ' + cls, onclick: fn, title }, label);
    const t3 = () => this.app.tools['3d'];
    this.playBtn = h('button', { class: 'tl-play', title: 'Play / pause', 'aria-label': 'Play / pause', onclick: () => this.toggle() });
    this.frameLbl = h('span', { class: 'tl-frame' });
    const step = h('div', { class: 'tl-step' }, h('button', { title: 'Previous frame', 'aria-label': 'Previous frame', html: ICONS.prev, onclick: () => this.step(-1) }), this.frameLbl, h('button', { title: 'Next frame', 'aria-label': 'Next frame', html: ICONS.next, onclick: () => this.step(1) }));
    this.onionBtn = icon('onion', 'Onion', () => { a.onion.on = !a.onion.on; this.syncHead(); this.app.requestRender(); this.app.changed(); }, 'tl-onion', 'Onion skin: see the drawings before and after');
    const add = (label) => h('button', { class: 'tl-add', onclick: () => this.addFrame(), title: 'New blank drawing on the next frame', 'aria-label': 'Add a frame' }, h('i', { html: ICONS.plus }), label ? h('span', {}, label) : null);
    const more = icon('more', 'More', () => this.moreMenu(more), 'tl-more', 'Speed, loop, onion skin, export');
    const fold = icon(size === 'pill' ? 'up' : 'down', '', () => this.setSize(size === 'pill' ? store.prefs.get('tlView', 'strip') : 'pill'), 'tl-collapse', size === 'pill' ? 'Show the animation bar' : 'Minimise the animation bar (collapse)');
    this.fpsBtn = h('button', { class: 'tl-chip', title: 'Speed (frames per second)', onclick: () => this.moreMenu(this.fpsBtn) });
    this.recBtn = h('button', { class: 'tl-chip rec', title: 'Perform is armed: play, then drag the canvas. Tap to switch it off', onclick: () => this.toggleRecord() }, '● Perform');

    if (size === 'pill') el.append(this.playBtn, step, this.recBtn, add(''), fold);
    else el.append(this.handle());
    if (size === 'strip') {
      this.trackBtn = h('button', { class: 'tl-chip', title: 'Which track you draw on', onclick: () => this.trackMenu(this.trackBtn) });
      this.film = h('div', { class: 'tl-film' });
      el.append(h('div', { class: 'tl-main' },
        h('div', { class: 'tl-left' }, this.playBtn, h('div', { class: 'tl-meta' }, step, h('div', { class: 'tl-chips' }, this.fpsBtn, this.trackBtn, this.recBtn))),
        this.film,
        h('div', { class: 'tl-acts' }, add(''), this.onionBtn, icon('person', 'Motion', () => t3().addMotion(), 'tl-motion', '＋ Motion: a 3D figure plays a motion, like a video to draw over'), icon('tracks', 'Tracks', () => this.setSize('tracks'), '', 'All tracks, 3D figures and camera shots'), more, fold)));
    }
    if (size === 'tracks') {
      this.holdLbl = h('span', {});
      this.names = h('div', { class: 'tl-names' });
      this.grid = h('div', { class: 'tl-grid' });
      this.grid.addEventListener('scroll', () => { this.names.scrollTop = this.grid.scrollTop; });
      el.append(h('div', { class: 'tl-head' }, this.playBtn, step, this.fpsBtn, this.recBtn, add('Frame'),
        icon('copy', '', () => this.dupFrame(), '', 'Duplicate this drawing'),
        h('div', { class: 'tl-hold', title: 'How many frames this drawing stays' }, h('button', { 'aria-label': 'Hold one frame less', onclick: () => this.hold(-1) }, '−'), this.holdLbl, h('button', { 'aria-label': 'Hold one frame more', onclick: () => this.hold(1) }, '+')),
        icon('trash', '', () => this.delFrame(), '', 'Delete this drawing'),
        h('span', { class: 'tl-gapper' }), this.onionBtn,
        text('＋ Motion', () => t3().addMotion(), 'A 3D figure plays a motion on the timeline, like a video to draw over'),
        text('Shots', () => t3().shotsDialog(), 'Camera shots for the 3D figures: cuts, angles and film camera moves'),
        text('＋ Track', () => this.addTrack(), 'Another track, for a background or a second character'),
        more, icon('film', '', () => this.setSize('strip'), '', 'Back to the filmstrip'), fold),
      h('div', { class: 'tl-body' }, this.names, this.grid));
    }
    this.syncHead();
    this.refresh();
    this.measure();
  }

  // the space the bar takes: the other bars stay above it, and an untouched view fits itself again
  measure() {
    if (!this.sizer) { this.sizer = new ResizeObserver(() => this.measure()); this.sizer.observe(this.el); }
    const n = this.el.hidden ? 0 : this.el.offsetHeight; if (!n || n === this.height) return;
    this.height = n; document.body.style.setProperty('--tl-h', n + 8 + 'px');
    if (!this.app.engine.active) this.app.refit();
  }

  // drag the handle up for the tracks and down for the pill; a tap goes between strip and tracks
  handle() {
    const g = h('button', { class: 'tl-handle', title: 'Drag up for all tracks, down to minimise', 'aria-label': 'Resize the animation bar' }); let y0 = null;
    g.addEventListener('pointerdown', (e) => { y0 = e.clientY; g.setPointerCapture(e.pointerId); });
    g.addEventListener('pointercancel', () => { y0 = null; });
    g.addEventListener('pointerup', (e) => {
      if (y0 == null) return; const dy = e.clientY - y0, s = this.size; y0 = null;
      if (Math.abs(dy) < 10) this.setSize(s === 'strip' ? 'tracks' : 'strip'); else if (dy < 0) this.setSize('tracks'); else this.setSize(s === 'tracks' ? 'strip' : 'pill');
    });
    return g;
  }

  // the frame after the last thing there is to see on any track
  contentEnd() { const d = this.doc; return Math.max(1, motionEnd(d), ...d.tracks.flatMap((t) => t.cels.map((c) => c.start + c.dur))); }

  syncHead() {
    const a = this.doc.anim, d = this.doc, f = d.playhead;
    this.onionBtn.classList.toggle('on', a.onion.on);
    this.recBtn.hidden = !this.recording;
    this.playBtn.innerHTML = this.playing ? ICONS.pause : ICONS.play;
    this.frameLbl.replaceChildren(h('b', {}, String(f + 1)), ` / ${Math.max(this.contentEnd(), f + 1)}`);
    this.fpsBtn.textContent = a.fps + ' fps';
    const t = d.activeItem, cel = t && t.celAt && t.celAt(f);
    if (this.trackBtn) { this.trackBtn.hidden = d.tracks.length < 2; this.trackBtn.textContent = (t ? t.name : 'Track') + ' ▾'; }
    if (this.holdLbl) this.holdLbl.textContent = 'Hold ' + (cel ? cel.dur : '–');
  }

  refreshSoon() {
    if (this.el.hidden) return;
    clearTimeout(this.rt);
    this.rt = setTimeout(() => {
      if (!this.doc) return;
      // update the thumbnail of the drawing that was just edited
      const tr = this.doc.activeItem;
      const cel = tr && tr.celAt && tr.celAt(this.doc.playhead);
      if (cel) this.thumbs.delete(cel.id);
      this.refresh();
    }, 220);
  }

  thumb(cel) {
    const d = this.doc, ver = (cel.canvas._ver || 0) + (d.bgVisible ? d.bg : '');
    let t = this.thumbs.get(cel.id);
    if (!t || t._for !== ver) {
      const hgt = CARD * 2, w = Math.max(1, Math.round(hgt * d.width / d.height)); // twice the size: sharp on an iPad
      t = makeCanvas(w, hgt); t._for = ver;
      const x = t.getContext('2d'); x.fillStyle = d.bgVisible ? d.bg : '#fff'; x.fillRect(0, 0, w, hgt); x.imageSmoothingQuality = 'high'; x.drawImage(cel.canvas, 0, 0, w, hgt);
      this.thumbs.set(cel.id, t);
    }
    return t;
  }

  // ── the filmstrip: the active track's drawings as cards; a held drawing gets a longer card ──
  filmTrack() { const d = this.doc, t = d.activeItem; return t && t.type === 'track' ? t : d.tracks[0]; }
  xOf(f) { const s = this.segs.find((q) => f < q.f + q.n) || this.segs[this.segs.length - 1]; if (!s) return 0; const i = Math.min(f - s.f, s.n); return s.x + (s.cel ? (i ? s.pic + (i - 1) * HOLD : 0) : i * HOLD); }
  wOf(f) { const s = this.segs.find((q) => f < q.f + q.n); return s && s.cel && f === s.f ? s.pic : HOLD; }
  frameAt(x) { for (const s of this.segs) if (x < s.x + s.w + GAP) { const u = x - s.x; return s.f + (s.cel ? (u < s.pic ? 0 : clamp(1 + Math.floor((u - s.pic) / HOLD), 0, s.n - 1)) : clamp(Math.floor(u / HOLD), 0, s.n - 1)); } const l = this.segs[this.segs.length - 1]; return l ? l.f + l.n - 1 : 0; }

  refreshFilm() {
    const d = this.doc, t = this.filmTrack(), film = this.film; if (!t) { film.replaceChildren(); return; }
    const pic = clamp(Math.round(CARD * d.width / d.height), 34, 92), end = Math.max(this.contentEnd(), d.playhead + 1), segs = []; let x = 6, f = 0;
    const cels = [...t.cels].sort((p, q) => p.start - q.start), push = (n, cel) => { const w = cel ? pic + (n - 1) * HOLD : n * HOLD; segs.push({ f, n, cel, x, w, pic }); x += w + GAP; f += n; };
    for (const c of cels) { if (c.start > f) push(c.start - f, null); push(c.dur, c); }
    const last = segs.length && segs[segs.length - 1].cel ? x : null; if (end > f) push(end - f, null);
    const clips = d.layers.filter((L) => L.type === '3d' && L.scene3d).flatMap((L) => L.scene3d.objects.filter((o) => o.motion).map((o) => ({ L, o })));
    const sig = JSON.stringify([d.id, t.id, pic, segs.map((s) => [s.f, s.n, s.cel && s.cel.id]), clips.map(({ o, L }) => [o.id, o.motion.start, o.motion.title, motionLen(o.motion, d.anim.fps), L.visible, o.hidden])]);
    if (sig !== this.filmSig) {
      this.filmSig = sig; this.segs = segs; this.closeBubble(); const left = film.scrollLeft;
      const inner = h('div', { class: 'tl-filmin' + (clips.length ? ' has3d' : ''), style: { width: x + ADDW + 8 + 'px' } });
      for (const { L, o } of clips) { const m = o.motion, e = Math.min(end, m.start + motionLen(m, d.anim.fps)); inner.append(h('button', { class: 'tl-mot' + (L.visible && !o.hidden ? '' : ' off'), title: 'Trim, speed and time-lapse', style: { left: this.xOf(m.start) + 'px', width: Math.max(24, this.xOf(e - 1) + this.wOf(e - 1) - this.xOf(m.start)) + 'px' }, onclick: () => this.app.tools['3d'].motionDialog(L, o.id) }, h('span', {}, m.title))); }
      for (const s of segs) inner.append(s.el = s.cel ? this.card(t, s) : h('button', { class: 'tl-gap', title: 'Empty: draw here, or tap to go to this frame', style: { left: s.x + 'px', width: s.w + 'px' }, onclick: (e) => this.setFrame(s.f + clamp(Math.floor((e.clientX - s.el.getBoundingClientRect().left) / HOLD), 0, s.n - 1)) }));
      if (last == null || end === (cels.length ? cels[cels.length - 1].start + cels[cels.length - 1].dur : 0)) inner.append(h('button', { class: 'tl-next', title: 'Add a frame at the end', 'aria-label': 'Add a frame at the end', style: { left: x + 'px', width: ADDW + 'px' }, html: ICONS.plus, onclick: () => { if (cels.length) this.setFrame(cels[cels.length - 1].start + cels[cels.length - 1].dur - 1); this.addFrame(); } }));
      this.bead = h('i', { class: 'tl-bead' });
      inner.append(this.scrubber(), this.bead);
      film.replaceChildren(inner); film.scrollLeft = left; this.onCard = null;
    } else for (const s of this.segs) if (s.cel) { const c = this.thumb(s.cel); if (s.el.firstChild !== c) s.el.firstChild.replaceWith(c); }
    this.mark();
  }

  card(t, s) {
    const el = h('div', { class: 'tl-card', style: { left: s.x + 'px', width: s.w + 'px' } }, this.thumb(s.cel));
    el.style.setProperty('--pic', s.pic + 'px');
    if (s.n > 1) el.append(h('span', { class: 'tl-tail' }, ...Array.from({ length: Math.min(60, s.n - 1) }, () => h('i', {}))), h('span', { class: 'tl-x' }, '×' + s.n));
    el.append(h('span', { class: 'tl-no' }, String(s.f + 1)));
    const grip = h('span', { class: 'tl-grip', title: 'Drag to hold this drawing longer' });
    this.bindGrip(grip, t, s.cel, HOLD, (n) => { el.style.width = s.pic + (n - 1) * HOLD + 'px'; });
    el.append(grip);
    // tap: go there (tap the drawing you are on for its tools); press and hold, then drag: move it
    let st = null, hold = 0; const stopScroll = (e) => { if (st && st.up) e.preventDefault(); };
    const drop = () => { clearTimeout(hold); el.classList.remove('lift'); el.style.transform = ''; for (const q of this.segs) if (q.el) q.el.style.translate = ''; st = null; };
    el.addEventListener('touchmove', stopScroll, { passive: false });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('pointerdown', (e) => {
      if (e.target === grip) return; st = { x: e.clientX, id: e.pointerId, i: -1 };
      hold = setTimeout(() => { if (!st) return; st.up = true; try { el.setPointerCapture(st.id); } catch { /* gone */ } el.classList.add('lift'); this.closeBubble(); }, 320);
    });
    el.addEventListener('pointermove', (e) => {
      if (!st) return; const dx = e.clientX - st.x; if (!st.up) { if (Math.abs(dx) > 8) { clearTimeout(hold); if (e.pointerType === 'mouse') { st.up = true; el.setPointerCapture(st.id); el.classList.add('lift'); } } return; }
      el.style.transform = `translate(${dx}px, -5px) scale(1.05)`;
      const cards = this.segs.filter((q) => q.cel), me = cards.indexOf(s), mid = s.x + s.w / 2 + dx; let to = me;
      for (let i = 0; i < cards.length; i++) { const m = cards[i].x + cards[i].w / 2; if (i < me && mid < m) { to = i; break; } if (i > me && mid > m) to = i; }
      st.i = to; cards.forEach((q, i) => { if (q !== s) q.el.style.translate = (i > me && i <= to ? -(s.w + GAP) : i < me && i >= to ? s.w + GAP : 0) + 'px'; });
    });
    el.addEventListener('pointercancel', drop);
    el.addEventListener('pointerup', (e) => {
      if (!st) return; const q = st, cards = this.segs.filter((k) => k.cel), me = cards.indexOf(s); drop();
      if (q.up) { if (q.i >= 0 && q.i !== me) this.moveCel(t, s.cel, q.i); return; }
      if (Math.abs(e.clientX - q.x) > 8) return;
      const u = e.clientX - el.getBoundingClientRect().left, f = s.f + (u < s.pic ? 0 : clamp(1 + Math.floor((u - s.pic) / HOLD), 0, s.n - 1)), here = this.doc.playhead >= s.f && this.doc.playhead < s.f + s.n;
      if (this.playing) this.stop();
      if (here && (u < s.pic || f === this.doc.playhead)) this.bubble ? this.closeBubble() : this.openBubble(el, s.pic); else { this.closeBubble(); this.setFrame(f); }
    });
    return el;
  }

  // the numbers under the cards are the scrubber: slide along them to flip through the drawings
  scrubber() {
    const z = h('div', { class: 'tl-scrub', title: 'Slide to flip through the drawings' }); let on = false;
    const go = (e) => { const r = this.film.getBoundingClientRect(); if (e.clientX > r.right - 24) this.film.scrollLeft += 12; else if (e.clientX < r.left + 24) this.film.scrollLeft -= 12; const f = this.frameAt(e.clientX - r.left + this.film.scrollLeft); if (f !== this.doc.playhead) this.setFrame(f, true); };
    z.addEventListener('pointerdown', (e) => { if (this.playing) this.stop(); this.closeBubble(); on = this.scrubbing = true; z.setPointerCapture(e.pointerId); go(e); });
    z.addEventListener('pointermove', (e) => on && go(e));
    const end = () => { if (!on) return; on = this.scrubbing = false; this.setFrame(this.doc.playhead); };
    z.addEventListener('pointerup', end); z.addEventListener('pointercancel', end);
    return z;
  }

  // the playhead moved: the card it is on lights up, the bead slides under its frame
  mark() {
    if (!this.film || !this.segs || !this.bead) return;
    const f = this.doc.playhead, x = this.xOf(f), w = this.wOf(f), s = this.segs.find((q) => f < q.f + q.n), el = s && s.el;
    if (el !== this.onCard) { if (this.onCard) this.onCard.classList.remove('on'); if (el) el.classList.add('on'); this.onCard = el; }
    this.bead.style.transform = `translateX(${x}px)`; this.bead.style.width = w + 'px';
    const v = this.film; if (this.scrubbing) return;
    if (x < v.scrollLeft + 12 || x + w > v.scrollLeft + v.clientWidth - 12) v.scrollTo({ left: this.playing ? x - 12 : x + w / 2 - v.clientWidth / 2, behavior: this.playing || !v.scrollLeft && x < v.clientWidth ? 'auto' : 'smooth' });
  }

  // ── the tools for one drawing, right above it ──
  openBubble(card, pic) {
    this.closeBubble(); const t = this.track(), cel = t && t.celAt(this.doc.playhead); if (!cel) return;
    const n = h('b', {}, String(cel.dur)), b = (ic, label, fn, cls = '') => h('button', { class: cls, onclick: () => { this.closeBubble(); fn(); } }, h('i', { html: ICONS[ic] }), h('small', {}, label));
    const hold = (dir) => { const cur = t.celAt(this.doc.playhead); if (!cur) return; this.keepBubble = true; this.hold(dir); this.keepBubble = false; n.textContent = cur.dur; place(); };
    const el = this.bubble = h('div', { class: 'tl-bub glass' }, b('copy', 'Duplicate', () => this.dupFrame()), b('plus', 'Add after', () => this.addFrame()),
      h('div', { class: 'tl-bhold' }, h('div', {}, h('button', { 'aria-label': 'Hold one frame less', onclick: () => hold(-1) }, '−'), n, h('button', { 'aria-label': 'Hold one frame more', onclick: () => hold(1) }, '+')), h('small', {}, 'Hold frames')),
      b('trash', 'Delete', () => this.delFrame(), 'del'), h('span', { class: 'tl-barrow' }));
    this.app.overlayUI = this.app.overlayUI || $('#overlay-ui'); this.app.overlayUI.append(el);
    const place = () => { const c = this.segs.find((q) => q.cel === cel); if (!c || !c.el.isConnected) return; const r = c.el.getBoundingClientRect(), W = el.offsetWidth, m = r.left + pic / 2, x = clamp(m - W / 2, 8, innerWidth - W - 8); el.style.left = x + 'px'; el.style.bottom = innerHeight - this.el.getBoundingClientRect().top + 6 + 'px'; el.lastChild.style.left = clamp(m - x, 20, W - 20) + 'px'; };
    place();
    this.bubbleOff = (e) => { if (!el.contains(e.target) && !(e.target.closest && e.target.closest('.tl-card.on'))) this.closeBubble(); };
    document.addEventListener('pointerdown', this.bubbleOff, true);
  }
  closeBubble() { if (!this.bubble || this.keepBubble) return; this.bubble.remove(); this.bubble = null; document.removeEventListener('pointerdown', this.bubbleOff, true); }

  // drag the right edge of a drawing: it stays on screen for more or fewer frames
  bindGrip(grip, t, cel, unit, show) {
    let st = null;
    grip.addEventListener('pointerdown', (e) => { e.stopPropagation(); if (this.playing) this.stop(); grip.setPointerCapture(e.pointerId); st = { x: e.clientX, n: cel.dur }; });
    grip.addEventListener('pointermove', (e) => { if (!st) return; e.stopPropagation(); const n = Math.max(1, cel.dur + Math.round((e.clientX - st.x) / unit)); if (n !== st.n) { st.n = n; show(n); this.app.showHud(n === 1 ? '1 frame' : `Hold ${n} frames`); } });
    grip.addEventListener('pointercancel', () => { st = null; show(cel.dur); });
    grip.addEventListener('pointerup', (e) => { if (!st) return; e.stopPropagation(); const n = st.n; st = null; if (n !== cel.dur) this.holdTo(t, cel, n); });
  }

  // which track the strip shows (and you draw on)
  trackMenu(anchor) {
    const d = this.doc;
    UI.openPopover(anchor, { title: 'Draw on', width: 260, body: h('div', {}, ...[...d.tracks].reverse().map((t) => h('button', { class: 'menu-item', onclick: () => { UI.closePopover(); d.active = d.tracks.indexOf(t); this.app.updateCtxBar(); this.refresh(); this.syncHead(); this.app.requestRender(); } }, h('span', { style: { width: '20px' } }, d.activeItem === t ? '✓' : ''), t.name, h('small', {}, `${t.cels.length} drawing${t.cels.length === 1 ? '' : 's'}`))),
      h('button', { class: 'menu-item', onclick: () => { UI.closePopover(); this.addTrack(); } }, h('i', { html: ICONS.plus }), 'New track')) });
  }

  // everything you set once and then leave alone
  moreMenu(anchor) {
    const a = this.doc.anim, o = a.onion, app = this.app, r = () => app.requestRender(), go = (fn) => () => { UI.closePopover(); fn(); }, item = (ic, label, fn, sub) => h('button', { class: 'menu-item', onclick: go(fn) }, h('i', { html: ICONS[ic] }), label, sub ? h('small', {}, sub) : null), t3 = app.tools['3d'];
    const secs = h('span', { class: 'hint' }), said = () => { const n = this.contentEnd(); secs.textContent = `${n} frame${n === 1 ? '' : 's'} play in ${(n / a.fps).toFixed(1)} s`; };
    const speeds = [...new Set([4, 6, 8, 10, 12, 15, 24, 30, 60, a.fps])].sort((x, y) => x - y), len = h('input', { class: 'text-in', type: 'number', value: a.length, style: { width: '84px' }, 'aria-label': 'Length in frames' });
    len.onchange = () => { a.length = clamp(parseInt(len.value) || a.length, this.contentEnd(), 5000); len.value = a.length; this.refresh(); app.changed(); };
    said();
    UI.openPopover(anchor, { title: 'Animation', width: 360, body: h('div', { class: 'tl-moremenu' },
      h('div', { class: 'menu-section' }, 'Frames per second'), seg(speeds.map((f) => [f, String(f)]), a.fps, (f) => { a.fps = f; said(); this.syncHead(); this.refresh(); app.changed(); }), secs,
      h('div', { class: 'menu-section' }, 'When it ends'), seg([['loop', 'Loop'], ['pingpong', 'Back and forth'], ['once', 'Stop']], a.loop, (v) => { a.loop = v; app.changed(); }),
      h('div', { class: 'menu-section' }, 'Onion skin'), switchRow('See the drawings around this one', o.on, (v) => { o.on = v; this.syncHead(); r(); app.changed(); }),
      field('Before (red)', { min: 0, max: 8, step: 1, value: o.before, fmt: (v) => v, onInput: (v) => { o.before = v; r(); } }), field('After (green)', { min: 0, max: 8, step: 1, value: o.after, fmt: (v) => v, onInput: (v) => { o.after = v; r(); } }), field('Strength', { min: 0.05, max: 1, step: 0.01, value: o.opacity, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { o.opacity = v; r(); } }),
      h('div', { class: 'menu-section' }, 'Add'), item('person', 'Motion', () => t3.addMotion(), '3D figure'), item('camera', 'Camera shots', () => t3.shotsDialog(), 'for 3D figures'), item('tracks', 'Track', () => this.addTrack()),
      switchRow('● Perform: record moves live', this.recording, () => this.toggleRecord()), h('div', { class: 'toggle-row' }, h('span', {}, 'Length of the timeline'), len),
      h('div', { class: 'menu-section' }, 'Export'), item('image', 'GIF', () => this.exportGif(), 'loops everywhere'), item('video', 'Video', () => this.exportVideo(), 'MP4 / WebM'), item('layers', 'PNG frames', () => this.exportFrames(), '.zip')) });
  }

  refresh() {
    if (this.el.hidden || !this.doc || !this.playBtn) return;
    if (this.holdRefresh) { clearTimeout(this.rt); this.rt = setTimeout(() => this.refresh(), 300); return; } // an opacity slider is being dragged
    const d = this.doc, a = d.anim;
    a.length = Math.max(a.length, ...d.tracks.flatMap((t) => t.cels.map((c) => c.start + c.dur)), 1);
    if (this.film) this.refreshFilm();
    if (this.grid) this.refreshTracks();
    this.syncHead();
  }

  refreshTracks() {
    const d = this.doc, a = d.anim;
    const scrollL = this.grid.scrollLeft, scrollT = this.grid.scrollTop;
    this.names.innerHTML = ''; this.grid.innerHTML = '';
    this.names.append(h('div', { class: 'tl-ruler-pad' }));
    const inner = h('div', { class: 'tl-inner', style: { width: a.length * CELL + 60 + 'px' } });
    const ruler = h('div', { class: 'tl-ruler' }), E = this.contentEnd();
    ruler.append(h('i', { class: 'tl-used', style: { width: E * CELL + 'px' } }));
    for (let f = 0; f < a.length; f++) if (f === 0 || (f + 1) % 5 === 0) ruler.append(h('span', { style: { left: f * CELL + 'px' } }, f + 1));
    const scrub = (e) => { const r = ruler.getBoundingClientRect(); this.setFrame(Math.floor((e.clientX - r.left) / CELL), true); };
    let scrubbing = false;
    ruler.addEventListener('pointerdown', (e) => { scrubbing = this.scrubbing = true; ruler.setPointerCapture(e.pointerId); scrub(e); });
    ruler.addEventListener('pointermove', (e) => scrubbing && scrub(e));
    const endScrub = () => { if (!scrubbing) return; scrubbing = this.scrubbing = false; this.refresh(); this.app.updateCtxBar(); this.app.requestRender(); };
    ruler.addEventListener('pointerup', endScrub); ruler.addEventListener('pointercancel', endScrub);
    inner.append(ruler);
    for (let i = d.tracks.length - 1; i >= 0; i--) {
      const t = d.tracks[i], on = i === d.active;
      const vis = h('button', { class: 'layer-vis' + (t.visible ? ' on' : ''), title: 'Show this track', onclick: (e) => { e.stopPropagation(); t.visible = !t.visible; this.app.changed(); this.refresh(); } });
      this.names.append(h('div', { class: 'tl-name' + (on ? ' on' : ''), onclick: () => { d.active = i; this.app.updateCtxBar(); this.refresh(); this.app.requestRender(); } }, vis, h('b', {}, t.name)));
      const row = h('div', { class: 'tl-row' + (on ? ' on' : '') + (t.visible ? '' : ' off') });
      row.addEventListener('pointerdown', (e) => {
        if (e.target !== row) return;
        const r = row.getBoundingClientRect();
        d.active = i; this.setFrame(Math.floor((e.clientX - r.left) / CELL));
        this.app.updateCtxBar();
      });
      const cur = t.celAt(d.playhead);
      for (const c of t.cels) {
        const el = h('div', { class: 'tl-cel' + (on && c === cur ? ' on' : ''), style: { left: c.start * CELL + 1 + 'px', width: c.dur * CELL - 2 + 'px' } }, this.thumb(c));
        this.bindCelDrag(el, t, c, i);
        if (on && c === cur) { const grip = h('span', { class: 'tl-grip', title: 'Drag to hold this drawing longer' }); this.bindGrip(grip, t, c, CELL, (n) => { el.style.width = n * CELL - 2 + 'px'; }); el.append(grip); }
        row.append(el);
      }
      for (const k of t.keys) row.append(h('div', { class: 'tl-key', style: { left: k.f * CELL + CELL / 2 + 'px' } }));
      inner.append(row);
    }
    this.rows3D(d, a, inner);
    this.playheadEl = h('div', { class: 'tl-playhead', style: { left: d.playhead * CELL + CELL / 2 - 1 + 'px' } });
    inner.append(this.playheadEl);
    this.grid.append(inner);
    this.grid.scrollLeft = scrollL; this.grid.scrollTop = scrollT;
  }

  // ── 3D models: a line of their own, one row per model (eye + opacity) ──
  rows3D(d, a, inner) {
    const t3 = this.app.tools && this.app.tools['3d'];
    const layers = d.layers.filter((l) => l.type === '3d' && l.scene3d);
    if (!layers.length || !t3) return;
    const W = a.length * CELL - 2;
    for (const L of [...layers].reverse()) {
      // the layer: its eye puts the models on every frame (else they show only while posing)
      const lvis = h('button', { class: 'layer-vis' + (L.visible ? ' on' : ''), title: 'Show the 3D models on the frames', onclick: (e) => { e.stopPropagation(); L.visible = !L.visible; this.app.changed(); this.refresh(); } });
      // kept out of the time-lapse (the frames already recorded stay as they are: a new part starts)
      const priv = h('button', { class: 'tl3d-tl' + (L.private ? ' off' : ''), title: L.private ? 'Hidden from the time-lapse. Tap to record it' : 'Recorded in the time-lapse. Tap to hide it', 'aria-label': 'Time-lapse', html: ICONS.video, onclick: (e) => { e.stopPropagation(); t3.setPrivate(L, !L.private); } });
      this.names.append(h('div', { class: 'tl-name tl3d-head' }, lvis, h('b', {}, L.name || '3D models'), priv));
      inner.append(h('div', { class: 'tl-row tl3d-head' }, h('div', { class: 'tl3d-bar tl3d-lbar', style: { width: W + 'px' } }, (L.visible ? '3D models: on every frame' : '3D models: hidden on the frames (shown while posing)') + (L.private ? ' · hidden from the time-lapse' : '') + (L.draft ? ' · not in exports' : ''))));
      const shots = L.scene3d.shots || [];
      if (shots.length) {
        this.names.append(h('div', { class: 'tl-name tl3d-head' }, h('b', {}, 'Camera shots')));
        inner.append(h('div', { class: 'tl-row tl3d-head' }, ...shots.map((q, i) => { const s = i ? q.f : 0, e = i + 1 < shots.length ? shots[i + 1].f : a.length; return s < a.length ? h('button', { class: 'tl-shot', title: 'Change this shot', style: { left: s * CELL + 1 + 'px', width: Math.max(8, (e - s) * CELL - 2) + 'px' }, onclick: () => t3.shotsDialog(L, s) }, String(i + 1)) : null; })));
      }
      const objs = L.scene3d.objects;
      if (!objs.length) {
        this.names.append(h('div', { class: 'tl-name tl3d' }, h('i', { class: 'tl3d-none' }, 'No models')));
        inner.append(h('div', { class: 'tl-row tl3d' }));
      }
      for (const o of [...objs].reverse()) {
        const op = Math.round((o.opacity ?? 1) * 100);
        const vis = h('button', { class: 'layer-vis' + (o.hidden ? '' : ' on'), title: 'Show this model', onclick: (e) => { e.stopPropagation(); t3.editModelProp(L, o.id, o.hidden ? 'Show model' : 'Hide model', (m) => { m.hidden = !m.hidden; }); t3.flushModelProp(); this.refresh(); } });
        const pct = h('span', { class: 'tl3d-pct' }, op + '%');
        const bar = h('div', { class: 'tl3d-bar' + (o.hidden ? ' off' : ''), style: { width: W + 'px' } }, h('span', { class: 'tl3d-fill', style: { opacity: String(0.25 + 0.75 * op / 100) } }), h('span', { class: 'tl3d-lbl' }, (o.name || o.kind) + ' · ' + op + '%'));
        const range = h('input', { type: 'range', class: 'tl3d-op', 'data-nostep': '', min: 0, max: 100, step: 1, value: op, title: 'Opacity' });
        range.addEventListener('pointerdown', (e) => { e.stopPropagation(); this.holdRefresh = true; });
        range.addEventListener('input', () => {
          const v = +range.value; pct.textContent = v + '%'; bar.lastChild.textContent = (o.name || o.kind) + ' · ' + v + '%'; bar.firstChild.style.opacity = String(0.25 + 0.75 * v / 100);
          t3.editModelProp(L, o.id, 'Model opacity', (m) => { m.opacity = v / 100; });
        });
        range.addEventListener('change', () => { this.holdRefresh = false; t3.flushModelProp(); });
        const name = h('b', { onclick: () => t3.selectFromTimeline(L, o.id), title: 'Pose this model' }, o.name || o.kind);
        const sel = t3.sel === o.id && t3.layer && t3.layer() === L;
        this.names.append(h('div', { class: 'tl-name tl3d' + (sel ? ' on' : '') }, h('div', { class: 'tl3d-top' }, vis, name, pct), range));
        const row = h('div', { class: 'tl-row tl3d' + (sel ? ' on' : '') }, bar);
        bar.addEventListener('click', () => t3.selectFromTimeline(L, o.id));
        if (o.motion) { bar.classList.add('behind'); row.append(this.motionClip(L, o, a, t3)); }
        inner.append(row);
      }
    }
  }

  // a figure's motion as a clip on its row: drag it along the timeline, tap it for its settings
  motionClip(L, o, a, t3) {
    const m = o.motion, len = motionLen(m, a.fps);
    const el = h('div', { class: 'tl3d-clip' + (o.hidden || !L.visible ? ' off' : ''), title: 'Drag to move, tap for trim, speed and time-lapse', style: { left: m.start * CELL + 1 + 'px', width: len * CELL - 2 + 'px' } }, h('span', { class: 'tl3d-lbl' }, '▶ ' + m.title + (m.speed && m.speed !== 1 ? ` · ${m.speed}×` : '')));
    let st = null;
    el.addEventListener('pointerdown', (e) => { e.stopPropagation(); el.setPointerCapture(e.pointerId); st = { x: e.clientX, s: m.start, moved: false }; });
    el.addEventListener('pointermove', (e) => {
      if (!st) return;
      const n = Math.max(0, st.s + Math.round((e.clientX - st.x) / CELL));
      if (Math.abs(e.clientX - st.x) > 6) st.moved = true;
      if (st.moved) { st.n = n; el.style.left = n * CELL + 1 + 'px'; }
    });
    el.addEventListener('pointercancel', () => { st = null; this.refresh(); });
    el.addEventListener('pointerup', () => {
      if (!st) return; const s = st; st = null;
      if (!s.moved) { t3.motionDialog(L, o.id); return; }
      if (s.n != null && s.n !== s.s) t3.editMotion(L, o.id, 'Move motion', (x) => { x.start = s.n; }); else this.refresh();
    });
    return el;
  }

  bindCelDrag(el, track, cel, idx) {
    let st = null;
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      el.setPointerCapture(e.pointerId);
      st = { x: e.clientX, start: cel.start, moved: false, before: track.cels.map((c) => ({ ...c })) };
    });
    el.addEventListener('pointermove', (e) => {
      if (!st) return;
      const df = Math.round((e.clientX - st.x) / CELL);
      if (df !== 0) st.moved = true;
      if (!st.moved) return;
      const ns = Math.max(0, st.start + df);
      const clash = track.cels.some((c) => c !== cel && ns < c.start + c.dur && c.start < ns + cel.dur);
      if (!clash) { cel.start = ns; el.style.left = ns * CELL + 1 + 'px'; }
    });
    el.addEventListener('pointercancel', () => { if (!st) return; cel.start = st.start; st = null; this.refresh(); });
    el.addEventListener('pointerup', (e) => {
      if (!st) return;
      const s = st; st = null;
      if (!s.moved) {
        this.doc.active = idx;
        const r = el.parentElement.getBoundingClientRect();
        this.setFrame(Math.floor((e.clientX - r.left) / CELL));
        this.app.updateCtxBar();
        return;
      }
      track.sortCels();
      this.pushCels('Retime', track, s.before);
      this.app.changed(); this.refresh();
    });
  }

  pushCels(label, track, before) {
    const after = track.cels.map((c) => ({ ...c }));
    const app = this.app;
    app.history.push({ label, bytes: 500,
      undo: () => { track.cels = before.map((c) => ({ ...c })); app.changed(); this.refresh(); },
      redo: () => { track.cels = after.map((c) => ({ ...c })); app.changed(); this.refresh(); } });
  }

  setFrame(f, light = false) {
    const d = this.doc;
    if (this.app.engine.active) return;
    this.app.finishTransient();
    d.playhead = clamp(f, 0, d.anim.length - 1);
    if (this.playheadEl) this.playheadEl.style.left = d.playhead * CELL + CELL / 2 - 1 + 'px';
    if (light && this.film) this.mark();
    this.syncHead();
    this.app.requestRender();
    if (!this.playing && !light) { this.refresh(); this.app.updateCtxBar(); this.scrollIntoView(); if (this.onFrame) this.onFrame(); }
  }
  scrollIntoView() {
    const x = this.doc.playhead * CELL, g = this.grid; if (!g) { this.mark(); return; }
    if (x < g.scrollLeft + 20 || x > g.scrollLeft + g.clientWidth - 40) g.scrollLeft = x - g.clientWidth / 2;
  }
  step(dir) { this.closeBubble(); const L = this.grid ? this.doc.anim.length : Math.max(this.contentEnd(), this.doc.playhead + 1); this.setFrame((this.doc.playhead + dir + L) % L); }

  // ── frame ops on the active track ──
  track() { this.stop(); this.app.flushStroke(); const t = this.doc.activeItem; if (!t || t.type !== 'track') { toast('Select a track'); return null; } return t; }
  shiftAfter(t, from, by, except) { for (const c of t.cels) if (c !== except && c.start >= from) c.start += by; }

  // no memory left for another drawing: say so instead of adding one that can't be drawn on
  gotRoom(cel, t, before) {
    if (canvasAlive(cel.canvas)) return true;
    t.cels = before; toast('The iPad is out of memory for another drawing. Close other apps, or delete frames you don’t need', 4500); this.refresh(); return false;
  }
  addFrame() {
    const t = this.track(); if (!t || !this.app.canAddRaster()) return;
    const d = this.doc, f = d.playhead + (t.celAt(d.playhead) ? 1 : 0);
    const before = t.cels.map((c) => ({ ...c }));
    const hold = t.celAt(f);
    if (hold && hold.start < f) hold.dur = f - hold.start;
    else if (hold) this.shiftAfter(t, f, 1);
    if (!this.gotRoom(d.addCel(t, f, 1), t, before)) return;
    if (f >= d.anim.length) d.anim.length = f + 1;
    this.pushCels('New frame', t, before);
    this.setFrame(f); this.app.changed();
  }
  dupFrame() {
    const t = this.track(); if (!t) return;
    const d = this.doc, cur = t.celAt(d.playhead);
    if (!cur) { toast('No drawing here to duplicate'); return; }
    if (!this.app.canAddRaster()) return;
    const before = t.cels.map((c) => ({ ...c }));
    const f = cur.start + cur.dur;
    this.shiftAfter(t, f, cur.dur);
    const n = d.addCel(t, f, cur.dur); if (!this.gotRoom(n, t, before)) return;
    n.canvas.getContext('2d').drawImage(cur.canvas, 0, 0);
    d.anim.length = Math.max(d.anim.length, f + cur.dur);
    this.pushCels('Duplicate frame', t, before);
    this.setFrame(f); this.app.changed();
  }
  hold(dir) {
    const t = this.track(), cur = t && t.celAt(this.doc.playhead);
    if (cur) this.holdTo(t, cur, cur.dur + dir);
  }
  // this drawing stays n frames; the ones after it move along
  holdTo(t, cur, n) {
    if (n < 1 || n === cur.dur) return;
    const before = t.cels.map((c) => ({ ...c })), end = cur.start + cur.dur, by = n - cur.dur, d = this.doc;
    cur.dur = n; this.shiftAfter(t, end, by, cur);
    d.anim.length = Math.max(d.anim.length, ...t.cels.map((c) => c.start + c.dur));
    if (t === d.activeItem && by < 0 && d.playhead >= cur.start + n && d.playhead < end) d.playhead = cur.start + n - 1;
    this.pushCels(by > 0 ? 'Hold longer' : 'Hold shorter', t, before);
    this.app.changed(); this.refresh();
  }
  // take a drawing out and put it in another place: the others close up and make room
  moveCel(t, cel, to) {
    const before = t.cels.map((c) => ({ ...c })), rest = t.cels.filter((c) => c !== cel); t.sortCels();
    this.shiftAfter(t, cel.start + cel.dur, -cel.dur, cel); rest.sort((a, b) => a.start - b.start);
    const at = to < rest.length ? rest[to].start : rest.length ? rest[rest.length - 1].start + rest[rest.length - 1].dur : 0;
    this.shiftAfter(t, at, cel.dur, cel); cel.start = at; t.sortCels();
    this.pushCels('Move drawing', t, before); this.setFrame(at); this.app.changed();
  }
  delFrame() {
    const t = this.track(); if (!t) return;
    const cur = t.celAt(this.doc.playhead);
    if (!cur) return;
    const before = t.cels.map((c) => ({ ...c }));
    t.cels = t.cels.filter((c) => c !== cur);
    this.shiftAfter(t, cur.start + cur.dur, -cur.dur);
    this.pushCels('Delete frame', t, before);
    this.app.changed(); this.refresh();
  }
  addTrack() {
    const d = this.doc;
    if (!this.app.canAddRaster()) return;
    const t = new Track({ name: 'Track ' + (d.tracks.length + 1) });
    d.addCel(t, d.playhead, 1);
    UI.insertLayer(this.app, t);
    this.refresh();
  }

  // ── playback ──
  toggle() { this.playing ? this.stop() : this.play(); }
  // The last frame that shows a drawing: playback stops / loops there instead of running on
  // through empty frames (empty frame slots don't count). A track that is one held drawing
  // (a background or the exercise guide) or a hidden / draft track doesn't stretch it.
  playEnd(exporting = false) {
    const d = this.doc, L = d.anim.length;
    let end = 0, any = 0;
    for (const t of d.tracks) {
      if (!t.visible) continue;
      const inked = t.cels.filter((c) => hasInk(c.canvas));
      const ce = inked.length ? Math.max(...inked.map((c) => c.start + c.dur)) : 0;
      const ke = inked.length && t.keys && t.keys.length ? Math.max(...t.keys.map((k) => k.f + 1)) : 0;
      any = Math.max(any, ce, ke);
      if (t.draft || (t.cels.length <= 1 && (!t.keys || t.keys.length <= 1))) continue;
      end = Math.max(end, ce, ke);
    }
    end = Math.max(end, motionEnd(d, exporting)); // a figure playing a motion plays to its end
    return clamp(end || any || L, 1, L);
  }
  play() {
    if (this.playing || !this.doc) return;
    this.app.finishTransient();
    this.closeBubble(); this.playing = true; this.dir = 1; document.body.classList.add('tl-playing');
    if (this.doc.playhead >= this.playEnd() - 1) this.doc.playhead = 0; // start over from the top
    let last = performance.now(), acc = 0, slow = 0, between = store.prefs.get('motionSmooth', true); this.phase = 0;
    const tick = (now) => {
      if (!this.playing) return;
      const d = this.doc, a = d.anim, spf = 1000 / a.fps, E = this.playEnd();
      const dt = Math.max(0, now - last); acc += dt; last = now;
      slow = slow * 0.95 + (dt > 42 ? 0.05 : 0); if (slow > 0.5) between = false; // can't keep up: one pose per frame
      while (acc >= spf) {
        acc -= spf;
        let f = d.playhead + this.dir;
        if (f >= E || f < 0) {
          if (a.loop === 'loop') f = 0;
          else if (a.loop === 'pingpong') { this.dir *= -1; f = d.playhead + this.dir; f = clamp(f, 0, E - 1); }
          else { this.stop(); return; }
        }
        d.playhead = f;
        if (this.recording && this.app.active && this.app.active.tool === 'move') this.app.tools.move.tick();
      }
      this.phase = between ? (acc / spf) * this.dir : 0;
      if (this.playheadEl) this.playheadEl.style.left = d.playhead * CELL + CELL / 2 - 1 + 'px';
      if (this.shown !== d.playhead) { this.shown = d.playhead; this.mark(); this.frameLbl.replaceChildren(h('b', {}, String(d.playhead + 1)), ` / ${E}`); }
      this.app.requestRender();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    this.syncHead();
  }
  stop() {
    if (!this.playing) return;
    this.playing = false; this.phase = 0; document.body.classList.remove('tl-playing');
    cancelAnimationFrame(this.raf);
    this.syncHead(); this.refresh(); this.app.requestRender(); this.app.updateCtxBar();
  }
  toggleRecord() {
    this.recording = !this.recording;
    if (this.recording) {
      if (this.app.tool !== 'move') this.app.setTool('move');
      toast('Perform armed: press play, then drag on the canvas — motion is recorded live');
    }
    this.syncHead();
  }

  // pictures that can be made again: small ones of the frames, the onion skin's scratch
  freeMemory() { if (this.tint) { this.tint.width = this.tint.height = 0; this.tint = null; } for (const c of this.thumbs.values()) c.width = c.height = 0; this.thumbs.clear(); if (this.doc && this.el) this.refreshSoon(); }

  // ── onion skin (drawn under the tracks) ──
  drawOnion(ctx) {
    const d = this.doc, o = d.anim.onion;
    if (!o.on || this.playing) return;
    const t = d.activeItem; if (!t || t.type !== 'track' || !t.visible) return;
    const cur = t.celAt(d.playhead), seen = new Set([cur]);
    const draw = (cel, color, alpha, f) => {
      if (!cel || seen.has(cel)) return;
      seen.add(cel);
      if (!this.tint || this.tint.width !== d.width || this.tint.height !== d.height) this.tint = makeCanvas(d.width, d.height);
      const x = this.tint.getContext('2d');
      x.globalCompositeOperation = 'source-over'; x.clearRect(0, 0, d.width, d.height);
      x.drawImage(cel.canvas, 0, 0);
      x.globalCompositeOperation = 'source-in'; x.fillStyle = color; x.fillRect(0, 0, d.width, d.height);
      ctx.save(); ctx.globalAlpha = alpha;
      const tr = t.transformAt(f);
      if (tr.x || tr.y || tr.s !== 1 || tr.r) { const m = new DOMMatrix().translate(tr.x + d.width / 2, tr.y + d.height / 2).rotate(tr.r).scale(tr.s).translate(-d.width / 2, -d.height / 2); ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f); }
      ctx.drawImage(this.tint, 0, 0); ctx.restore();
    };
    let f = d.playhead, n = 0;
    while (n < o.before && f > 0) { f--; const c = t.celAt(f); if (c && !seen.has(c)) { n++; draw(c, '#e8344a', o.opacity * (1 - (n - 1) / (o.before + 1)), f); } }
    f = d.playhead; n = 0;
    while (n < o.after && f < d.anim.length - 1) { f++; const c = t.celAt(f); if (c && !seen.has(c)) { n++; draw(c, '#1fb36b', o.opacity * (1 - (n - 1) / (o.after + 1)), f); } }
  }

  // ── export ──
  renderFrame(f, w, hgt, bg = true) {
    const c = makeCanvas(w, hgt), x = c.getContext('2d');
    x.scale(w / this.doc.width, hgt / this.doc.height);
    if (bg && !this.doc.bgVisible) { x.fillStyle = '#fff'; x.fillRect(0, 0, this.doc.width, this.doc.height); }
    this.doc.composite(x, { frame: f, drafts: false, export: true }); // draft tracks (exercise guides) stay out of exports
    this.app.requestRender(); // a 3D figure goes back to the frame on screen
    return c;
  }

  sizeDialog(title, defW, cb, extra) {
    const d = this.doc;
    let w = Math.min(defW, d.width);
    dialog({
      title,
      body: h('div', {}, field('Width', { min: 64, max: d.width, step: 2, value: w, fmt: (v) => `${v} × ${Math.round(v * d.height / d.width)} px`, onInput: (v) => (w = v) }), extra || ''),
      actions: [{ label: 'Cancel' }, { label: 'Export', primary: true, onClick: () => { setTimeout(() => cb(Math.round(w), Math.round(w * d.height / d.width)), 30); } }],
    });
  }

  exportGif() {
    this.stop();
    this.sizeDialog('Export GIF', 640, async (w, hgt) => {
      toast('Encoding GIF…', 20000);
      await new Promise((r) => setTimeout(r, 30));
      if (hooks.prepare3d) await hooks.prepare3d(this.doc);
      const a = this.doc.anim, frames = [], E = this.playEnd(true); // up to the last drawn frame
      for (let f = 0; f < E; f++) frames.push(this.renderFrame(f, w, hgt, this.doc.bgVisible).getContext('2d').getImageData(0, 0, w, hgt));
      if (a.loop === 'pingpong') for (let f = E - 2; f > 0; f--) frames.push(frames[f]);
      const delay = Math.max(2, Math.round(100 / a.fps)), loop = a.loop !== 'once';
      let bytes;
      try {
        const { run } = await import('./pool.js');
        const bufs = frames.map((f) => f.data.slice().buffer);
        bytes = new Uint8Array(await run('gif', { frames: bufs, w, h: hgt, delay, loop }, bufs));
      } catch { bytes = encodeGif(frames, delay, loop); }
      download(new Blob([bytes], { type: 'image/gif' }), (this.doc.name || 'animation') + '.gif');
      toast(`GIF exported (${(bytes.length / 1e6).toFixed(1)} MB)`);
    });
  }

  exportFrames() {
    this.stop();
    this.sizeDialog('Export PNG frames', this.doc.width, async (w, hgt) => {
      toast('Rendering frames…', 20000);
      const JSZip = await UI.loadZip(), zip = new JSZip();
      if (hooks.prepare3d) await hooks.prepare3d(this.doc);
      for (let f = 0, E = this.playEnd(true); f < E; f++) zip.file(`frame_${String(f + 1).padStart(4, '0')}.png`, await canvasToBlob(this.renderFrame(f, w, hgt, false)));
      download(await zip.generateAsync({ type: 'blob' }), (this.doc.name || 'animation') + ' frames.zip');
      toast('Frames exported');
    });
  }

  exportVideo() {
    this.stop();
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) { toast('Video export isn’t supported in this browser — use GIF or PNG frames'); return; }
    let loops = 1;
    const extra = field('Repeat', { min: 1, max: 10, step: 1, value: 1, fmt: (v) => v + '×', onInput: (v) => (loops = v) });
    this.sizeDialog('Export video', Math.min(1920, this.doc.width), async (w, hgt) => {
      w -= w % 2; hgt -= hgt % 2;
      if (hooks.prepare3d) await hooks.prepare3d(this.doc);
      const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
      const type = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
      const c = makeCanvas(w, hgt), x = c.getContext('2d');
      const a = this.doc.anim;
      const stream = c.captureStream(a.fps);
      const rec = new MediaRecorder(stream, type ? { mimeType: type, videoBitsPerSecond: 8e6 } : undefined);
      const chunks = [];
      rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      const done = new Promise((r) => (rec.onstop = r));
      const seq = [], E = this.playEnd(true); // up to the last drawn frame
      for (let l = 0; l < loops; l++) {
        for (let f = 0; f < E; f++) seq.push(f);
        if (a.loop === 'pingpong') for (let f = E - 2; f > 0; f--) seq.push(f);
      }
      // each frame is rendered once, however often it repeats
      const once = new Map(), frames = seq.map((f) => { if (!once.has(f)) once.set(f, this.renderFrame(f, w, hgt)); return once.get(f); });
      toast(`Recording video (${(seq.length / a.fps).toFixed(1)} s)…`, seq.length / a.fps * 1000 + 2000);
      x.drawImage(frames[0], 0, 0);
      rec.start();
      const t0 = performance.now();
      await new Promise((resolve) => {
        const step = () => {
          const i = Math.floor((performance.now() - t0) / (1000 / a.fps));
          if (i >= frames.length) { resolve(); return; }
          x.drawImage(frames[i], 0, 0);
          requestAnimationFrame(step);
        };
        step();
      });
      await new Promise((r) => setTimeout(r, 200));
      rec.stop(); await done;
      const mime = rec.mimeType || type || 'video/webm';
      download(new Blob(chunks, { type: mime }), (this.doc.name || 'animation') + (mime.includes('mp4') ? '.mp4' : '.webm'));
      toast('Video exported');
    }, extra);
  }
}
