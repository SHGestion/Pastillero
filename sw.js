/* Pastillero — service worker: funciona sin conexión y maneja los toques en los avisos */
const CACHE = 'pastillero-v17';
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './icon-maskable-512.png', './recordatorio.mp3'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  if (req.mode === 'navigate') {
    // red primero (para recibir actualizaciones), caché si no hay conexión
    e.respondWith(fetch(req).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)); return r; })
      .catch(() => caches.match('./index.html')));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req)));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const key = e.notification.data && e.notification.data.key;
  const type = e.action === 'take' ? 'take' : 'open';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (all.length) {
      const c = all[0];
      try { await c.focus(); } catch (_) {}
      if (key) c.postMessage({ type, key });
      return;
    }
    await self.clients.openWindow('./' + (key ? `?${type}=${encodeURIComponent(key)}` : ''));
  })());
});

// ---------- Avisos push (llegan aunque la app esté cerrada) ----------
// El servidor solo "despierta" al teléfono; el texto se arma con los datos guardados aquí por la app.
function kv(mode, fn) {
  return new Promise(res => {
    const r = indexedDB.open('pastillero_push', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => res(null);
    r.onsuccess = () => {
      const db = r.result, t = db.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => { db.close(); res(q && q.result); }; t.onerror = () => { db.close(); res(null); };
    };
  });
}
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    const now = Date.now();
    const items = (await kv('readonly', s => s.get('items'))) || [];
    const shown = (await kv('readonly', s => s.get('shown'))) || {};
    const due = items.filter(i => i.at <= now + 30000 && i.at >= now - 20 * 60000 && !shown[i.tag + '|' + i.at]);
    const byTag = {}; for (const i of due) if (!byTag[i.tag] || byTag[i.tag].at < i.at) byTag[i.tag] = i;
    let list = Object.values(byTag), renotify = true;
    if (!list.length) { // aviso repetido: se vuelve a mostrar el mismo, sin duplicar
      list = items.filter(i => i.at <= now + 30000 && i.at > now - 3 * 60000).slice(-1); renotify = false;
    }
    if (!list.length) {
      await self.registration.showNotification('Pastillero', { body: 'Tienes un recordatorio. Toca para verlo.', tag: 'pastillero', icon: 'icon-192.png', badge: 'icon-192.png' });
      return;
    }
    for (const i of list) {
      shown[i.tag + '|' + i.at] = now;
      if (i.check) { await showCheck(i); continue; }
      await self.registration.showNotification(i.title, {
        body: i.body, tag: i.tag, renotify, requireInteraction: !!i.key, data: { key: i.key || null },
        icon: 'icon-192.png', badge: 'icon-192.png', vibrate: [300, 120, 300, 120, 300],
        actions: i.key ? [{ action: 'take', title: '✓ Listo, registrar' }] : []
      });
    }
    for (const k of Object.keys(shown)) if (now - shown[k] > 2 * 86400000) delete shown[k];
    await kv('readwrite', s => s.put(shown, 'shown'));
  })());
});

// ---------- Verificación del cuidador: ¿la persona registró su toma? ----------
const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function gunzip(u8) { const st = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip')); return new Uint8Array(await new Response(st).arrayBuffer()); }
async function showCheck(i) {
  const c = i.check; let state = 'unknown', when = '';
  try {
    const key = await kv('readonly', s => s.get('gk:' + c.gid));
    const r = await fetch(c.url + '/grp/' + c.gid, { cache: 'no-store' });
    if (key && r.ok) {
      const j = await r.json();
      let u8 = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(j.iv) }, key, b64d(j.data)));
      if (j.z) u8 = await gunzip(u8);
      const B = JSON.parse(new TextDecoder().decode(u8)), tomb = B.tomb || {};
      const l = (B.logs || []).find(x => x.key === c.key && !(tomb[x.id] >= (x.upd || 0)));
      if (l && l.status === 'taken') { state = 'ok'; const d = new Date(l.takenAt); when = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
      else if (l && l.status === 'skipped') state = 'skip';
      else state = 'missing';
    }
  } catch (e) { state = 'unknown'; }
  const base = { tag: i.tag, icon: 'icon-192.png', badge: 'icon-192.png', data: {} };
  if (state === 'ok') return self.registration.showNotification(c.ok, { ...base, body: `Toma de las ${c.t} registrada a las ${when}`, silent: true });
  if (state === 'skip') return self.registration.showNotification(i.title.replace('no ha registrado su remedio', 'omitió su remedio'), { ...base, body: i.body.replace('aún no está registrado', 'marcado como omitido') });
  return self.registration.showNotification(i.title, { ...base, body: i.body + (state === 'unknown' ? ' (no se pudo verificar, sin conexión)' : ''), requireInteraction: true, vibrate: [300, 120, 300], renotify: true });
}
