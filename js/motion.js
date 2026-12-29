// Motion clips on the animation timeline: a 3D figure plays a motion like a video, at the
// timeline's own speed. The clip is kept on the model ({ file, title, start, from, to, speed,
// ft, n, … }); the pose for a frame is worked out when that frame is shown, so a long clip
// costs no drawings. (three3d.js fills in the hooks once the 3D tool exists.)
export const hooks = { frame3d: null, prepare3d: null };
export const motionLayers = (d) => (d && d.mode === 'animate' ? d.layers.filter((l) => l.type === '3d' && l.scene3d && l.scene3d.objects.some((o) => o.motion)) : []);
// how many timeline frames a clip lasts
export const motionLen = (m, fps) => Math.max(1, Math.round(((m.to - m.from + 1) * m.ft * fps) / (m.speed || 1)));
// which frame of the recording is shown on timeline frame f (it holds its first / last pose outside the clip)
export const motionK = (m, f, fps) => Math.max(m.from, Math.min(m.to, m.from + Math.round(((f - m.start) / fps) * (m.speed || 1) / m.ft)));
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
