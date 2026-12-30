self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch (_) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || 'NFL Playoff Pickems', { body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png' }),
    self.clients.matchAll({ type: 'window' }).then(c => c.forEach(w => w.postMessage('refresh')))
  ]));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(c => c.length ? c[0].focus() : self.clients.openWindow(self.registration.scope)));
});
