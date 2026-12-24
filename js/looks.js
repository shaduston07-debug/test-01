// Filters: one-tap looks (film, noir, bloom, VHS, halftone…) built from a few building blocks.
// Runs on RGBA data (in a worker or on the main thread). Sizes are relative to the picture, so a
// small preview picture looks like the full-size result. The layer's transparency is kept.

const hex = (s) => { const n = parseInt(s.slice(1), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };
const cl = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const luma = (r, g, b) => r * 0.299 + g * 0.587 + b * 0.114;
const hash = (i) => { let x = (i * 374761393 + 668265263) | 0; x = Math.imul(x ^ (x >>> 13), 1274126177); return ((x ^ (x >>> 16)) >>> 0) / 4294967295; };

// name, group, ops
export const FILTER_LOOKS = [
  ['Vivid', 'Colour', { contrast: 0.22, sat: 0.35 }],
  ['Warm', 'Colour', { temp: 0.22, sat: 0.05 }],
  ['Cool', 'Colour', { temp: -0.22, tint: -0.03 }],
  ['Golden hour', 'Colour', { temp: 0.3, tint: 0.05, split: ['#3a1d4a', '#ffd08a', 0.3], bloom: [0.35, 18, 0.6] }],
  ['Teal & orange', 'Colour', { split: ['#0b6b73', '#ff9a3c', 0.45], contrast: 0.15 }],
  ['Cross-process', 'Colour', { split: ['#1f4bff', '#fff060', 0.35], contrast: 0.25, sat: 0.15 }],
  ['Neon', 'Colour', { split: ['#3a00ff', '#00ffd5', 0.4], contrast: 0.3, bloom: [0.45, 14, 0.55] }],
  ['Film', 'Film', { fade: 0.08, contrast: 0.1, temp: 0.08, split: ['#1d3b4a', '#ffcf8a', 0.25], grain: 0.07 }],
  ['Faded', 'Film', { fade: 0.2, contrast: -0.15, sat: -0.25 }],
  ['Matte', 'Film', { fade: 0.24, contrast: 0.12, sat: -0.05 }],
  ['Chrome', 'Film', { contrast: 0.3, sat: 0.2, split: ['#0a2a4a', '#fff0d0', 0.15] }],
  ['Polaroid', 'Film', { fade: 0.1, temp: 0.1, tint: 0.04, sat: -0.1, contrast: -0.05, vignette: 0.25 }],
  ['Lo-fi', 'Film', { contrast: 0.4, sat: 0.3, vignette: 0.55 }],
  ['Noir', 'Black & white', { bw: 1, contrast: 0.45, grain: 0.08, vignette: 0.35 }],
  ['Soft B&W', 'Black & white', { bw: 1, fade: 0.1, contrast: -0.05 }],
  ['Sepia', 'Black & white', { sepia: 1, fade: 0.05, vignette: 0.2 }],
  ['Dreamy', 'Light', { bloom: [0.5, 24, 0.5], soft: 0.3, fade: 0.08, sat: -0.1, wash: ['#ffb3d1', 0.1] }],
  ['Bloom', 'Light', { bloom: [0.75, 20, 0.55] }],
  ['Soft focus', 'Light', { soft: 0.5 }],
  ['HDR / clarity', 'Light', { clarity: 0.9, sat: 0.15 }],
  ['Retro VHS', 'Effects', { chroma: 4, scan: 0.25, sat: -0.1, grain: 0.1, soft: 0.15 }],
  ['Chromatic', 'Effects', { chroma: 6 }],
  ['Halftone comic', 'Effects', { halftone: 9, contrast: 0.15, sat: 0.2 }],
  ['Pixel art', 'Effects', { pixel: 8, post: 10 }],
  ['Posterized', 'Effects', { post: 5, contrast: 0.1 }],
  ['Grain', 'Effects', { grain: 0.14 }],
  ['Vignette', 'Effects', { vignette: 0.6 }],
];
// a wide blur done at a reduced size and scaled back up (much faster, looks the same for glows)
// oy: where this band starts in the whole picture, so the reduced grid lines up across bands
function wideBlur(c, w, h, r, gaussian, oy0 = 0) {
  const f = Math.max(1, Math.floor(r / 6));
  if (f < 2) { gaussian(c, w, h, Math.max(1, r)); return; }
  const oy = oy0 % f;
  const sw = Math.max(1, Math.ceil(w / f)), sh = Math.max(1, Math.ceil((h + oy) / f)), s = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let a0 = 0, a1 = 0, a2 = 0, a3 = 0, k = 0;
    for (let yy = Math.max(0, y * f - oy); yy < Math.min(h, y * f + f - oy); yy++) for (let xx = x * f; xx < Math.min(w, x * f + f); xx++) { const i = (yy * w + xx) * 4, al = c[i + 3]; a0 += c[i] * al; a1 += c[i + 1] * al; a2 += c[i + 2] * al; a3 += al; k++; }
    const o = (y * sw + x) * 4; s[o] = a3 ? a0 / a3 : 0; s[o + 1] = a3 ? a1 / a3 : 0; s[o + 2] = a3 ? a2 / a3 : 0; s[o + 3] = k ? a3 / k : 0;
  }
  gaussian(s, sw, sh, Math.max(1, r / f));
  for (let y = 0; y < h; y++) {
    const fy = Math.min(sh - 1, Math.max(0, (y + oy + 0.5) / f - 0.5)), y0 = Math.floor(fy), y1 = Math.min(sh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) / f - 0.5)), x0 = Math.floor(fx), x1 = Math.min(sw - 1, x0 + 1), tx = fx - x0, i = (y * w + x) * 4;
      for (let q = 0; q < 4; q++) {
        const a = s[(y0 * sw + x0) * 4 + q], b = s[(y0 * sw + x1) * 4 + q], cc = s[(y1 * sw + x0) * 4 + q], dd = s[(y1 * sw + x1) * 4 + q];
        c[i + q] = (a + (b - a) * tx) * (1 - ty) + (cc + (dd - cc) * tx) * ty;
      }
    }
  }
}
export const lookByName = (n) => FILTER_LOOKS.find((l) => l[0] === n);
// how far a look reaches to neighbouring pixels (so a band of rows can run on its own core)
export function lookReach(name, W, H) {
  const L = lookByName(name); if (!L) return 0; const o = L[2], S = Math.max(W, H) / 1000;
  return Math.max(o.clarity ? 28 : 0, o.soft ? 10 : 0, o.bloom ? o.bloom[1] : 0, o.pixel ? o.pixel * 1.5 + 1 : 0, o.chroma ? o.chroma + 1 : 0) * S;
}

// band: { y0, W, H } — this data is rows y0… of a W × H picture (sizes, dot grids, the vignette
// and grain all use the whole picture's coordinates, so bands join up seamlessly)
export function runLook(d, w, h, name, strength, gaussian, band = null) {
  const L = lookByName(name); if (!L || !(strength > 0)) return;
  const Y0 = band ? band.y0 : 0, FH = band ? band.H : h;
  const o = L[2], S = Math.max(w, FH) / 1000, n = w * h;
  const orig = new Uint8ClampedArray(d);
  const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n);
  for (let i = 0; i < n; i++) { R[i] = d[i * 4] / 255; G[i] = d[i * 4 + 1] / 255; B[i] = d[i * 4 + 2] / 255; }
  const blurred = (r) => { const c = new Uint8ClampedArray(d.length); for (let i = 0; i < n; i++) { c[i * 4] = R[i] * 255; c[i * 4 + 1] = G[i] * 255; c[i * 4 + 2] = B[i] * 255; c[i * 4 + 3] = d[i * 4 + 3]; } wideBlur(c, w, h, r, gaussian, Y0); return c; };
  // ── shape: pixelate, colour fringes ──
  if (o.pixel) {
    const s = Math.max(2, Math.round(o.pixel * S * 1.5));
    for (let y = -(Y0 % s); y < h; y += s) for (let x = 0; x < w; x += s) {
      let r = 0, g = 0, b = 0, k = 0;
      for (let yy = Math.max(0, y); yy < Math.min(h, y + s); yy++) for (let xx = x; xx < Math.min(w, x + s); xx++) { const i = yy * w + xx; if (!d[i * 4 + 3]) continue; r += R[i]; g += G[i]; b += B[i]; k++; }
      if (!k) continue; r /= k; g /= k; b /= k;
      for (let yy = Math.max(0, y); yy < Math.min(h, y + s); yy++) for (let xx = x; xx < Math.min(w, x + s); xx++) { const i = yy * w + xx; R[i] = r; G[i] = g; B[i] = b; }
    }
  }
  if (o.chroma) {
    const s = Math.max(1, Math.round(o.chroma * S)), r2 = R.slice(), b2 = B.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; R[i] = r2[y * w + Math.min(w - 1, x + s)]; B[i] = b2[y * w + Math.max(0, x - s)]; }
  }
  // ── light: clarity, soft focus, bloom ──
  if (o.clarity) {
    const c = blurred(28 * S), a = o.clarity;
    for (let i = 0; i < n; i++) { R[i] = cl(R[i] + (R[i] - c[i * 4] / 255) * a); G[i] = cl(G[i] + (G[i] - c[i * 4 + 1] / 255) * a); B[i] = cl(B[i] + (B[i] - c[i * 4 + 2] / 255) * a); }
  }
  if (o.soft) {
    const c = blurred(10 * S), a = o.soft;
    for (let i = 0; i < n; i++) { R[i] += (c[i * 4] / 255 - R[i]) * a; G[i] += (c[i * 4 + 1] / 255 - G[i]) * a; B[i] += (c[i * 4 + 2] / 255 - B[i]) * a; }
  }
  if (o.bloom) {
    const [amt, rad, thr] = o.bloom;
    const c = new Uint8ClampedArray(d.length);
    for (let i = 0; i < n; i++) { const l = luma(R[i], G[i], B[i]), k = cl((l - thr) / (1 - thr)); c[i * 4] = R[i] * k * 255; c[i * 4 + 1] = G[i] * k * 255; c[i * 4 + 2] = B[i] * k * 255; c[i * 4 + 3] = 255; }
    wideBlur(c, w, h, rad * S, gaussian, Y0);
    for (let i = 0; i < n; i++) { const r = c[i * 4] / 255 * amt, g = c[i * 4 + 1] / 255 * amt, b = c[i * 4 + 2] / 255 * amt; R[i] = 1 - (1 - R[i]) * (1 - r); G[i] = 1 - (1 - G[i]) * (1 - g); B[i] = 1 - (1 - B[i]) * (1 - b); }
  }
  // ── colour ──
  const sp = o.split ? [hex(o.split[0]), hex(o.split[1]), o.split[2]] : null, wash = o.wash ? [hex(o.wash[0]), o.wash[1]] : null;
  const cf = o.contrast || 0, sat = o.sat || 0, temp = o.temp || 0, tint = o.tint || 0, fade = o.fade || 0;
  const post = o.post ? o.post - 1 : 0;
  for (let i = 0; i < n; i++) {
    let r = R[i], g = G[i], b = B[i];
    if (temp) { r += temp * 0.35; b -= temp * 0.35; g += temp * 0.05; }
    if (tint) { g -= tint * 0.4; r += tint * 0.15; b += tint * 0.15; }
    if (o.bw || o.sepia) { const l = luma(r, g, b); r = g = b = l; if (o.sepia) { r = cl(l * 1.07 + 0.08); g = cl(l * 0.95 + 0.03); b = cl(l * 0.78); } }
    if (sat) { const l = luma(r, g, b), k = 1 + sat; r = l + (r - l) * k; g = l + (g - l) * k; b = l + (b - l) * k; }
    if (cf) {
      // an S-curve: more (or less) contrast without clipping the ends hard
      const s = (v) => { v = cl(v); const c = v < 0.5 ? 2 * v * v : 1 - 2 * (1 - v) * (1 - v); return v + (c - v) * cf * 2; };
      r = s(r); g = s(g); b = s(b);
    }
    if (sp) {
      const l = cl(luma(r, g, b)), ws = (1 - l) * (1 - l) * sp[2], wh = l * l * sp[2];
      // soft-light the shadow colour into the darks and the highlight colour into the lights
      const sl = (v, c) => (c < 0.5 ? v - (1 - 2 * c) * v * (1 - v) : v + (2 * c - 1) * ((v < 0.25 ? ((16 * v - 12) * v + 4) * v : Math.sqrt(v)) - v));
      r = r + (sl(cl(r), sp[0][0]) - r) * ws + (sl(cl(r), sp[1][0]) - r) * wh;
      g = g + (sl(cl(g), sp[0][1]) - g) * ws + (sl(cl(g), sp[1][1]) - g) * wh;
      b = b + (sl(cl(b), sp[0][2]) - b) * ws + (sl(cl(b), sp[1][2]) - b) * wh;
    }
    if (wash) { r += (wash[0][0] - r) * wash[1]; g += (wash[0][1] - g) * wash[1]; b += (wash[0][2] - b) * wash[1]; }
    if (fade) { r = fade + cl(r) * (1 - fade * 1.1); g = fade + cl(g) * (1 - fade * 1.1); b = fade + cl(b) * (1 - fade * 1.1); }
    if (post) { r = Math.round(cl(r) * post) / post; g = Math.round(cl(g) * post) / post; b = Math.round(cl(b) * post) / post; }
    R[i] = cl(r); G[i] = cl(g); B[i] = cl(b);
  }
  // ── print & lens: halftone, scanlines, vignette, grain ──
  if (o.halftone) {
    const s = Math.max(4, o.halftone * S * 1.4), cs = Math.cos(Math.PI / 4), sn = Math.sin(Math.PI / 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      // a 45° dot grid; each dot as big as that spot is dark
      const gy = y + Y0, u = (x * cs + gy * sn) / s, v = (-x * sn + gy * cs) / s, fu = u - Math.floor(u) - 0.5, fv = v - Math.floor(v) - 0.5;
      const dark = 1 - luma(R[i], G[i], B[i]), rad = Math.sqrt(dark) * 0.62, inDot = fu * fu + fv * fv < rad * rad;
      const k = inDot ? 0.78 : 0.2;
      R[i] = inDot ? R[i] * k : R[i] + (1 - R[i]) * (1 - k * 4); G[i] = inDot ? G[i] * k : G[i] + (1 - G[i]) * (1 - k * 4); B[i] = inDot ? B[i] * k : B[i] + (1 - B[i]) * (1 - k * 4);
    }
  }
  if (o.scan) { const p = Math.max(2, Math.round(3 * S)); for (let y = 0; y < h; y++) if (Math.floor((y + Y0) / p) % 2) for (let x = 0; x < w; x++) { const i = y * w + x; R[i] *= 1 - o.scan; G[i] *= 1 - o.scan; B[i] *= 1 - o.scan; } }
  if (o.vignette) {
    const cx = w / 2, cy = FH / 2, rr = Math.hypot(cx, cy);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x, t = Math.hypot(x - cx, y + Y0 - cy) / rr, k = 1 - o.vignette * Math.max(0, t - 0.35) / 0.65 * Math.max(0, t - 0.35) / 0.65 * 1.4; R[i] *= cl(k); G[i] *= cl(k); B[i] *= cl(k); }
  }
  if (o.grain) {
    const g = Math.max(1, Math.round(1.2 * S)), amp = o.grain * 2 * Math.min(1, Math.max(0.35, S * 1.5)); // a small preview: finer-looking grain
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x, q = (hash(Math.floor((y + Y0) / g) * 65537 + Math.floor(x / g)) - 0.5) * amp; R[i] += q; G[i] += q; B[i] += q; }
  }
  const m = Math.min(1, strength);
  for (let i = 0; i < n; i++) {
    if (!orig[i * 4 + 3]) continue;
    d[i * 4] = orig[i * 4] + (cl(R[i]) * 255 - orig[i * 4]) * m;
    d[i * 4 + 1] = orig[i * 4 + 1] + (cl(G[i]) * 255 - orig[i * 4 + 1]) * m;
    d[i * 4 + 2] = orig[i * 4 + 2] + (cl(B[i]) * 255 - orig[i * 4 + 2]) * m;
    d[i * 4 + 3] = orig[i * 4 + 3];
  }
}
