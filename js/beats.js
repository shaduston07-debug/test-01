// Timing of a motion clip: which part of a recording is worth playing, where it hits, and a
// retimed version with no wasted frames (pauses run through, strikes and landings hold a beat).
const TIPS = ['handL', 'handR', 'footL', 'footR'];
const sm = (x, a, b) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const blur = (v, s) => { const W = Math.ceil(s * 2.5), n = v.length; return v.map((_, k) => { let a = 0, b = 0; for (let i = -W; i <= W; i++) { const w = Math.exp(-0.5 * (i / s) ** 2); a += w * v[Math.max(0, Math.min(n - 1, k + i))]; b += w; } return a / b; }); };
const most = (v, p) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] || 0;

// spots[k][joint] = {x, y, z} in heights of the figure, travelling over the floor; ft = seconds a frame
export function beats(spots, ft) {
  const n = spots.length, all = { from: 0, to: n - 1, hits: [], tm: null }; if (n < 12) return all;
  const J = Object.keys(spots[0]), sp = {}, dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  for (const j of J) sp[j] = blur(spots.map((s, k) => dist(spots[Math.min(n - 1, k + 1)][j], spots[Math.max(0, k - 1)][j]) / (2 * ft)), 0.7);
  // how much is going on (heights a second, the hands and feet and the body)
  const act = blur(spots.map((_, k) => TIPS.reduce((s, j) => s + (sp[j] ? sp[j][k] : 0), 0) / 4 + sp.pelvis[k]), 0.06 / ft), top = most(act, 0.9);
  // the start and the end: from just before something moves until it has settled
  const live = Math.max(0.06, Math.min(0.3, top * 0.14)); let a = act.findIndex((v) => v > live), b = n - 1; while (b > 0 && act[b] <= live) b--;
  if (a < 0 || b - a < Math.min(n * 0.25, 0.8 / ft)) { a = 0; b = n - 1; }
  const from = Math.max(0, a - Math.round(0.1 / ft)), to = Math.min(n - 1, b + Math.round(0.2 / ft));
  // hits: a hand or a high foot stopping short from full speed, or landing out of the air
  const near = Math.max(2, Math.round(0.17 / ft)), found = [], floor = most(spots.map((s) => Math.min(s.footL.y, s.footR.y)), 0.1);
  const air = spots.map((s) => TIPS.every((j) => s[j].y - floor > (/^foot/.test(j) ? 0.055 : 0.06))); let up = 0;
  for (let k = 1; k < n - 1; k++) {
    if (air[k]) up++; else { if (up * ft > 0.2) found.push({ k: Math.min(n - 1, k + 1), v: 3 + up * ft * 4 }); up = 0; }
    for (const j of TIPS) {
      const v = sp[j], S = j.slice(-1), foot = /^foot/.test(j); if (!(v[k] <= v[k - 1] && v[k] <= v[k + 1])) continue; // where it stops
      const past = (q) => Math.max(...q.slice(Math.max(0, k - near), k + 1)), peak = past(v), p = spots[k][j]; if (v[k] > peak * 0.55) continue;
      if (foot) { if (peak < 2.2 || p.y - floor < 0.2 || dist(p, spots[k].pelvis) < 0.4) continue; } // a stretched kick, not a heel swinging up behind
      else { // a stretched arm, or a hard short punch; not arms swinging along in a run
        const far = dist(p, spots[k]['shoulder' + S]); if (v[k] > peak * 0.45 || !(far > 0.225 ? peak > 1.35 : far > 0.17 && peak > 2) || p.y - floor < 0.25 || Math.max(past(sp.footL), past(sp.footR)) > 3) continue;
      }
      found.push({ k, v: peak });
    }
  }
  const hits = []; for (const h of found.sort((x, y) => y.v - x.v)) if (h.k > from && h.k < to && hits.every((o) => Math.abs(o.k - h.k) * ft > 0.34)) hits.push(h);
  hits.sort((x, y) => x.k - y.k);
  // how fast each part plays: pauses up to 5×, a build-up as recorded, the move itself a little
  // quicker, and the hit held
  const w = Math.round(0.22 / ft), busy = act.map((_, k) => { let m = 0; for (let i = -w; i <= w; i++) m = Math.max(m, act[Math.max(0, Math.min(n - 1, k + i))]); return m / (top || 1); });
  let rate = blur(busy.map((r, k) => 1 + 1.6 * (1 - sm(r, 0.12, 0.5)) + 2.6 * (1 - sm(r, 0.08, 0.3)) + 0.18 * sm(act[k] / (top || 1), 0.8, 1.3)), 0.1 / ft);
  // (less where the performer already stands still after it)
  const quick = (h) => { let m = 0; for (let i = 1; i <= Math.round(0.2 / ft); i++) m += TIPS.reduce((a, j) => Math.max(a, sp[j][Math.min(n - 1, h.k + i)]), 0); return sm(m / Math.round(0.2 / ft), 0.25, 1.1); };
  for (const h of hits) { const Q = quick(h); for (let k = Math.max(0, h.k - 4); k < Math.min(n, h.k + 8); k++) {
    const d = (k - h.k) * ft, near2 = d < 0 ? sm(d, -0.05, 0) : 1 - sm(d, 0.03, 0.14); rate[k] += (0.42 + 0.58 * (1 - Q) - rate[k]) * near2; // sudden stop, eased way out
  } }
  const tm = [0]; for (let k = 1; k < n; k++) tm.push(tm[k - 1] + 2 / (rate[k] + rate[k - 1]));
  return { from, to, hits: hits.map((h) => h.k), tm: tm.map((v) => Math.round(v * 100) / 100) };
}
