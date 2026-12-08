/* Service worker do Painel de Gestão Mellpe: abrir Entregas sem internet (aplicativo instalado).
   Escopo: a pasta do GitHub Pages (/mellpe/). Registrado pelo index.html com caminho relativo,
   só fora do preview e só em https (ou localhost).
   - Navegação / index.html: rede primeiro (deploy novo nunca fica preso), cache quando sem internet.
   - logo.jpg, manifest e ícones (mesma origem): cache primeiro, atualizado em segundo plano.
   - CDNs versionados (Chart.js, SheetJS, Google Fonts css+woff2, módulos do Firebase em
     www.gstatic.com/firebasejs/<versão>/…): cache primeiro, guardados na hora do uso. A versão do SDK
     do Firebase NÃO fica fixada aqui: ela vem na própria URL (FIREBASE_SDK_VERSAO do index.html), e o
     index.html pede o pré-carregamento dessas URLs por mensagem ao abrir Entregas com internet.
   - NUNCA guarda chamadas ao proxy, ao Firestore, ao identitytoolkit nem ao securetoken: tudo o que não
     está na lista acima passa direto para a rede, sem cache. */
const VERSAO_CACHE = 'mellpe-v1';
const ESTATICOS = ['./', './index.html', './logo.jpg', './manifest.webmanifest', './icone-192.png', './icone-512.png', './apple-touch-icon.png'];
const CDNS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const RE_FIREBASE_SDK = /^https:\/\/www\.gstatic\.com\/firebasejs\/\d+\.\d+\.\d+\/[a-z0-9-]+\.js$/;
const URL_INDEX = new URL('./index.html', self.registration.scope).href;

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(VERSAO_CACHE).then((c) => Promise.all(ESTATICOS.map((u) =>
    fetch(new Request(u, { cache: 'reload' })).then((r) => (r.ok ? c.put(u === './' ? URL_INDEX : u, r) : null)).catch(() => null)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.indexOf('mellpe-') === 0 && k !== VERSAO_CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function cacheavelExterno(url) {
  return CDNS.includes(url.hostname) || RE_FIREBASE_SDK.test(url.href);
}
function mesmaOrigemEstatico(url) {
  return url.origin === self.location.origin && url.href.indexOf(self.registration.scope) === 0 && /\.(jpg|png|webmanifest)$/.test(url.pathname);
}

async function redePrimeiro(req) {
  const c = await caches.open(VERSAO_CACHE);
  try {
    const r = await fetch(req);
    if (r.ok) c.put(URL_INDEX, r.clone());
    return r;
  } catch (e) {
    const guardada = await c.match(URL_INDEX);
    if (guardada) return guardada;
    throw e;
  }
}
async function cachePrimeiro(req, atualizar) {
  const c = await caches.open(VERSAO_CACHE);
  const guardada = await c.match(req);
  const buscar = fetch(req).then((r) => {
    if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone());
    return r;
  });
  if (guardada) {
    if (atualizar) buscar.catch(() => null);
    return guardada;
  }
  return buscar;
}

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (req.mode === 'navigate' && url.origin === self.location.origin) return ev.respondWith(redePrimeiro(req));
  if (mesmaOrigemEstatico(url)) return ev.respondWith(cachePrimeiro(req, true));
  if (cacheavelExterno(url)) return ev.respondWith(cachePrimeiro(req, false));
  // Proxy, Firestore, login do Firebase e qualquer outra coisa: direto para a rede, sem cache.
});

// Pré-carregamento pedido pela página (index.html, logo e módulos do Firebase da versão em uso).
self.addEventListener('message', (ev) => {
  const d = ev.data;
  if (!d || d.tipo !== 'precarregar' || !Array.isArray(d.urls)) return;
  ev.waitUntil(caches.open(VERSAO_CACHE).then((c) => Promise.all(d.urls.slice(0, 20).map(async (u) => {
    let url;
    try { url = new URL(u); } catch (_) { return; }
    const ehIndex = url.href === URL_INDEX;
    if (!ehIndex && !mesmaOrigemEstatico(url) && !RE_FIREBASE_SDK.test(url.href)) return;
    if (!ehIndex && await c.match(url.href)) return;
    try {
      const r = await fetch(url.href, ehIndex ? { cache: 'reload' } : { mode: 'cors' });
      if (r.ok) await c.put(url.href, r);
    } catch (_) { /* sem rede: fica para a próxima */ }
  }))).then(() => (ev.source && ev.source.postMessage ? ev.source.postMessage({ tipo: 'precarregado' }) : null)));
});
