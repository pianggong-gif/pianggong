// 程序文件缓存（可离线打开）；调查清单 data/tasks.json 先取网络、失败用缓存
const CACHE = 'pg-voice-app-1.2.3';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'zip.js', 'wav.js', 'recorder-worklet.js', 'manifest.webmanifest', 'data/py2ipa.json', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== 'pg-voice-data').map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  if (u.pathname.endsWith('/data/tasks.json')) {
    e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open('pg-voice-data').then(ca => ca.put('data/tasks.json', c)); return r; })
      .catch(() => caches.open('pg-voice-data').then(ca => ca.match('data/tasks.json'))));
    return;
  }
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(r => r || fetch(e.request)));
});
