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
  const targetBase = urlToOpen.split('#')[0].split('?')[0];

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async windowClients => {
      // 1. Ưu tiên focus tab/cửa sổ đang mở đúng chat.html
      for (const client of windowClients) {
        const clientBase = (client.url || '').split('#')[0].split('?')[0];
        if (clientBase === targetBase && 'focus' in client) {
          return client.focus();
        }
      }
      // 2. Nếu PWA đang mở ở trang khác (ví dụ index.html của Tutor), điều hướng thẳng sang chat.html rồi focus
      if (windowClients.length > 0) {
        const client = windowClients[0];
        if ('navigate' in client) {
          try {
            const navigated = await client.navigate(urlToOpen);
            if (navigated && 'focus' in navigated) return navigated.focus();
          } catch {}
        }
        if ('focus' in client) {
          return client.focus();
        }
      }
      // 3. Nếu chưa mở cửa sổ nào, mở trực tiếp chat.html
      if (clients.openWindow) return clients.openWindow(urlToOpen);
    })
  );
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
