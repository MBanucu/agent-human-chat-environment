// Minimal service worker: shows the "all agents idle" browser notification.
// Chrome on Android has no Notification constructor in the page, so the page
// asks this worker to show the notification instead.
self.addEventListener('install', () => {
	self.skipWaiting();
});
self.addEventListener('activate', (event) => {
	event.waitUntil(self.clients.claim());
});
self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	event.waitUntil(
		self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
			for (const client of windows) {
				if ('focus' in client) return client.focus();
			}
			return self.clients.openWindow('/');
		})
	);
});
