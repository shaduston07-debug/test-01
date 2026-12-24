// Lighting for flat layers: a light shining on a drawing as if it had form.
// The drawing's shape is guessed from the picture itself: inside its outline it swells into a
// rounded form (deeper the farther from the edge, up to "Depth"), and its lines and darker
// areas sink in a little ("Line detail"), so strokes catch the light too. That height field is
// lit from the light's direction like the 3D models: the side facing the light brightens, the
// far side falls into shadow, and a shiny highlight can sit on the curves. Flat areas facing the
// viewer keep their own colours.
// p: { strength 0–100, depth 0–100, detail 0–100, soft 0–100, shadows 0–100, shine 0–100,
//      az (degrees, 0 = from the right, 90 = from below), el (degrees above the page), light '#rrggbb' (the light's colour) }

const hex = (c) => { const m = /^#?([0-9a-f]{6})$/i.exec(c || ''); const n = m ? parseInt(m[1], 16) : 0xffffff; return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };

// in-place box blur of a Float32Array (w × h), radius r, horizontal then vertical
function boxBlur(src, w, h, r) {
  if (r < 1) return;
  const tmp = new Float32Array(src.length), k = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const o = y * w; let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[o + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[o + x] = acc * k;
      acc += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      src[y * w + x] = acc * k;
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
}

// distance (in cells) from each cell where inside[i] to the nearest cell outside (two-pass chamfer)
function chamfer(inside, sw, sh) {
  const sn = sw * sh, dist = new Float32Array(sn), D2 = Math.SQRT2;
  for (let i = 0; i < sn; i++) dist[i] = inside[i] ? 1e9 : 0;
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const i = y * sw + x; if (!dist[i]) continue;
    dist[i] = Math.min(dist[i], x > 0 ? dist[i - 1] + 1 : 1, y > 0 ? dist[i - sw] + 1 : 1, x > 0 && y > 0 ? dist[i - sw - 1] + D2 : D2, x < sw - 1 && y > 0 ? dist[i - sw + 1] + D2 : D2);
  }
  for (let y = sh - 1; y >= 0; y--) for (let x = sw - 1; x >= 0; x--) {
    const i = y * sw + x; if (!dist[i]) continue;
    dist[i] = Math.min(dist[i], x < sw - 1 ? dist[i + 1] + 1 : 1, y < sh - 1 ? dist[i + sw] + 1 : 1, x < sw - 1 && y < sh - 1 ? dist[i + sw + 1] + D2 : D2, x > 0 && y < sh - 1 ? dist[i + sw - 1] + D2 : D2);
  }
  return dist;
}
// rounds steeply at the outline and keeps curving gently towards the middle (no flat top)
const domeF = (t) => (t < 1 ? Math.sqrt(1 - (1 - t) * (1 - t)) * 0.7 + t * 0.3 : 1 + 0.3 * Math.sqrt(t - 1));

// Line art: the cells enclosed by the drawing's lines (not reachable from the canvas edge
// without crossing a line; small gaps in the lines are bridged). Returns the inside mask and how
// much of it is actually painted (low = line art with empty insides).
function enclosed(al, sw, sh, g) {
  const sn = sw * sh, wall = new Uint8Array(sn);
  for (let i = 0; i < sn; i++) wall[i] = al[i] >= 0.2 ? 1 : 0;
  // walls grown by g cells (closes gaps) for the flood from the canvas edge
  let thick = wall;
  for (let k = 0; k < g; k++) {
    const nx = new Uint8Array(thick);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const i = y * sw + x; if (thick[i]) continue;
      if ((x > 0 && thick[i - 1]) || (x < sw - 1 && thick[i + 1]) || (y > 0 && thick[i - sw]) || (y < sh - 1 && thick[i + sw])) nx[i] = 1;
    }
    thick = nx;
  }
  const out = new Uint8Array(sn), q = new Int32Array(sn); let qh = 0, qt = 0;
  const push = (i) => { if (!out[i] && !thick[i]) { out[i] = 1; q[qt++] = i; } };
  for (let x = 0; x < sw; x++) { push(x); push((sh - 1) * sw + x); }
  for (let y = 0; y < sh; y++) { push(y * sw); push(y * sw + sw - 1); }
  while (qh < qt) { const i = q[qh++], x = i % sw; if (x > 0) push(i - 1); if (x < sw - 1) push(i + 1); if (i >= sw) push(i - sw); if (i < sn - sw) push(i + sw); }
  // give back the cells the grown walls took from the outside
  for (let k = 0; k < g; k++) {
    const nx = new Uint8Array(out);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      const i = y * sw + x; if (out[i] || wall[i]) continue;
      if ((x > 0 && out[i - 1]) || (x < sw - 1 && out[i + 1]) || (y > 0 && out[i - sw]) || (y < sh - 1 && out[i + sw])) nx[i] = 1;
    }
    out.set(nx);
  }
  const inside = new Uint8Array(sn); let nIn = 0, nPaint = 0;
  for (let i = 0; i < sn; i++) if (!out[i]) { inside[i] = 1; nIn++; if (al[i] >= 0.5) nPaint++; }
  return { inside, wall, cover: nIn ? nPaint / nIn : 1, nIn };
}

export function runLighting(d, p, w, h) {
  const n = w * h; if (!n) return;
  const strength = (p.strength ?? 100) / 100; if (strength <= 0) return;
  const R = Math.max(2, ((p.depth ?? 35) / 100) * Math.min(w, h) * 0.22);
  const detail = (p.detail ?? 40) / 100, shadows = (p.shadows ?? 60) / 100, shine = (p.shine ?? 25) / 100;
  // the form is smooth, so it is worked out on a smaller copy (≤ ~0.4 MP) and read back with
  // bilinear sampling; only the lighting itself runs per full-size pixel
  const sc = Math.min(1, Math.sqrt(4e5 / n)), sw = Math.max(1, Math.round(w * sc)), sh = Math.max(1, Math.round(h * sc)), sn = sw * sh;
  const fx = w / sw, fy = h / sh, Rs = R * sc;
  const al = new Float32Array(sn), lu = new Float32Array(sn);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    // box-average the full-size pixels this small one covers
    const x0 = Math.floor(x * fx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx)), y0 = Math.floor(y * fy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * fy));
    let a = 0, l = 0, c = 0;
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const o = (yy * w + xx) * 4, aa = d[o + 3]; a += aa; l += (d[o] * 0.299 + d[o + 1] * 0.587 + d[o + 2] * 0.114) * aa; c++; }
    al[y * sw + x] = a / c / 255; lu[y * sw + x] = a ? l / a / 255 : 1;
  }
  // line art (lines with empty insides): the form comes from the shapes the lines enclose, each
  // part rounding on its own between its lines; light and shadow are painted into the insides
  const enc = p.lineArt === false ? null : enclosed(al, sw, sh, Math.max(1, Math.round(((p.gaps ?? 30) / 100) * 0.05 * Math.min(w, h) * sc)));
  const lineArt = !!(enc && enc.nIn > 20 && enc.cover < 0.55);
  const inside = lineArt ? enc.inside : (() => { const m = new Uint8Array(sn); for (let i = 0; i < sn; i++) m[i] = al[i] >= 0.5 ? 1 : 0; return m; })();
  const dist = chamfer(inside, sw, sh);
  let distR = null;
  if (lineArt) { const m = new Uint8Array(sn); for (let i = 0; i < sn; i++) m[i] = inside[i] && !enc.wall[i] ? 1 : 0; distR = chamfer(m, sw, sh); }
  // height: a rounded swell inside the outline, lines and dark areas pressed in a little
  const hgt = new Float32Array(sn);
  for (let i = 0; i < sn; i++) {
    if (lineArt) { if (inside[i]) hgt[i] = Rs * (domeF(dist[i] / Rs) * 0.8 + detail * 0.55 * domeF(distR[i] / (Rs * 0.45))); continue; }
    if (!al[i]) continue;
    hgt[i] = Rs * (domeF(dist[i] / Rs) * Math.min(1, al[i] * 2) + detail * 0.18 * (lu[i] - 1));
  }
  // smoothing also melts the ridges a distance field has along a shape's middle
  const sr = Math.round(1 + (0.1 + (p.soft ?? 30) / 100 * 0.4) * Rs);
  boxBlur(hgt, sw, sh, sr); boxBlur(hgt, sw, sh, sr); boxBlur(hgt, sw, sh, Math.max(1, sr >> 1));
  for (let i = 0; i < sn; i++) if (lineArt ? !inside[i] : !al[i]) hgt[i] = 0;
  const sample = (A, x, y) => {
    const u = Math.max(0, Math.min(sw - 1, (x + 0.5) / fx - 0.5)), v = Math.max(0, Math.min(sh - 1, (y + 0.5) / fy - 0.5));
    const x0 = u | 0, y0 = v | 0, x1 = Math.min(sw - 1, x0 + 1), y1 = Math.min(sh - 1, y0 + 1), a = u - x0, b = v - y0;
    return (A[y0 * sw + x0] * (1 - a) + A[y0 * sw + x1] * a) * (1 - b) + (A[y1 * sw + x0] * (1 - a) + A[y1 * sw + x1] * a) * b;
  };
  // the light: a sun (a direction: az around the page, el above it) or a lamp (a point over the
  // canvas at lx, ly — 0–1 across / down — and lampH above it, fading with distance)
  const lamp = p.kind === 'lamp';
  const az = ((p.az ?? 225) * Math.PI) / 180, el = (Math.max(3, Math.min(89, p.el ?? 40)) * Math.PI) / 180;
  const sLx = Math.cos(az) * Math.cos(el), sLy = Math.sin(az) * Math.cos(el), sLz = Math.sin(el);
  const lpx = (p.lx ?? 0.25) * sw, lpy = (p.ly ?? 0.25) * sh, lpz = ((p.lampH ?? 35) / 100) * Math.max(sw, sh) * 0.8 + 2, reach = Math.hypot(sw, sh) * 0.55;
  const pw = 6 + shine * 40;
  const [lr, lg, lb] = hex(p.light), cr = lr / 255, cg = lg / 255, cb = lb / 255;
  const SH = hex(p.shadow || '#2c2450'), shM = Math.max(1, ...SH), SHn = SH.map((v) => v / shM); // shadow hue
  const cast = (p.cast ?? 60) / 100, ao = (p.ao ?? 40) / 100;
  // crease shadow: how far each cell sits below its surroundings
  let cav = null;
  if (ao > 0) { cav = Float32Array.from(hgt); const r = Math.max(2, Math.round(Rs * 0.35)); boxBlur(cav, sw, sh, r); boxBlur(cav, sw, sh, r); for (let i = 0; i < sn; i++) cav[i] = Math.max(0, cav[i] - hgt[i]); }
  let maxH = 0; for (let i = 0; i < sn; i++) if (hgt[i] > maxH) maxH = hgt[i];
  // shading (1 = as painted) and highlight for each cell; full-size pixels read them bilinearly
  const SHD = new Float32Array(sn).fill(1), SPC = new Float32Array(sn);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const i = y * sw + x; if (!inside[i] && !al[i]) continue;
    const gx = (hgt[y * sw + Math.min(sw - 1, x + 1)] - hgt[y * sw + Math.max(0, x - 1)]) * 0.5;
    const gy = (hgt[Math.min(sh - 1, y + 1) * sw + x] - hgt[Math.max(0, y - 1) * sw + x]) * 0.5;
    let nx = -gx, ny = -gy, nz = 1; { const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l; }
    let Lx = sLx, Ly = sLy, Lz = sLz, fall = 1, hdx = Math.cos(az), hdy = Math.sin(az), rise = Math.tan(el), tMax = 250;
    if (lamp) {
      const dx = lpx - x, dy = lpy - y, dz = lpz - hgt[i], D = Math.hypot(dx, dy), l = Math.hypot(dx, dy, dz);
      Lx = dx / l; Ly = dy / l; Lz = dz / l; fall = 1 / (1 + (D / reach) ** 2);
      hdx = D ? dx / D : 0; hdy = D ? dy / D : 0; rise = D ? dz / D : 1e9; tMax = Math.min(250, D);
    }
    // facing the viewer = as painted; turned to the light = brighter; turned away = shadow
    // (relative to a flat patch, scaled so a low light doesn't blow out; soft both ways)
    const dl = (nx * Lx + ny * Ly + nz * Lz - Lz) / Math.max(0.55, Lz);
    let shade = dl >= 0 ? 1 + 0.45 * Math.tanh(dl * 1.4) * (0.5 + shadows * 0.5) : Math.max(0.12, 1 + Math.tanh(dl * 1.2) * 0.85 * shadows);
    let Hx = Lx, Hy = Ly, Hz = Lz + 1; { const l = Math.hypot(Hx, Hy, Hz); Hx /= l; Hy /= l; Hz /= l; }
    let spec = shine > 0 ? Math.max(0, Math.pow(Math.max(0, nx * Hx + ny * Hy + nz * Hz), pw) - Math.pow(Hz, pw)) * shine * 255 * 1.6 : 0;
    // cast shadow: walk towards the light over the form; a taller part in the way shades this
    // spot (softer the farther away it is)
    if (cast > 0 && rise < 1e8) {
      const h0 = hgt[i] + 0.35 + Rs * 0.06; let vis = 1; // small bumps don't cast
      for (let t = 1.5; t < tMax; t += 1 + t * 0.04) {
        const ray = h0 + t * rise; if (ray > maxH) break;
        const qx = (x + hdx * t + 0.5) | 0, qy = (y + hdy * t + 0.5) | 0;
        if (qx < 0 || qy < 0 || qx >= sw || qy >= sh) break;
        const occ = hgt[qy * sw + qx] - ray;
        if (occ > 0) { vis = Math.min(vis, Math.max(0, 1 - occ / (0.8 + Rs * 0.08 + t * 0.12))); if (vis <= 0) break; }
      }
      shade *= 1 - cast * 0.7 * (1 - vis); spec *= vis;
    }
    if (lamp) { shade *= 0.5 + 0.7 * fall; spec *= fall; }
    if (cav) shade *= 1 - ao * 0.6 * Math.min(1, cav[i] / (Rs * 0.1 + 0.5));
    SHD[i] = shade; SPC[i] = spec;
  }
  const insF = new Float32Array(sn); for (let i = 0; i < sn; i++) insF[i] = inside[i];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4, a = d[o + 3];
    const ins = lineArt && sample(insF, x, y) >= 0.5;
    if (!a && !ins) continue;
    const shade = sample(SHD, x, y), spec = sample(SPC, x, y);
    // the light's colour tints what it reaches, the shadow colour what it doesn't
    const lit = Math.max(0, Math.min(1, (shade - 0.6) * 1.5)) * 0.6, dk = Math.max(0, Math.min(1, 1 - shade)) * 0.6;
    const tr = (1 + (cr - 1) * lit) * (1 + (SHn[0] - 1) * dk), tg = (1 + (cg - 1) * lit) * (1 + (SHn[1] - 1) * dk), tb = (1 + (cb - 1) * lit) * (1 + (SHn[2] - 1) * dk);
    let r2 = d[o] * shade * tr + spec * cr, g2 = d[o + 1] * shade * tg + spec * cg, b2 = d[o + 2] * shade * tb + spec * cb;
    r2 = d[o] + (r2 - d[o]) * strength; g2 = d[o + 1] + (g2 - d[o + 1]) * strength; b2 = d[o + 2] + (b2 - d[o + 2]) * strength;
    if (ins && a < 255) {
      // line art: the light / shadow painted into the empty inside — the shadow colour or the
      // light's colour, each as see-through as it is faint; the line (if any) stays on top
      let sr, sg, sb, sa;
      if (shade < 1) { sr = SH[0]; sg = SH[1]; sb = SH[2]; sa = Math.min(0.9, (1 - shade) * 0.95); }
      else { sr = lr; sg = lg; sb = lb; sa = Math.min(0.85, (shade - 1) * 1.3 + spec / 255 * 0.8); }
      sa *= strength;
      const la = a / 255, oa = la + sa * (1 - la);
      if (oa > 0) {
        if (!a) { d[o] = sr; d[o + 1] = sg; d[o + 2] = sb; }
        else { d[o] = (r2 * la + sr * sa * (1 - la)) / oa; d[o + 1] = (g2 * la + sg * sa * (1 - la)) / oa; d[o + 2] = (b2 * la + sb * sa * (1 - la)) / oa; }
        d[o + 3] = oa * 255;
      }
      continue;
    }
    d[o] = r2; d[o + 1] = g2; d[o + 2] = b2;
  }
}
