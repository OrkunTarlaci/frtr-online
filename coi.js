// sw.js'yi kaydeder; sayfa henüz "cross-origin isolated" değilse service worker devreye girince BİR KEZ yeniler.
(function () {
  if (window.crossOriginIsolated) { sessionStorage.removeItem('frtr-coi'); return; }
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(() => {
    if (sessionStorage.getItem('frtr-coi')) return;   // yenilemeye rağmen olmadıysa döngüye girme
    sessionStorage.setItem('frtr-coi', '1');
    location.reload();
  }).catch(() => {});
})();
