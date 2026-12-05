// Platform glue: native iPad app (Capacitor), Home Screen web app, or plain browser.
// (guarded so this module can also load inside Web Workers, which have no window)
const W = typeof window !== 'undefined' ? window : null;
const cap = W && W.Capacitor;

export const isNative = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
export const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// Calls a native Capacitor plugin. Works without bundling @capacitor/core because the
// iOS shell injects window.Capacitor with the bridge.
function native(plugin, method, options) {
  const p = cap.Plugins && cap.Plugins[plugin];
  if (p && typeof p[method] === 'function') return p[method](options);
  return cap.nativePromise(plugin, method, options);
}

const toBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1] || '');
  r.onerror = rej;
  r.readAsDataURL(blob);
});

// Native app: save into Documents/Exports (visible in the Files app under
// "On My iPad › Inkwell Studio") and open the share sheet (Save Image, AirDrop, …).
export async function nativeSave(blob, filename) {
  const { uri } = await native('Filesystem', 'writeFile', {
    path: 'Exports/' + filename, data: await toBase64(blob), directory: 'DOCUMENTS', recursive: true,
  });
  try { await native('Share', 'share', { title: filename, files: [uri] }); }
  catch (e) { /* share sheet dismissed — the file is still in Files */ }
  return uri;
}

// Native camera (UIImagePickerController via @capacitor/camera). Returns a Blob, or null if
// the user cancelled. Uses a file URI rather than base64 so big photos don't bloat memory.
export async function nativeTakePhoto() {
  try {
    const r = await native('Camera', 'getPhoto', { source: 'CAMERA', resultType: 'uri', quality: 92, correctOrientation: true, saveToGallery: false, width: 4096, height: 4096 });
    const url = r.webPath || (r.path && cap.convertFileSrc ? cap.convertFileSrc(r.path) : r.path);
    if (!url) return null;
    return await (await fetch(url)).blob();
  } catch (e) {
    const m = String((e && e.message) || e);
    if (/cancel/i.test(m)) return null;
    throw e;
  }
}

// several files in one share sheet (native app): all written to Exports first
export async function nativeSaveMany(list) {
  const uris = [];
  for (const { blob, name } of list) { const { uri } = await native('Filesystem', 'writeFile', { path: 'Exports/' + name, data: await toBase64(blob), directory: 'DOCUMENTS', recursive: true }); uris.push(uri); }
  try { await native('Share', 'share', { title: list.length + ' files', files: uris }); }
  catch (e) { /* share sheet dismissed — the files are still in Files */ }
  return uris;
}
export async function webShareMany(list) {
  if (!navigator.canShare) return false;
  const files = list.map(({ blob, name }) => new File([blob], name, { type: blob.type || 'application/octet-stream' }));
  if (!navigator.canShare({ files })) return false;
  try { await navigator.share({ files }); return true; }
  catch (e) { return e && e.name === 'AbortError'; }
}

// Home Screen / Safari: prefer the system share sheet when it can take files.
export async function webShare(blob, filename) {
  if (!isIOS || !navigator.canShare) return false;
  const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
  if (!navigator.canShare({ files: [file] })) return false;
  try { await navigator.share({ files: [file], title: filename }); return true; }
  catch (e) { return e && e.name === 'AbortError'; }
}

// iOS greys out files whose extension it doesn't recognise (.sut, .brush, .inkwell…)
// when they're listed in `accept`, so only keep the filter for plain image picks there.
export function pickerAccept(accept) {
  if (!isIOS || !accept) return accept;
  return /^(image\/\*|image\/[\w+.-]+)(,\s*image\/[\w+.-]+)*$/.test(accept) ? accept : '';
}
