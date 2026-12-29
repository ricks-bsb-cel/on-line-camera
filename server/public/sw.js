// Notificações de início. O link do convite fica guardado só neste navegador.
const scope = new URL(self.registration.scope).pathname;
const saved = async () => (scope !== "/" ? scope : (await (await caches.open("convite")).match("/link"))?.text());

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  e.waitUntil((async () => {
    const link = await saved();
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // Quem já está vendo não precisa do aviso. Safari exige mostrar sempre.
    if (/Chrome\//.test(navigator.userAgent) && pages.some((p) => p.visibilityState === "visible" && new URL(p.url).pathname === link)) return;
    const name = await (await (await caches.open("convite")).match(`/nome${scope}`))?.text();
    await self.registration.showNotification(name || "Começou agora!", {
      body: name ? "Começou agora! Toque para assistir." : "Transmissão ao vivo. Toque para assistir.",
      icon: "/icon-512.png", badge: "/badge.png", tag: "ao-vivo", renotify: true, lang: "pt-BR",
    });
  })());
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const link = (await saved()) ?? "/";
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = pages.find((p) => new URL(p.url).pathname === link);
    return open ? open.focus() : self.clients.openWindow(link);
  })());
});
