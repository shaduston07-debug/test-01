// Animation studio: multi-track timeline (each track = flipbook drawings + keyframed motion),
// live "performance" motion capture, onion skinning, and GIF / video / PNG export.
import { $, h, clamp, toast, dialog, field, switchRow, seg, makeCanvas, canvasToBlob, download } from './util.js';
import { ICONS } from './icons.js';
import { encodeGif } from './gif.js';
import * as UI from './ui.js';
import { Track } from './doc.js';
import { hooks, motionLen, motionEnd } from './motion.js';
import * as store from './storage.js';

const CELL = 28;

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
    this.thumbs = new Map();
  }
  get doc() { return this.app.doc; }

  mount(show) {
    this.stop();
    this.el.hidden = !show;
    this.thumbs.clear();
    if (show) this.build();
  }

  build() {
    const a = this.doc.anim;
    this.el.innerHTML = '';
    const btn = (label, fn, cls = '', title = '') => h('button', { class: 'cb-btn ' + cls, onclick: fn, title }, label);
    this.playBtn = h('button', { class: 'cb-btn keep', html: ICONS.play, style: { width: '44px', display: 'grid', placeItems: 'center' }, onclick: () => this.toggle() });
    this.playBtn.firstChild.style.width = '20px';
    this.loopBtn = btn('', () => { a.loop = { loop: 'pingpong', pingpong: 'once', once: 'loop' }[a.loop]; this.syncHead(); this.app.changed(); });
    this.fpsSel = h('select', { style: { width: 'auto', minHeight: '36px' } }, ...[4, 6, 8, 10, 12, 15, 24, 30, 60].map((f) => h('option', { value: f, selected: f === a.fps }, f + ' fps')));
    this.fpsSel.onchange = () => { a.fps = parseInt(this.fpsSel.value); this.app.changed(); };
    this.lenIn = h('input', { class: 'text-in', type: 'number', value: a.length, style: { width: '74px', minHeight: '36px' }, title: 'Length (frames)' });
    this.lenIn.onchange = () => { a.length = clamp(parseInt(this.lenIn.value) || a.length, 1, 5000); this.lenIn.value = a.length; this.refresh(); this.app.changed(); };
    this.onionBtn = btn('Onion', () => { a.onion.on = !a.onion.on; this.syncHead(); this.app.requestRender(); });
    this.recBtn = btn('● Perform', () => this.toggleRecord(), 'rec', 'Arm, then drag the canvas with the Move tool while playing to record motion live');
    this.frameLbl = h('span', { class: 'tl-frame keep' });
    // small: only play, step and the frame number stay, in a little bar in the middle
    const small = (c) => { this.el.classList.toggle('collapsed', c); document.body.classList.toggle('tl-collapsed', c); this.collapseBtn.textContent = c ? '▴ Animation bar' : '▾'; this.collapseBtn.title = c ? 'Show the animation bar' : 'Minimise the animation bar (collapse)'; this.collapseBtn.setAttribute('aria-label', this.collapseBtn.title); };
    this.collapseBtn = btn('▾', () => { const c = !this.el.classList.contains('collapsed'); store.prefs.set('tlSmall', c); small(c); if (!c) this.refresh(); }, 'keep');
    small(store.prefs.get('tlSmall', false));
    const head = h('div', { class: 'tl-head' }, this.collapseBtn,
      this.playBtn, this.loopBtn, this.fpsSel, this.lenIn, this.onionBtn,
      btn('⚙︎', () => this.onionDialog(), '', 'Onion skin settings'), this.recBtn,
      h('span', { class: 'cb-sep' }),
      btn('◀', () => this.step(-1), 'keep'), this.frameLbl, btn('▶', () => this.step(1), 'keep'),
      h('span', { class: 'cb-sep' }),
      btn('＋ Motion', () => this.app.tools['3d'].addMotion(), '', 'A 3D figure plays a motion on the timeline, like a video to draw over'),
      btn('Shots', () => this.app.tools['3d'].shotsDialog(), '', 'Camera shots for the 3D figures: cuts, angles and film camera moves'),
      btn('＋ Frame', () => this.addFrame(), 'on', 'New blank drawing on the next frame'),
      btn('Duplicate', () => this.dupFrame()), btn('Hold −', () => this.hold(-1)), btn('Hold +', () => this.hold(1)),
      btn('Delete', () => this.delFrame()),
      h('span', { class: 'cb-sep' }), btn('＋ Track', () => this.addTrack()), btn('Export', (e) => this.exportMenu(e.currentTarget)));
    this.names = h('div', { class: 'tl-names' });
    this.grid = h('div', { class: 'tl-grid' });
    this.grid.addEventListener('scroll', () => { this.names.scrollTop = this.grid.scrollTop; });
    this.el.append(head, h('div', { class: 'tl-body' }, this.names, this.grid));
    this.syncHead();
    this.refresh();
  }

  syncHead() {
    const a = this.doc.anim;
    this.loopBtn.textContent = { loop: '⟳ Loop', pingpong: '⇄ Ping-pong', once: '→ Once' }[a.loop];
    this.onionBtn.classList.toggle('on', a.onion.on);
    this.recBtn.classList.toggle('on', this.recording);
    this.playBtn.innerHTML = this.playing ? ICONS.pause : ICONS.play;
    this.playBtn.firstChild.style.width = '20px';
    this.frameLbl.textContent = `${this.doc.playhead + 1} / ${a.length}`;
  }

  refreshSoon() {
    if (this.el.hidden) return;
    clearTimeout(this.rt);
    this.rt = setTimeout(() => {
      // update the thumbnail of the drawing that was just edited
      const tr = this.doc.activeItem;
      const cel = tr && tr.celAt && tr.celAt(this.doc.playhead);
      if (cel) this.thumbs.delete(cel.id);
      this.refresh();
    }, 220);
  }

  thumb(cel) {
    let t = this.thumbs.get(cel.id);
    if (!t) {
      const d = this.doc, hgt = 24, w = Math.max(1, Math.round(hgt * d.width / d.height));
      t = makeCanvas(w * 2, hgt * 2);
      const x = t.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, t.width, t.height); x.drawImage(cel.canvas, 0, 0, t.width, t.height);
      this.thumbs.set(cel.id, t);
    }
    const c = makeCanvas(t.width, t.height); c.getContext('2d').drawImage(t, 0, 0);
    c.style.width = t.width / 2 + 'px';
    return c;
  }

  refresh() {
    if (this.el.hidden || !this.doc || !this.grid) return;
    if (this.holdRefresh) { clearTimeout(this.rt); this.rt = setTimeout(() => this.refresh(), 300); return; } // an opacity slider is being dragged
    const d = this.doc, a = d.anim;
    const len = Math.max(a.length, ...d.tracks.flatMap((t) => t.cels.map((c) => c.start + c.dur)), 1);
    if (len > a.length) { a.length = len; this.lenIn.value = len; }
    const scrollL = this.grid.scrollLeft, scrollT = this.grid.scrollTop;
    this.names.innerHTML = ''; this.grid.innerHTML = '';
    this.names.append(h('div', { class: 'tl-ruler-pad' }));
    const inner = h('div', { class: 'tl-inner', style: { width: a.length * CELL + 60 + 'px' } });
    const ruler = h('div', { class: 'tl-ruler' });
    for (let f = 0; f < a.length; f++) if (f % 5 === 0 || CELL > 24 && f % 1 === 0 && a.length < 40) ruler.append(h('span', { style: { left: f * CELL + 'px' } }, f + 1));
    const scrub = (e) => { const r = ruler.getBoundingClientRect(); this.setFrame(Math.floor((e.clientX - r.left) / CELL), true); };
    let scrubbing = false;
    ruler.addEventListener('pointerdown', (e) => { scrubbing = this.scrubbing = true; ruler.setPointerCapture(e.pointerId); scrub(e); });
    ruler.addEventListener('pointermove', (e) => scrubbing && scrub(e));
    const endScrub = () => { if (!scrubbing) return; scrubbing = this.scrubbing = false; this.refresh(); this.app.updateCtxBar(); this.app.requestRender(); };
    ruler.addEventListener('pointerup', endScrub); ruler.addEventListener('pointercancel', endScrub);
    inner.append(ruler);
    for (let i = d.tracks.length - 1; i >= 0; i--) {
      const t = d.tracks[i], on = i === d.active;
      const vis = h('button', { class: 'layer-vis' + (t.visible ? ' on' : ''), onclick: (e) => { e.stopPropagation(); t.visible = !t.visible; this.app.changed(); this.refresh(); } });
      this.names.append(h('div', { class: 'tl-name' + (on ? ' on' : ''), onclick: () => { d.active = i; this.app.updateCtxBar(); this.refresh(); this.app.requestRender(); } }, vis, h('b', {}, t.name)));
      const row = h('div', { class: 'tl-row' + (on ? ' on' : '') });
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
    this.syncHead();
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
    this.syncHead();
    this.app.requestRender();
    if (!this.playing && !light) { this.refresh(); this.app.updateCtxBar(); this.scrollIntoView(); if (this.onFrame) this.onFrame(); }
  }
  scrollIntoView() {
    const x = this.doc.playhead * CELL, g = this.grid;
    if (x < g.scrollLeft + 20 || x > g.scrollLeft + g.clientWidth - 40) g.scrollLeft = x - g.clientWidth / 2;
  }
  step(dir) { const L = this.doc.anim.length; this.setFrame((this.doc.playhead + dir + L) % L); }

  // ── frame ops on the active track ──
  track() { const t = this.doc.activeItem; if (!t || t.type !== 'track') { toast('Select a track'); return null; } return t; }
  shiftAfter(t, from, by, except) { for (const c of t.cels) if (c !== except && c.start >= from) c.start += by; }

  addFrame() {
    const t = this.track(); if (!t || !this.app.canAddRaster()) return;
    const d = this.doc, f = d.playhead + (t.celAt(d.playhead) ? 1 : 0);
    const before = t.cels.map((c) => ({ ...c }));
    const hold = t.celAt(f);
    if (hold && hold.start < f) hold.dur = f - hold.start;
    else if (hold) this.shiftAfter(t, f, 1);
    d.addCel(t, f, 1);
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
    const n = d.addCel(t, f, cur.dur);
    n.canvas.getContext('2d').drawImage(cur.canvas, 0, 0);
    d.anim.length = Math.max(d.anim.length, f + cur.dur);
    this.pushCels('Duplicate frame', t, before);
    this.setFrame(f); this.app.changed();
  }
  hold(dir) {
    const t = this.track(); if (!t) return;
    const cur = t.celAt(this.doc.playhead);
    if (!cur) return;
    if (dir < 0 && cur.dur <= 1) return;
    const before = t.cels.map((c) => ({ ...c }));
    const end = cur.start + cur.dur;
    cur.dur += dir;
    this.shiftAfter(t, end, dir, cur);
    if (dir > 0) this.doc.anim.length = Math.max(this.doc.anim.length, ...t.cels.map((c) => c.start + c.dur));
    this.pushCels(dir > 0 ? 'Hold +' : 'Hold −', t, before);
    this.app.changed(); this.refresh();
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
    this.playing = true; this.dir = 1;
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
      this.frameLbl.textContent = `${d.playhead + 1} / ${E}`;
      this.app.requestRender();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    this.syncHead();
  }
  stop() {
    if (!this.playing) return;
    this.playing = false; this.phase = 0;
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

  onionDialog() {
    const o = this.doc.anim.onion, r = () => this.app.requestRender();
    dialog({
      title: 'Onion skin',
      body: h('div', {}, switchRow('Show onion skin', o.on, (v) => { o.on = v; this.syncHead(); r(); }),
        field('Drawings before (red)', { min: 0, max: 8, step: 1, value: o.before, fmt: (v) => v, onInput: (v) => { o.before = v; r(); } }),
        field('Drawings after (green)', { min: 0, max: 8, step: 1, value: o.after, fmt: (v) => v, onInput: (v) => { o.after = v; r(); } }),
        field('Opacity', { min: 0.05, max: 1, step: 0.01, value: o.opacity, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => { o.opacity = v; r(); } })),
      actions: [{ label: 'Done', primary: true }],
    });
  }

  // ── export ──
  exportMenu(anchor) {
    const body = h('div', {},
      ...[['GIF (loops everywhere)', () => this.exportGif()], ['Video (MP4 / WebM)', () => this.exportVideo()], ['PNG frames (.zip)', () => this.exportFrames()]]
        .map(([l, fn]) => h('button', { class: 'menu-item', onclick: () => { UI.closePopover(); fn(); } }, l)));
    UI.openPopover(anchor, { title: 'Export animation', body, width: 280 });
  }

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
