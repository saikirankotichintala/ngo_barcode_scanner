import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";

function offlineShell() {
  return {
    name: "offline-authenticity-shell",
    generateBundle(_, bundle) {
      const files = Object.keys(bundle).filter(name => /\.(js|css|png|svg|webp)$/.test(name)).map(name => `/${name}`);
      const version = createHash("sha256").update(files.join(",")).digest("hex").slice(0, 12);
      this.emitFile({ type: "asset", fileName: "sw.js", source: `
const CACHE = 'ngo-shell-${version}';
const FILES = ${JSON.stringify(["/", "/index.html", "/ngo-logo.png", ...files])};
self.addEventListener('install', event => event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES))));
self.addEventListener('activate', event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('ngo-shell-') && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim())));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== self.location.origin) return;
  const path = new URL(event.request.url).pathname;
  if (!FILES.includes(path) && event.request.mode !== 'navigate') return;
  event.respondWith(caches.open(CACHE).then(async cache => {
    const cached = await cache.match(event.request.mode === 'navigate' ? '/index.html' : event.request);
    return cached || fetch(event.request);
  }));
});` });
    }
  };
}

export default defineConfig({
  plugins: [react(), offlineShell()]
});
