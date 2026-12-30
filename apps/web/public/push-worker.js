self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const message = event.data?.json();
  if (!message) return;
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      icon: "/icon-192.png",
      data: { path: message.path },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = event.notification.data?.path;
  if (
    typeof path !== "string" ||
    !/^\/(inbox(\?(ask|group)=[\da-f-]+)?|backups|runs\/[\da-f-]+)$/i.test(path)
  )
    return;
  event.waitUntil(
    (async () => {
      const url = new URL(path, self.location.origin);
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const app = windows.find((client) => client.url === url.href) ?? windows[0];
      if (app) {
        const target = app.url === url.href ? app : await app.navigate(url.href).catch(() => null);
        if (target) return target.focus();
      }
      return self.clients.openWindow(url.href);
    })(),
  );
});
