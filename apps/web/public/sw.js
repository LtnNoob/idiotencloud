// Service Worker der IdiotenCloud: zeigt Meldungen von "Meine Sitzungen" (Web Push, Inhalt Ende-zu-Ende verschlüsselt
// von der Graph) und öffnet beim Antippen die Sitzung. Keine Zwischenspeicherung von Seiten.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

/** nur Adressen dieser Herkunft (Pfad beginnt mit genau einem "/") */
const safeUrl = (u) => {
  if (typeof u !== "string" || !/^\/(?![/\\])/.test(u)) return "/sitzungen";
  // "/\host" löst der Browser als fremde Adresse auf: Herkunft nach dem Auflösen vergleichen
  try { return new URL(u, self.location.origin).origin === self.location.origin ? u : "/sitzungen"; } catch { return "/sitzungen"; }
};

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = {}; }
  const title = typeof d.title === "string" && d.title ? d.title.slice(0, 120) : "IdiotenCloud";
  e.waitUntil(self.registration.showNotification(title, {
    body: typeof d.body === "string" ? d.body.slice(0, 300) : "",
    tag: typeof d.tag === "string" ? d.tag.slice(0, 100) : undefined,
    renotify: true,
    icon: "/icon.svg",
    badge: "/icon.svg",
    data: { url: safeUrl(d.url) },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(safeUrl(e.notification.data && e.notification.data.url), self.location.origin).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin !== self.location.origin) continue;
      try { await c.navigate(url); } catch { /* fremd gesteuertes Fenster */ }
      return c.focus();
    }
    return self.clients.openWindow(url);
  })());
});
