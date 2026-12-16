// FireRed TR Online — "cross-origin isolation" yardımcısı (2026-12-16).
// Emülatör (mGBA, iş parçacıklı WebAssembly) SharedArrayBuffer ister; tarayıcı bunu yalnız sayfa COOP + COEP başlıklarıyla
// gelirse açar. GitHub Pages gibi başlık ayarlanamayan barındırmalarda bu service worker her yanıta o başlıkları ekler.
// (sunucu.js zaten ekliyor; orada da zararsız.) coi.js kaydeder ve sayfayı bir kez yeniler.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.cache === 'only-if-cached' && r.mode !== 'same-origin') return;
  if (new URL(r.url).origin !== self.location.origin) return;   // yalnız kendi dosyalarımız
  e.respondWith(fetch(r).then(yanit => {
    if (yanit.status === 0) return yanit;
    const b = new Headers(yanit.headers);
    b.set('Cross-Origin-Embedder-Policy', 'require-corp');
    b.set('Cross-Origin-Opener-Policy', 'same-origin');
    b.set('Cross-Origin-Resource-Policy', 'same-origin');
    return new Response(yanit.body, { status: yanit.status, statusText: yanit.statusText, headers: b });
  }));
});
