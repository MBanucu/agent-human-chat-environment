// Service worker for the "all agents idle" alert. The page asks it to show
// the notification while the tab is open (Chrome on Android has no
// Notification constructor in the page); Web Push wakes it when Chrome is
// fully closed.
const DEFAULT_NOTIFICATION = {
	title: 'All agents are idle',
	body: 'All agents are idle.',
	tag: 'all-idle',
	url: '/'
};

self.addEventListener('install', () => {
	self.skipWaiting();
});
self.addEventListener('activate', (event) => {
	event.waitUntil(self.clients.claim());
});
self.addEventListener('push', (event) => {
	let data = DEFAULT_NOTIFICATION;
	try {
		if (event.data) data = { ...DEFAULT_NOTIFICATION, ...event.data.json() };
	} catch {
		// Keep the default text when the payload is not JSON.
	}
	event.waitUntil(
		self.registration.showNotification(data.title, {
			body: data.body,
			tag: data.tag,
			data: { url: data.url }
		})
	);
});
self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const target = (event.notification.data && event.notification.data.url) || '/';
	event.waitUntil(
		self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
			for (const client of windows) {
				if ('focus' in client) return client.focus();
			}
			return self.clients.openWindow(target);
		})
	);
});
