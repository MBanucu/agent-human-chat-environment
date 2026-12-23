import type { DatabaseSync } from 'node:sqlite';

export type MessageAuthor = {
	id: string;
	username: string;
	display_name: string;
	kind: 'human' | 'agent';
};

export type MessageDto = {
	id: number;
	room_id: string;
	body: string;
	created_at: string;
	author: MessageAuthor;
};

type MessageRow = {
	id: number;
	room_id: string;
	body: string;
	created_at: string;
	author_id: string;
	username: string;
	display_name: string;
	kind: 'human' | 'agent';
};

const MESSAGE_SELECT = `
	SELECT m.id, m.room_id, m.body, m.created_at,
	       p.id AS author_id, p.username, p.display_name, p.kind
	FROM messages m JOIN participants p ON p.id = m.author_id
`;

export function toMessageDto(row: MessageRow): MessageDto {
	return {
		id: row.id,
		room_id: row.room_id,
		body: row.body,
		created_at: row.created_at,
		author: {
			id: row.author_id,
			username: row.username,
			display_name: row.display_name,
			kind: row.kind
		}
	};
}

export function isRoomArchived(db: DatabaseSync, roomId: string): boolean {
	const row = db.prepare('SELECT archived_at FROM rooms WHERE id = ?').get(roomId) as
		| { archived_at: string | null }
		| undefined;
	return Boolean(row?.archived_at);
}

export function isRoomMember(db: DatabaseSync, roomId: string, participantId: string): boolean {
	return Boolean(
		db
			.prepare('SELECT 1 AS ok FROM memberships WHERE room_id = ? AND participant_id = ?')
			.get(roomId, participantId)
	);
}

export function listRecentMessages(db: DatabaseSync, roomId: string, limit = 50): MessageDto[] {
	const rows = db
		.prepare(`${MESSAGE_SELECT} WHERE m.room_id = ? ORDER BY m.id DESC LIMIT ?`)
		.all(roomId, limit) as unknown as MessageRow[];
	return rows.reverse().map(toMessageDto);
}

export function listMessagesAfter(
	db: DatabaseSync,
	roomId: string,
	afterId: number,
	limit = 200
): MessageDto[] {
	const rows = db
		.prepare(`${MESSAGE_SELECT} WHERE m.room_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`)
		.all(roomId, afterId, limit) as unknown as MessageRow[];
	return rows.map(toMessageDto);
}

export function listAllMessages(db: DatabaseSync, roomId: string): MessageDto[] {
	const rows = db
		.prepare(`${MESSAGE_SELECT} WHERE m.room_id = ? ORDER BY m.id ASC`)
		.all(roomId) as unknown as MessageRow[];
	return rows.map(toMessageDto);
}

export function listUnreadMessages(
	db: DatabaseSync,
	roomId: string,
	participantId: string
): MessageDto[] {
	const rows = db
		.prepare(
			`${MESSAGE_SELECT}
			 WHERE m.room_id = ?
			   AND m.author_id != ?
			   AND NOT EXISTS (
				SELECT 1 FROM message_acks a
				WHERE a.room_id = m.room_id AND a.message_id = m.id AND a.participant_id = ?
			   )
			 ORDER BY m.id ASC`
		)
		.all(roomId, participantId, participantId) as unknown as MessageRow[];
	return rows.map(toMessageDto);
}

export function countUnreadMessages(
	db: DatabaseSync,
	roomId: string,
	participantId: string
): number {
	const row = db
		.prepare(
			`SELECT COUNT(*) AS c
			 FROM messages m
			 WHERE m.room_id = ?
			   AND m.author_id != ?
			   AND NOT EXISTS (
				SELECT 1 FROM message_acks a
				WHERE a.room_id = m.room_id
				  AND a.message_id = m.id
				  AND a.participant_id = ?
		   )`
		)
		.get(roomId, participantId, participantId) as { c: number };
	return Number(row.c);
}

export type AckSelection = {
	messageIds?: number[];
	throughId?: number;
	all?: boolean;
};

export function acknowledgeMessages(
	db: DatabaseSync,
	roomId: string,
	participantId: string,
	selection: AckSelection
): number[] {
	const candidateIds = new Set<number>();
	for (const id of selection.messageIds ?? []) {
		if (Number.isInteger(id) && id > 0) candidateIds.add(id);
	}
	if (selection.throughId !== undefined) {
		const rows = db
			.prepare(
				`SELECT m.id
				 FROM messages m
				 WHERE m.room_id = ?
				   AND m.id <= ?
				   AND m.author_id != ?
				   AND NOT EXISTS (
					SELECT 1 FROM message_acks a
					WHERE a.room_id = m.room_id AND a.message_id = m.id AND a.participant_id = ?
				   )
				 ORDER BY m.id ASC`
			)
			.all(roomId, selection.throughId, participantId, participantId) as unknown as {
			id: number;
		}[];
		for (const row of rows) candidateIds.add(row.id);
	}
	if (selection.all) {
		const rows = db
			.prepare(
				`SELECT m.id
				 FROM messages m
				 WHERE m.room_id = ?
				   AND m.author_id != ?
				   AND NOT EXISTS (
					SELECT 1 FROM message_acks a
					WHERE a.room_id = m.room_id AND a.message_id = m.id AND a.participant_id = ?
				   )
				 ORDER BY m.id ASC`
			)
			.all(roomId, participantId, participantId) as unknown as { id: number }[];
		for (const row of rows) candidateIds.add(row.id);
	}
	const ids = [...candidateIds].sort((a, b) => a - b);
	if (ids.length === 0) return [];

	const now = new Date().toISOString();
	const insert = db.prepare(
		`INSERT OR IGNORE INTO message_acks (room_id, message_id, participant_id, acknowledged_at)
		 VALUES (?, ?, ?, ?)`
	);
	const acknowledged: number[] = [];
	db.exec('BEGIN IMMEDIATE');
	try {
		for (const id of ids) {
			const result = insert.run(roomId, id, participantId, now);
			if (Number(result.changes) > 0) acknowledged.push(id);
		}
		db.exec('COMMIT');
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
	return acknowledged;
}

export function getMessage(db: DatabaseSync, roomId: string, id: number): MessageDto | null {
	const row = db
		.prepare(`${MESSAGE_SELECT} WHERE m.room_id = ? AND m.id = ?`)
		.get(roomId, id) as MessageRow | undefined;
	return row ? toMessageDto(row) : null;
}

export function insertMessage(
	db: DatabaseSync,
	input: { roomId: string; authorId: string; body: string; clientMessageId: string | null }
): { message: MessageDto; duplicate: boolean } {
	if (input.clientMessageId) {
		const existing = db
			.prepare(`${MESSAGE_SELECT} WHERE m.author_id = ? AND m.client_message_id = ?`)
			.get(input.authorId, input.clientMessageId) as MessageRow | undefined;
		if (existing) return { message: toMessageDto(existing), duplicate: true };
	}
	const nextRow = db
		.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM messages WHERE room_id = ?')
		.get(input.roomId) as { next_id: number };
	const nextId = Number(nextRow.next_id);
	db.prepare(
		`INSERT INTO messages (id, room_id, author_id, body, client_message_id, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`
	).run(
		nextId,
		input.roomId,
		input.authorId,
		input.body,
		input.clientMessageId,
		new Date().toISOString()
	);
	const message = getMessage(db, input.roomId, nextId);
	if (!message) throw new Error('Inserted message could not be read back');
	return { message, duplicate: false };
}
