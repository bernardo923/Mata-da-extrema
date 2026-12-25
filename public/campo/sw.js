// Service worker da tela de campo: guarda a página para abrir sem sinal.
// Estratégia: rede primeiro (pega atualizações), cache se estiver sem sinal ou se a rede demorar. A API nunca é cacheada.
const CACHE = 'campo-v1';
const ARQUIVOS = ['./', 'index.html', 'campo.css', 'campo.js', 'manifest.json', 'icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ARQUIVOS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const doCache = () => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'));
  const rede = fetch(e.request).then(r => {
    if (r.ok) {
      const copia = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copia));
    }
    return r;
  });
  // sinal fraco: se a rede não responder em 4 s, abre a cópia guardada
  const espera = new Promise(ok => setTimeout(ok, 4000)).then(doCache).then(r => r || rede);
  e.respondWith(Promise.race([rede, espera]).catch(doCache));
});
