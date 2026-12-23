// Makes the page installable as an app and opens it offline, as the Gripora
// Configurator's web build does. The build (tools/copy-site.mjs) stamps the version
// and the list of files, so each deploy drops the previous build's cache.
//
// Only the page itself is cached. The catalogue is fetched from the network first and
// falls back to the last copy; release ZIPs and GitHub are never cached here, because
// every download is checked against its SHA-256 anyway and they are large.

const CACHE_PREFIX = `gripora-updater@${self.registration.scope}@`;
const CACHE_VERSION = `${CACHE_PREFIX}__UPDATER_VERSION__`;
const APP_SHELL = __APP_SHELL__;
const CATALOGUE = new URL("catalog.json", self.registration.scope).pathname;

self.addEventListener("install", (event) => {
  // cache: "reload" skips the HTTP cache, so a new build never stores files of the previous one.
  event.waitUntil(caches.open(CACHE_VERSION).then(async (cache) => {
    await cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: "reload" })));
    // The catalogue too, so the first visit is enough to open offline. A failure here only
    // means there is no offline copy yet; the page still works online.
    try {
      const response = await fetch(new Request(CATALOGUE, { cache: "reload" }));
      if (response.ok) await cache.put(CATALOGUE, response);
    } catch { /* offline during install */ }
  }));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(keepCatalogue().then(() => caches.keys())
    .then((names) => Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_VERSION)
      .map((name) => caches.delete(name))))
    .then(() => self.clients.claim()));
});

// A new build whose own catalogue request failed at install keeps the previous build's copy.
async function keepCatalogue() {
  const mine = await caches.open(CACHE_VERSION);
  if (await mine.match(CATALOGUE)) return;
  for (const name of await caches.keys()) {
    if (!name.startsWith(CACHE_PREFIX) || name === CACHE_VERSION) continue;
    const previous = await (await caches.open(name)).match(CATALOGUE);
    if (previous) { await mine.put(CATALOGUE, previous); return; }
  }
}

function offlineCopy() {
  return caches.open(CACHE_VERSION).then((cache) => cache.match(CATALOGUE)).then((hit) => {
    if (!hit) return null;
    // Tells the page this is the last copy, not the live catalogue.
    const headers = new Headers(hit.headers);
    headers.set("x-updater-offline", "1");
    return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/packages/")) return;
  if (url.pathname.endsWith("/catalog.json")) {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.put(CATALOGUE, copy)));
        return response;
      }
      // A server error answers with the last copy when there is one.
      return offlineCopy().then((copy) => copy ?? response);
    }).catch(() => offlineCopy().then((copy) => copy ?? Response.error())));
    return;
  }
  event.respondWith(caches.open(CACHE_VERSION).then((cache) => cache.match(request, { ignoreSearch: true }))
    .then((hit) => hit ?? fetch(request)));
});
