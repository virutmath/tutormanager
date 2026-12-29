// sw.js v2 — always route chat notification clicks to chat.html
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
      // 1. Đang mở sẵn chat.html -> focus ngay
      for (const client of windowClients) {
        const clientBase = (client.url || '').split('#')[0].split('?')[0];
        if (clientBase === targetBase && 'focus' in client) {
          return client.focus();
        }
      }
      // 2. Đang mở trang khác (như index.html) -> focus, gửi lệnh OPEN_CHAT, và navigate thẳng sang chat.html
      if (windowClients.length > 0) {
        const client = windowClients[0];
        if ('focus' in client) {
          try { await client.focus(); } catch {}
        }
        try {
          client.postMessage({ type: 'OPEN_CHAT', url: urlToOpen });
        } catch {}
        if ('navigate' in client) {
          try {
            const navigated = await client.navigate(urlToOpen);
            if (navigated && 'focus' in navigated) return navigated.focus();
            return;
          } catch {}
        }
        // Fallback nếu không navigate được
        if (clients.openWindow) return clients.openWindow(urlToOpen);
        return;
      }
      // 3. Chưa có cửa sổ nào -> mở trực tiếp chat.html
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
