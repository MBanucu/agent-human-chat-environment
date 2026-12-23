import type { DatabaseSync } from 'node:sqlite';

export type RoomLockDto = {
	room_id: string;
	holder: {
		id: string;
		username: string;
		display_name: string;
	};
	acquired_at: string;
	expires_at: string;
};

type LockRow = {
	room_id: string;
	holder_id: string;
	acquired_at: string;
	expires_at: string;
	username: string;
	display_name: string;
};

export const LOCK_TTL_SECONDS = 10;

const LOCK_SELECT = `
	SELECT l.room_id, l.holder_id, l.acquired_at, l.expires_at, p.username, p.display_name
	FROM room_locks l JOIN participants p ON p.id = l.holder_id
`;

function toLockDto(row: LockRow): RoomLockDto {
	return {
		room_id: row.room_id,
		holder: {
			id: row.holder_id,
			username: row.username,
			display_name: row.display_name
		},
		acquired_at: row.acquired_at,
		expires_at: row.expires_at
	};
}

function pruneExpiredLock(db: DatabaseSync, roomId: string, nowIso: string): void {
	db.prepare('DELETE FROM room_locks WHERE room_id = ? AND expires_at <= ?').run(roomId, nowIso);
}

export function getRoomLock(db: DatabaseSync, roomId: string): RoomLockDto | null {
	pruneExpiredLock(db, roomId, new Date().toISOString());
	const row = db
		.prepare(`${LOCK_SELECT} WHERE l.room_id = ?`)
		.get(roomId) as unknown as LockRow | undefined;
	return row ? toLockDto(row) : null;
}

export type AcquireLockResult =
	| { acquired: true; lock: RoomLockDto }
	| { acquired: false; lock: RoomLockDto };

export function acquireRoomLock(
	db: DatabaseSync,
	roomId: string,
	participantId: string,
	ttlSeconds = LOCK_TTL_SECONDS
): AcquireLockResult {
	const now = Date.now();
	const nowIso = new Date(now).toISOString();
	const expiresAt = new Date(now + ttlSeconds * 1000).toISOString();
	db.exec('BEGIN IMMEDIATE');
	try {
		pruneExpiredLock(db, roomId, nowIso);
		const existing = db
			.prepare(`${LOCK_SELECT} WHERE l.room_id = ?`)
			.get(roomId) as unknown as LockRow | undefined;
		if (existing && existing.holder_id !== participantId) {
			db.exec('COMMIT');
			return { acquired: false, lock: toLockDto(existing) };
		}
		db.prepare(
			`INSERT INTO room_locks (room_id, holder_id, acquired_at, expires_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(room_id) DO UPDATE SET
			   holder_id = excluded.holder_id,
			   acquired_at = excluded.acquired_at,
			   expires_at = excluded.expires_at`
		).run(roomId, participantId, existing ? existing.acquired_at : nowIso, expiresAt);
		const row = db
			.prepare(`${LOCK_SELECT} WHERE l.room_id = ?`)
			.get(roomId) as unknown as LockRow;
		db.exec('COMMIT');
		return { acquired: true, lock: toLockDto(row) };
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}

export type ReleaseLockResult =
	| { released: true; lock: RoomLockDto }
	| { released: false; reason: 'no_lock'; lock: null }
	| { released: false; reason: 'not_holder'; lock: RoomLockDto };

export function releaseRoomLock(
	db: DatabaseSync,
	roomId: string,
	participantId: string
): ReleaseLockResult {
	const nowIso = new Date().toISOString();
	db.exec('BEGIN IMMEDIATE');
	try {
		pruneExpiredLock(db, roomId, nowIso);
		const existing = db
			.prepare(`${LOCK_SELECT} WHERE l.room_id = ?`)
			.get(roomId) as unknown as LockRow | undefined;
		if (!existing) {
			db.exec('COMMIT');
			return { released: false, reason: 'no_lock', lock: null };
		}
		if (existing.holder_id !== participantId) {
			db.exec('COMMIT');
			return { released: false, reason: 'not_holder', lock: toLockDto(existing) };
		}
		db.prepare('DELETE FROM room_locks WHERE room_id = ? AND holder_id = ?').run(
			roomId,
			participantId
		);
		db.exec('COMMIT');
		return { released: true, lock: toLockDto(existing) };
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}

export type WriteLockCheck =
	| { ok: true }
	| { ok: false; code: 'lock_required'; lock: null }
	| { ok: false; code: 'room_locked'; lock: RoomLockDto };

export function checkAgentWriteLock(
	db: DatabaseSync,
	roomId: string,
	participantId: string
): WriteLockCheck {
	const lock = getRoomLock(db, roomId);
	if (!lock) return { ok: false, code: 'lock_required', lock: null };
	if (lock.holder.id !== participantId) {
		return { ok: false, code: 'room_locked', lock };
	}
	return { ok: true };
}

type LockWaiter = {
	participantId: string;
	active: boolean;
	timer: ReturnType<typeof setTimeout> | null;
	resolve: (result: LockWaitResult) => void;
};

type RoomLockQueue = {
	waiters: LockWaiter[];
	expiryTimer: ReturnType<typeof setTimeout> | null;
};

export type LockWaitResult =
	| { granted: true; lock: RoomLockDto }
	| { granted: false; reason: 'blocked' | 'timeout' | 'aborted'; lock: RoomLockDto | null };

export type LockQueueEntry = {
	position: number;
	participant: {
		id: string;
		username: string;
		display_name: string;
	};
};

const roomLockQueues = new Map<string, RoomLockQueue>();

function getLockQueue(roomId: string): RoomLockQueue {
	let queue = roomLockQueues.get(roomId);
	if (!queue) {
		queue = { waiters: [], expiryTimer: null };
		roomLockQueues.set(roomId, queue);
	}
	return queue;
}

function clearExpiryTimer(queue: RoomLockQueue): void {
	if (queue.expiryTimer) {
		clearTimeout(queue.expiryTimer);
		queue.expiryTimer = null;
	}
}

function scheduleExpiryCheck(
	db: DatabaseSync,
	roomId: string,
	queue: RoomLockQueue,
	lock: RoomLockDto
): void {
	clearExpiryTimer(queue);
	const delay = Math.max(0, Date.parse(lock.expires_at) - Date.now()) + 10;
	queue.expiryTimer = setTimeout(() => {
		queue.expiryTimer = null;
		dispatchLockQueue(db, roomId);
	}, delay);
	queue.expiryTimer.unref?.();
}

function removeWaiter(queue: RoomLockQueue, waiter: LockWaiter): void {
	const index = queue.waiters.indexOf(waiter);
	if (index !== -1) queue.waiters.splice(index, 1);
}

function dispatchLockQueue(db: DatabaseSync, roomId: string): void {
	const queue = getLockQueue(roomId);
	const current = getRoomLock(db, roomId);
	if (current) {
		scheduleExpiryCheck(db, roomId, queue, current);
		return;
	}
	clearExpiryTimer(queue);
	while (queue.waiters.length > 0) {
		const waiter = queue.waiters.shift() as LockWaiter;
		if (!waiter.active) continue;
		if (waiter.timer) {
			clearTimeout(waiter.timer);
			waiter.timer = null;
		}
		const result = acquireRoomLock(db, roomId, waiter.participantId, LOCK_TTL_SECONDS);
		if (result.acquired) {
			scheduleExpiryCheck(db, roomId, queue, result.lock);
			waiter.resolve({ granted: true, lock: result.lock });
			return;
		}
		// Another writer slipped in between the check and the grant; stay at the head.
		queue.waiters.unshift(waiter);
		scheduleExpiryCheck(db, roomId, queue, result.lock);
		return;
	}
}

export function requestRoomLock(
	db: DatabaseSync,
	roomId: string,
	participantId: string,
	waitMs = 0,
	signal?: AbortSignal
): Promise<LockWaitResult> {
	return new Promise((resolve) => {
		const queue = getLockQueue(roomId);
		const current = getRoomLock(db, roomId);
		if (current && current.holder.id === participantId) {
			const renewed = acquireRoomLock(db, roomId, participantId, LOCK_TTL_SECONDS);
			if (renewed.acquired) {
				scheduleExpiryCheck(db, roomId, queue, renewed.lock);
				resolve({ granted: true, lock: renewed.lock });
				return;
			}
		}

		const waiter: LockWaiter = {
			participantId,
			active: true,
			timer: null,
			resolve: () => undefined
		};
		const finish = (result: LockWaitResult): void => {
			if (!waiter.active) return;
			waiter.active = false;
			if (waiter.timer) {
				clearTimeout(waiter.timer);
				waiter.timer = null;
			}
			if (signal) signal.removeEventListener('abort', onAbort);
			removeWaiter(queue, waiter);
			resolve(result);
		};
		const onAbort = (): void => {
			finish({ granted: false, reason: 'aborted', lock: getRoomLock(db, roomId) });
		};
		waiter.resolve = (result) => finish(result);

		if (signal?.aborted) {
			waiter.active = false;
			resolve({ granted: false, reason: 'aborted', lock: current });
			return;
		}
		if (signal) signal.addEventListener('abort', onAbort, { once: true });

		queue.waiters.push(waiter);
		dispatchLockQueue(db, roomId);
		if (!waiter.active) return;

		if (waitMs <= 0) {
			finish({ granted: false, reason: 'blocked', lock: getRoomLock(db, roomId) });
			return;
		}
		waiter.timer = setTimeout(() => {
			finish({ granted: false, reason: 'timeout', lock: getRoomLock(db, roomId) });
		}, waitMs);
	});
}

export function releaseRoomLockAndAdvance(
	db: DatabaseSync,
	roomId: string,
	participantId: string
): ReleaseLockResult {
	const result = releaseRoomLock(db, roomId, participantId);
	const queue = roomLockQueues.get(roomId);
	if (queue) {
		if (result.released) {
			clearExpiryTimer(queue);
			dispatchLockQueue(db, roomId);
		} else if (result.reason === 'no_lock') {
			dispatchLockQueue(db, roomId);
		}
	}
	return result;
}

export function getRoomLockQueue(db: DatabaseSync, roomId: string): LockQueueEntry[] {
	const queue = roomLockQueues.get(roomId);
	if (!queue) return [];
	const entries: LockQueueEntry[] = [];
	for (const waiter of queue.waiters) {
		if (!waiter.active) continue;
		const row = db
			.prepare('SELECT id, username, display_name FROM participants WHERE id = ?')
			.get(waiter.participantId) as
			| { id: string; username: string; display_name: string }
			| undefined;
		if (row) {
			entries.push({
				position: entries.length + 1,
				participant: {
					id: row.id,
					username: row.username,
					display_name: row.display_name
				}
			});
		}
	}
	return entries;
}
