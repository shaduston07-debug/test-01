// The little moving figures next to each name in the motion library.
// vendor/mocap/previews.bin holds one record per recording: a hash of its file name, then 16 frames
// of 14 points (head, neck, shoulders, elbows, hands, hips, knees, feet), one byte per coordinate.
const FRAMES = 16, POINTS = 14, SIZE = 4 + FRAMES * POINTS * 2, SECONDS = 2.6, REST = 0.35;
const LIMBS = [[1, 2, 4, 6], [1, 3, 5, 7], [1, 8, 10, 12], [1, 9, 11, 13], [8, 9]];
let data = null, loading = null;
const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

export function loadPreviews() {
  return loading ||= fetch('vendor/mocap/previews.bin').then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }).then((b) => {
    const v = new DataView(b), at = new Map(); for (let o = 0; o + SIZE <= b.byteLength; o += SIZE) at.set(v.getUint32(o, true), o + 4);
    data = { at, u: new Uint8Array(b) };
  }).catch((err) => { console.warn('previews', err); loading = null; });
}

function figure(x, file, f, s, color) {
  const o = data.at.get(hash(file)); if (o === undefined) return;
  const i = Math.min(FRAMES - 2, Math.floor(f)), w = f - i, a = o + i * POINTS * 2, b = a + POINTS * 2, u = data.u;
  const X = (p) => (u[a + p * 2] * (1 - w) + u[b + p * 2] * w) / 255 * s, Y = (p) => (u[a + p * 2 + 1] * (1 - w) + u[b + p * 2 + 1] * w) / 255 * s;
  x.strokeStyle = x.fillStyle = color; x.beginPath();
  for (const l of LIMBS) l.forEach((p, n) => (n ? x.lineTo(X(p), Y(p)) : x.moveTo(X(p), Y(p))));
  x.stroke(); x.beginPath(); x.arc(X(0), Y(0), s * 0.055, 0, 7); x.fill();
}

// Draws the canvases that are in view, and stops by itself once the list is gone.
export class Previews {
  constructor(root) {
    this.root = root; this.seen = new Set(); this.calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.io = new IntersectionObserver((es) => { for (const e of es) { if (e.isIntersecting) { this.seen.add(e.target); this.draw(e.target, performance.now()); } else this.seen.delete(e.target); } this.run(); }, { root, rootMargin: '60px' });
  }

  clear() { this.io.disconnect(); this.seen.clear(); }

  canvas(m) {
    const c = document.createElement('canvas'); c.className = 'mocap-pic'; c.width = c.height = 88; c.setAttribute('aria-hidden', 'true'); c._m = m;
    this.io.observe(c); return c;
  }

  draw(c, now) {
    if (!data) return; const x = c.getContext('2d'), m = c._m, s = c.width; x.clearRect(0, 0, s, s); x.lineWidth = s * 0.042; x.lineCap = x.lineJoin = 'round';
    const long = Math.min(SECONDS, m.seconds || SECONDS), t = this.calm ? long / 2 : (now / 1000) % (long + REST), f = Math.min(1, t / long) * (FRAMES - 1);
    if (m.duo) figure(x, m.duo, f, s, '#ffb35c'); figure(x, m.file, f, s, '#fff');
  }

  run() {
    if (this.on || !this.seen.size) return; this.on = true; let last = 0;
    const tick = (now) => {
      if (!this.root.isConnected || !this.seen.size) { this.on = false; if (!this.root.isConnected) this.clear(); return; }
      if (!this.hold && now - last > 48) { last = now; for (const c of this.seen) this.draw(c, now); }
      if (this.calm && data) { this.on = false; return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}
