import type { MessageDto } from './messages';
import type { RoomBoardDto } from './board';

type Listener = (message: MessageDto) => void;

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
type BoardListener = (board: RoomBoardDto) => void;

const rooms = new Map<string, Set<Listener>>();
const clearListenersByRoom = new Map<string, Set<ClearListener>>();
const boardListenersByRoom = new Map<string, Set<BoardListener>>();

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

export function subscribeBoard(roomId: string, listener: BoardListener): () => void {
	let listeners = boardListenersByRoom.get(roomId);
	if (!listeners) {
		listeners = new Set();
		boardListenersByRoom.set(roomId, listeners);
	}
	listeners.add(listener);
	return () => {
		const current = boardListenersByRoom.get(roomId);
		if (!current) return;
		current.delete(listener);
		if (current.size === 0) boardListenersByRoom.delete(roomId);
	};
}

export function publishBoard(roomId: string, board: RoomBoardDto): void {
	const listeners = boardListenersByRoom.get(roomId);
	if (!listeners) return;
	for (const listener of [...listeners]) {
		try {
			listener(board);
		} catch {
			// A broken subscriber must not block delivery to other clients.
		}
	}
}

export function subscriberCount(roomId: string): number {
	return rooms.get(roomId)?.size ?? 0;
}
