// Automatic backups, so artwork survives app reinstalls, updates gone wrong, and deleted apps.
//
// 1. On this device (iPad app): after you work, a full backup is written to
//    Files › On My iPad › Inkwell Studio › Backups (the last 5 are kept). These live inside the
//    app's folder, so they protect against mistakes and bad updates, but iOS deletes them if the
//    app itself is deleted. In Safari / the Home Screen web app, which can't write files on its
//    own, you get a weekly reminder to save a backup instead.
// 2. Cloud (optional, survives deleting the app or losing the iPad): every canvas that changed is
//    uploaded as its own small backup file to a private GitHub repository you own, using a
//    fine-grained access key limited to that repository (the same set-up as Inkwell Notes).
import * as store from './storage.js';
import * as Backup from './backup.js';
import { isNative } from './platform.js';
import { toast } from './util.js';

const S_KEY = 'autobackup';
const SECRET = 'inkwellsecret:github'; // not "inkwell:" — so the key is never copied into backups
const KEEP = 5;
const MIN_GAP = 10 * 60e3; // at most one local backup every 10 minutes
const state = () => ({ local: true, remind: true, lastLocal: 0, lastChange: 0, cloud: null, lastRemind: 0, ...store.prefs.get(S_KEY, {}) });
const save = (s) => store.prefs.set(S_KEY, s);
export const getState = state;
export function setState(patch) { save({ ...state(), ...patch }); }
export const cloudToken = () => { try { return localStorage.getItem(SECRET) || ''; } catch { return ''; } };
export const setCloudToken = (t) => { try { if (t) localStorage.setItem(SECRET, t); else localStorage.removeItem(SECRET); } catch { /* ignore */ } };

// called after every successful save of a canvas
export function noteChange() { const s = state(); s.lastChange = Date.now(); save(s); }

let running = null;
// Run whatever is due. Quiet unless something was backed up or went wrong.
export function runSoon(app, delay = 4000) {
  clearTimeout(runSoon.t);
  runSoon.t = setTimeout(() => { if (!app.doc && !running) running = run(app).finally(() => { running = null; }); }, delay);
}
async function run(app) {
  const s = state();
  const metas = await store.listDocs().catch(() => []);
  const brushes = await store.listBrushes().catch(() => []);
  if (!metas.length && !brushes.length) return;
  // 1. local, on the iPad
  if (isNative && s.local && (s.lastChange > s.lastLocal || !s.lastLocal) && Date.now() - s.lastLocal > MIN_GAP) {
    try { await localBackup(); toast('Backed up ✓ (Files › Inkwell Studio › Backups)', 1800); } catch (e) { console.warn('auto backup', e); toast('Automatic backup failed: ' + (e.message || e), 4000); }
  }
  // web: a gentle weekly reminder
  if (!isNative && s.remind) {
    const last = Math.max(Number(localStorage.getItem('inkwell:lastManualBackup') || 0), s.lastCloud || 0);
    if (Date.now() - last > 7 * 864e5 && Date.now() - (s.lastRemind || 0) > 864e5) {
      setState({ lastRemind: Date.now() });
      toast('Reminder: save a backup of your artwork (Gallery › Backup), or turn on Cloud backup there.', 6000);
    }
  }
  // 2. cloud
  if (s.cloud && s.cloud.repo && cloudToken()) {
    try { const n = await cloudBackup(metas); if (n) toast(`Cloud backup ✓ (${n} canvas${n === 1 ? '' : 'es'})`, 1800); }
    catch (e) { console.warn('cloud backup', e); toast('Cloud backup failed: ' + (e.message || e), 4000); }
  }
}

// ───────── local (native app) ─────────
const fs = (method, options) => {
  const cap = window.Capacitor, p = cap.Plugins && cap.Plugins.Filesystem;
  return p && p[method] ? p[method](options) : cap.nativePromise('Filesystem', method, options);
};
const toB64 = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = rej; r.readAsDataURL(blob); });

export async function localBackup() {
  const { blob, canvases } = await Backup.buildBackup({});
  const d = new Date(), name = `Inkwell auto-backup ${Backup.backupStamp(d)} ${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}.inkwellbackup`;
  // written in slices so a big backup never has to cross the native bridge in one piece
  const CH = 6 * 1024 * 1024;
  for (let o = 0; o < blob.size || o === 0; o += CH) {
    const data = await toB64(blob.slice(o, o + CH));
    await fs(o === 0 ? 'writeFile' : 'appendFile', { path: 'Backups/' + name, data, directory: 'DOCUMENTS', recursive: true });
    if (blob.size === 0) break;
  }
  const s = state(); s.lastLocal = Date.now(); save(s);
  // keep the newest few
  const list = await listLocalBackups();
  for (const f of list.slice(KEEP)) await fs('deleteFile', { path: 'Backups/' + f.name, directory: 'DOCUMENTS' }).catch(() => {});
  return { name, canvases, bytes: blob.size };
}
export async function listLocalBackups() {
  if (!isNative) return [];
  try {
    const r = await fs('readdir', { path: 'Backups', directory: 'DOCUMENTS' });
    return (r.files || []).map((f) => (typeof f === 'string' ? { name: f } : f)).filter((f) => /\.inkwellbackup$/.test(f.name))
      .sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || b.name.localeCompare(a.name));
  } catch { return []; }
}
export async function readLocalBackup(name) {
  const r = await fs('readFile', { path: 'Backups/' + name, directory: 'DOCUMENTS' });
  return await (await fetch('data:application/zip;base64,' + r.data)).blob();
}

// ───────── cloud (private GitHub repository) ─────────
async function gh(path, opts = {}) {
  const r = await fetch('https://api.github.com' + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + cloudToken(), Accept: opts.raw ? 'application/vnd.github.raw' : 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (opts.allow && opts.allow.includes(r.status)) return { status: r.status };
  if (!r.ok) {
    let msg = r.status + ''; try { msg = (await r.json()).message || msg; } catch { /* ignore */ }
    if (r.status === 401) msg = 'the access key was refused (expired or mistyped)';
    if (r.status === 404) msg = 'repository not found (check the name, and that the key can read and write it)';
    throw new Error(msg);
  }
  return opts.raw ? r.blob() : r.json();
}
// "owner/name", or just "name" (then your own account)
async function repoPath(repo) {
  if (repo.includes('/')) return repo.replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '');
  const me = await gh('/user');
  return me.login + '/' + repo;
}
export async function testCloud(repo) {
  const full = await repoPath(repo);
  const info = await gh('/repos/' + full);
  if (!info.private) throw new Error('this repository is public — make it private so only you can see your artwork');
  if (info.permissions && !info.permissions.push) throw new Error('the access key can read but not write this repository (give it Contents: Read and write)');
  return { full, branch: info.default_branch || 'main' };
}
const b64 = toB64;

async function headCommit(full, branch) {
  const r = await gh(`/repos/${full}/git/ref/heads/${branch}`, { allow: [404, 409] });
  if (r.status) return null; // empty repository
  return r.object.sha;
}
// Files go up one at a time and are committed every ~40 MB, so a slow or broken connection
// keeps what already went up. A file bigger than PART is stored as numbered parts
// (name.part-1-of-3 …): GitHub refuses very large uploads. 3D library items (downloaded models,
// Clip Studio poses and bodies, saved figures) are one file each, uploaded when added or changed.
const PART = 24e6, BATCH = 40e6;
const assetPath = (id) => 'library3d/' + String(id).replace(/[^\w.-]+/g, '_') + '.inkwellbackup';
// downloaded / imported models are one file each; the small things (Clip Studio poses and body
// types, saved models) go together in one file per kind
const GROUPS = { csppose: 'clip-studio-poses', cspbody: 'clip-studio-bodies' };
function libraryUnits(assets) {
  const units = new Map();
  for (const a of assets) {
    const big = a.kind === 'model' || (a.size || 0) > 2e6;
    const path = big ? assetPath(a.id) : 'library3d/' + (GROUPS[a.kind] || 'saved-' + String(a.kind || 'other').replace(/[^\w-]+/g, '_')) + '.inkwellbackup';
    const u = units.get(path) || { path, items: [], label: big ? (a.name || a.id) : GROUPS[a.kind] ? (a.kind === 'csppose' ? 'Clip Studio poses' : 'Clip Studio body types') : 'saved 3D models' };
    u.items.push(a); units.set(path, u);
  }
  for (const u of units.values()) u.sig = u.items.map(assetSig).sort().join('|');
  return [...units.values()];
}
const assetSig = (a) => [a.size || (a.bytes && a.bytes.byteLength) || 0, a.added || 0, a.name || '', a.updated || 0, JSON.stringify(a.data || a.pose || '').length].join(':');
const PARTS = /^(.*\.inkwellbackup)\.part-(\d+)-of-(\d+)$/;

// upload every canvas (and library file) that changed since its last upload; returns how many
// canvases were uploaded
export async function cloudBackup(metas, { force = false, onProgress } = {}) {
  const s = state(), c = s.cloud; if (!c || !c.repo) return 0;
  const { full, branch } = c.full ? c : await testCloud(c.repo);
  const done = c.done || {}, doneUnits = c.units || {};
  const todo = metas.filter((m) => force || !(done[m.id] >= m.updated));
  // brushes, fonts, palettes and settings: uploaded when they changed
  const libSig = await librarySignature();
  const libTodo = force || libSig !== c.lib;
  const units = libraryUnits(await Backup.myAssets());
  const assetTodo = units.filter((u) => force || doneUnits[u.path] !== u.sig);
  const unitGone = Object.keys(doneUnits).filter((p) => !units.some((u) => u.path === p));
  if (!todo.length && !libTodo && !assetTodo.length && !unitGone.length && c.units) return 0;
  let parent = await headCommit(full, branch);
  if (!parent) { // an empty repository needs a first commit before the Git Data API works
    await gh(`/repos/${full}/contents/README.md`, { method: 'PUT', body: JSON.stringify({ message: 'Inkwell Studio backups', content: btoa(unescape(encodeURIComponent('Automatic backups from Inkwell Studio. Each file in canvases/ is one canvas, library3d/ holds your 3D library; restore it with Gallery › Backup › Restore from cloud.\n'))), branch }) });
    parent = await headCommit(full, branch);
  }
  // what is there now (to replace a file's old parts, or a whole file with parts)
  const existing = await gh(`/repos/${full}/git/trees/${branch}?recursive=1`).then((r) => (r.tree || []).map((e) => e.path)).catch(() => []);
  let tree = [], pending = 0, nDone = 0;
  const newDone = {}, newUnits = {};
  const flush = async (msg) => {
    if (!tree.length) return;
    const baseTree = (await gh(`/repos/${full}/git/commits/${parent}`)).tree.sha;
    const t = await gh(`/repos/${full}/git/trees`, { method: 'POST', body: JSON.stringify({ base_tree: baseTree, tree }) });
    const commit = await gh(`/repos/${full}/git/commits`, { method: 'POST', body: JSON.stringify({ message: msg, tree: t.sha, parents: [parent] }) });
    await gh(`/repos/${full}/git/refs/heads/${branch}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });
    parent = commit.sha; tree = []; pending = 0;
    // remember what is safely in the cloud now
    const s2 = state(); s2.cloud = { ...s2.cloud, full, branch, done: { ...(s2.cloud.done || {}), ...newDone }, units: { ...(s2.cloud.units || {}), ...newUnits } }; s2.lastCloud = Date.now(); save(s2);
  };
  const put = async (path, blob) => {
    const n = blob.size > PART ? Math.ceil(blob.size / PART) : 1;
    const names = n === 1 ? [path] : Array.from({ length: n }, (_, k) => `${path}.part-${k + 1}-of-${n}`);
    for (let k = 0; k < n; k++) {
      const piece = n === 1 ? blob : blob.slice(k * PART, (k + 1) * PART);
      const sha = (await gh(`/repos/${full}/git/blobs`, { method: 'POST', body: JSON.stringify({ content: await b64(piece), encoding: 'base64' }) })).sha;
      tree.push({ path: names[k], mode: '100644', type: 'blob', sha });
    }
    // old copies of this file in another shape go
    for (const p of existing) if ((p === path || (PARTS.exec(p) || [])[1] === path) && !names.includes(p)) tree.push({ path: p, mode: '100644', type: 'blob', sha: null });
    pending += blob.size;
  };
  let i = 0;
  const total = todo.length + assetTodo.length + (libTodo ? 1 : 0);
  for (const m of todo) {
    onProgress && onProgress(`Uploading ${++i} / ${total}: ${m.name}`);
    const { blob } = await Backup.buildBackup({ onlyIds: [m.id] });
    await put(`canvases/${m.id}.inkwellbackup`, blob);
    newDone[m.id] = m.updated; nDone++;
    if (pending > BATCH) await flush(`Backup (canvases so far: ${nDone})`);
  }
  for (const u of assetTodo) {
    onProgress && onProgress(`Uploading ${++i} / ${total}: 3D library · ${u.label}`);
    const { blob } = await Backup.buildBackup({ assetList: u.items });
    await put(u.path, blob);
    newUnits[u.path] = u.sig;
    if (pending > BATCH) await flush('Backup (3D library)');
  }
  // 3D library files for things you deleted (or from an older layout) go
  const keep = new Set(units.map((u) => u.path));
  for (const p of existing) { const base = (PARTS.exec(p) || [])[1] || p; if (base.startsWith('library3d/') && !keep.has(base)) tree.push({ path: p, mode: '100644', type: 'blob', sha: null }); }
  for (const p of unitGone) newUnits[p] = undefined;
  if (libTodo) {
    onProgress && onProgress(`Uploading ${++i} / ${total}: brushes, fonts, palettes and settings`);
    const { blob } = await Backup.buildBackup({ library: true, library3d: false });
    await put('library.inkwellbackup', blob);
  }
  // a readable list of what is in the backup
  const all = { ...(c.names || {}) }; for (const m of metas) all[m.id] = m.name;
  const listing = JSON.stringify(Object.entries(all).map(([id, name]) => ({ id, name, file: `canvases/${id}.inkwellbackup` })), null, 1);
  tree.push({ path: 'canvases.json', mode: '100644', type: 'blob', content: listing });
  await flush(`Backup ${todo.length} canvas${todo.length === 1 ? '' : 'es'}${assetTodo.length ? ` and ${assetTodo.length} 3D library item${assetTodo.length === 1 ? '' : 's'}` : ''}`);
  const s2 = state(); s2.cloud = { ...s2.cloud, names: all, lib: libSig, units: Object.fromEntries(Object.entries(s2.cloud.units || {}).filter(([, v]) => v)) }; delete s2.cloud.assets; save(s2);
  return todo.length;
}
// changes whenever a brush, font or palette is added, edited or removed (the 3D library is
// tracked item by item)
async function librarySignature() {
  const parts = [];
  for (const name of ['brushes', 'fonts']) { const recs = await store.dumpStore(name).catch(() => []); parts.push(name, recs.length, JSON.stringify(recs, (k, v) => (v instanceof Blob ? v.size : v instanceof ArrayBuffer ? v.byteLength : v)).length); }
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith('inkwell:') && !/^inkwell:(autobackup|learn\.|color|lastManualBackup|penSeen|penHasPressure|mig\.)/.test(k)) parts.push(k, (localStorage.getItem(k) || '').length); }
  return parts.join('|');
}
// every backup file in the cloud (a file kept in parts is one entry with all its parts)
export async function listCloud() {
  const s = state(), c = s.cloud; if (!c || !c.repo) throw new Error('Cloud backup is not set up');
  const { full, branch } = c.full ? c : await testCloud(c.repo);
  const r = await gh(`/repos/${full}/git/trees/${branch}?recursive=1`, { allow: [404, 409] });
  if (r.status) return [];
  const files = new Map();
  for (const e of r.tree) {
    const pm = PARTS.exec(e.path), path = pm ? pm[1] : e.path;
    if (!/^(canvases\/.*|library3d\/.*|library)\.inkwellbackup$/.test(path)) continue;
    const f = files.get(path) || { path, full, parts: [], name: path.startsWith('canvases/') ? ((c.names || {})[path.slice(9, -14)] || path) : path.startsWith('library3d/') ? '3D library' : 'Brushes, fonts and settings' };
    if (pm) f.parts[+pm[2] - 1] = { sha: e.sha, of: +pm[3] }; else f.sha = e.sha;
    files.set(path, f);
  }
  // the 3D library first, so canvases that use it find it; then the canvases; settings last
  const rank = (p) => (p.startsWith('library3d/') ? 0 : p.startsWith('canvases/') ? 1 : 2);
  return [...files.values()].filter((f) => f.sha || (f.parts.length && f.parts.length === f.parts[0].of && f.parts.every(Boolean))).sort((a, b) => rank(a.path) - rank(b.path));
}
export async function restoreCloud({ onProgress } = {}) {
  const files = await listCloud();
  let n = 0, k = 0;
  for (const f of files) {
    onProgress && onProgress(`Restoring ${++k} / ${files.length}: ${f.name}`);
    const blob = f.sha ? await gh(`/repos/${f.full}/git/blobs/${f.sha}`, { raw: true })
      : new Blob(await Promise.all(f.parts.map((p) => gh(`/repos/${f.full}/git/blobs/${p.sha}`, { raw: true }))));
    const r = await Backup.importBackup(blob);
    n += r.canvases;
  }
  return n;
}
