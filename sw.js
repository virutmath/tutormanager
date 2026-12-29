self.addEventListener('install', event => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  const targetPath = (event.notification.data && event.notification.data.url) || './chat.html';
  const urlToOpen = new URL(targetPath, self.registration.scope).href;
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windowClients => {
    for (let i = 0; i < windowClients.length; i++) {
      const client = windowClients[i];
      if (client.url.startsWith(urlToOpen) || client.url === urlToOpen) {
        return client.focus();
      }
    }
    if (clients.openWindow) return clients.openWindow(urlToOpen);
  }));
});

self.addEventListener('push', function(event) {
  let data = {};
  try { data = event.data.json(); } catch (e) { try { data = { body: event.data.text() }; } catch (e2) { data = {}; } }
  const title = data.title || 'Tin nhắn mới';
  const options = {
    body: data.body || '',
    icon: data.icon || './icons/icon.svg',
    badge: data.badge || './icons/icon.svg',
    tag: data.tag || 'chat-message',
    renotify: true,
    vibrate: [150, 80, 150],
    data: { url: data.url || './chat.html', ...data },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});
