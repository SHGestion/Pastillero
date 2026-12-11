/* Pastillero — service worker: funciona sin conexión y maneja los toques en los avisos */
const CACHE = 'pastillero-v15';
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
