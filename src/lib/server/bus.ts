import type { MessageDto } from './messages';

type Listener = (message: MessageDto) => void;

export type PluginInvalidationEvent = {
	plugin: string;
	room_id: string;
};

export type RoomClearEvent = {
	archive_id: number;
	cleared_at: string;
	cleared_by: {
		id: string;
		username: string;
		display_name: string;
	} | null;
	cleared_count: number;
};

type ClearListener = (event: RoomClearEvent) => void;
type PluginListener = (event: PluginInvalidationEvent) => void;
type PluginSettingsListener = () => void;

const rooms = new Map<string, Set<Listener>>();
const clearListenersByRoom = new Map<string, Set<ClearListener>>();
const pluginListenersByRoom = new Map<string, Set<PluginListener>>();
const pluginSettingsListeners = new Set<PluginSettingsListener>();

export function subscribe(roomId: string, listener: Listener): () => void {
	let listeners = rooms.get(roomId);
	if (!listeners) {
		listeners = new Set();
		rooms.set(roomId, listeners);
	}
	listeners.add(listener);
	return () => {
		const current = rooms.get(roomId);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) rooms.delete(roomId);
	};
}

export function publish(roomId: string, message: MessageDto): void {
	const listeners = rooms.get(roomId);
	if (!listeners) return;
	for (const listener of [...listeners]) {
		try {
			listener(message);
		} catch {
			// A broken subscriber must not block delivery to other clients.
		}
	}
}

export function subscribeClear(roomId: string, listener: ClearListener): () => void {
	let listeners = clearListenersByRoom.get(roomId);
	if (!listeners) {
		listeners = new Set();
		clearListenersByRoom.set(roomId, listeners);
	}
	listeners.add(listener);
	return () => {
		const current = clearListenersByRoom.get(roomId);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) clearListenersByRoom.delete(roomId);
	};
}

export function publishClear(roomId: string, event: RoomClearEvent): void {
	const listeners = clearListenersByRoom.get(roomId);
	if (!listeners) return;
	for (const listener of [...listeners]) {
		try {
			listener(event);
		} catch {
			// A broken subscriber must not block delivery to other clients.
		}
	}
}

export function subscribePluginEvents(roomId: string, listener: PluginListener): () => void {
	let listeners = pluginListenersByRoom.get(roomId);
	if (!listeners) {
		listeners = new Set();
		pluginListenersByRoom.set(roomId, listeners);
	}
	listeners.add(listener);
	return () => {
		const current = pluginListenersByRoom.get(roomId);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) pluginListenersByRoom.delete(roomId);
	};
}

export function publishPluginEvent(roomId: string, pluginId: string): void {
	const listeners = pluginListenersByRoom.get(roomId);
	if (!listeners) return;
	const event: PluginInvalidationEvent = { plugin: pluginId, room_id: roomId };
	for (const listener of [...listeners]) {
		try {
			listener(event);
		} catch {
			// A broken subscriber must not block delivery to other clients.
		}
	}
}

export function subscribePluginSettings(listener: PluginSettingsListener): () => void {
	pluginSettingsListeners.add(listener);
	return () => {
		pluginSettingsListeners.delete(listener);
	};
}

export function publishPluginSettingsChanged(): void {
	for (const listener of [...pluginSettingsListeners]) {
		try {
			listener();
		} catch {
			// A broken subscriber must not block delivery to other clients.
		}
	}
}

export function subscriberCount(roomId: string): number {
	return rooms.get(roomId)?.size ?? 0;
}
