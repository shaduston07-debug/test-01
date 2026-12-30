// Motion clips on the animation timeline: a 3D figure plays a motion like a video, at the
// timeline's own speed. The clip is kept on the model ({ file, title, start, from, to, speed,
// ft, n, … }); the pose for a frame is worked out when that frame is shown, so a long clip
// costs no drawings. (three3d.js fills in the hooks once the 3D tool exists.)
export const hooks = { frame3d: null, prepare3d: null };
export const motionLayers = (d) => (d && d.mode === 'animate' ? d.layers.filter((l) => l.type === '3d' && l.scene3d && (l.scene3d.objects.some((o) => o.motion) || (l.scene3d.shots || []).length)) : []);
// A repeated clip overlaps itself by about a third of a second, so the end flows into the start.
// With `tm` the clip is retimed (see beats.js): tm[k] = when recorded frame k plays, in frames.
export function motionSpan(m) {
  const n = (m.tm ? m.tm[m.to] - m.tm[m.from] : m.to - m.from) + 1, r = Math.max(1, m.repeat || 1), blend = r > 1 ? Math.min(Math.round(0.35 / m.ft), Math.floor(n / 4)) : 0; // (whole frames)
  return { n, r, blend, period: n - blend, total: (n - blend) * r + blend };
}
// the recorded frame (with a fraction) shown u frames into the clip
export function recorded(m, u) {
  if (!m.tm) return m.from + u; const t = m.tm, x = t[m.from] + u; let a = m.from, b = m.to; if (x >= t[b]) return b;
  while (b - a > 1) { const c = (a + b) >> 1; if (t[c] <= x) a = c; else b = c; }
  return a + Math.max(0, x - t[a]) / (t[b] - t[a] || 1);
}
// how many timeline frames a clip lasts
export const DUO_SAME = ['start', 'from', 'to', 'speed', 'repeat']; // what two partners share
export const motionLen = (m, fps) => Math.max(1, Math.round((motionSpan(m).total * m.ft * fps) / (m.speed || 1)));
// What is shown on timeline frame f: the place in the recording (with a fraction, so slow motion
// stays smooth), and while a repeat starts also the place it comes from (`prev`) and how far it
// has taken over (`w`). Outside the clip it holds the first / last pose.
export function motionAt(m, f, fps) {
  const s = motionSpan(m), x = Math.max(0, Math.min(s.total - 1, ((f - m.start) / fps) * (m.speed || 1) / m.ft));
  const i = Math.min(s.r - 1, Math.floor(x / s.period)), u = Math.min(s.n - 1, x - i * s.period);
  if (i > 0 && u < s.blend) { const w = u / s.blend; return { i, u, k: recorded(m, u), prev: recorded(m, s.period + u), w: w * w * (3 - 2 * w) }; }
  return { i, u, k: recorded(m, u) };
}
// the frame after the last one a shown clip plays on (0 = none)
export function motionEnd(d, exporting = false) {
  let end = 0;
  for (const L of motionLayers(d)) {
    if (!L.visible || (exporting && L.draft)) continue;
    for (const o of L.scene3d.objects) if (o.motion && !o.hidden) end = Math.max(end, o.motion.start + motionLen(o.motion, d.anim.fps));
  }
  return end;
}
// the 3D layers show the pose of this frame (called before they are drawn)
export function syncMotion(d, frame, o = {}) { if (hooks.frame3d && d.mode === 'animate') for (const L of motionLayers(d)) if (L.visible || L._editing) hooks.frame3d(L, d, frame, o); }
