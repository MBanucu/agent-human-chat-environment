import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { listAllMessages, type MessageDto } from './messages';
import { getRoomById, type RoomDto } from './rooms';

export type ArchiveActor = {
	id: string;
	username: string;
	display_name: string;
};

export type RoomArchiveSummary = {
	id: number;
	room_id: string;
	cleared_at: string;
	cleared_by: ArchiveActor | null;
	message_count: number;
};

export type RoomArchiveDetail = RoomArchiveSummary & {
	messages: MessageDto[];
};

type ArchiveSummaryRow = {
	id: number;
	room_id: string;
	cleared_at: string;
	cleared_by_id: string | null;
	username: string | null;
	display_name: string | null;
	message_count: number;
};

type ArchiveDetailRow = ArchiveSummaryRow & {
	messages_json: string;
};

const SUMMARY_COLUMNS = `a.id, a.room_id, a.cleared_at, a.cleared_by AS cleared_by_id,
	       p.username, p.display_name, a.message_count`;

const SUMMARY_SELECT = `
	SELECT ${SUMMARY_COLUMNS}
	FROM room_archives a
	LEFT JOIN participants p ON p.id = a.cleared_by
`;

function parseArchivedMessages(messagesJson: string): MessageDto[] {
	try {
		const parsed: unknown = JSON.parse(messagesJson);
		if (Array.isArray(parsed)) return parsed as MessageDto[];
	} catch {
		// Corrupt archive snapshots are treated as empty.
	}
	return [];
}

function toSummary(row: ArchiveSummaryRow): RoomArchiveSummary {
	return {
		id: row.id,
		room_id: row.room_id,
		cleared_at: row.cleared_at,
		cleared_by:
			row.cleared_by_id && row.username && row.display_name
				? {
						id: row.cleared_by_id,
						username: row.username,
						display_name: row.display_name
					}
				: null,
		message_count: row.message_count
	};
}

export function listRoomArchives(db: DatabaseSync, roomId: string): RoomArchiveSummary[] {
	const rows = db
		.prepare(`${SUMMARY_SELECT} WHERE a.room_id = ? ORDER BY a.cleared_at DESC, a.id DESC`)
		.all(roomId) as unknown as ArchiveSummaryRow[];
	return rows.map(toSummary);
}

export function getRoomArchive(
	db: DatabaseSync,
	roomId: string,
	archiveId: number
): RoomArchiveDetail | null {
	const row = db
		.prepare(
			`SELECT ${SUMMARY_COLUMNS}, a.messages_json
			 FROM room_archives a
			 LEFT JOIN participants p ON p.id = a.cleared_by
			 WHERE a.room_id = ? AND a.id = ?`
		)
		.get(roomId, archiveId) as unknown as ArchiveDetailRow | undefined;
	if (!row) return null;
	return { ...toSummary(row), messages: parseArchivedMessages(row.messages_json) };
}

export function clearRoom(
	db: DatabaseSync,
	roomId: string,
	clearedByParticipantId: string
): { cleared: number; archive: RoomArchiveSummary } {
	const clearedAt = new Date().toISOString();
	db.exec('BEGIN IMMEDIATE');
	try {
		const messages = listAllMessages(db, roomId);
		const result = db
			.prepare(
				`INSERT INTO room_archives
				 (room_id, cleared_at, cleared_by, message_count, messages_json)
				 VALUES (?, ?, ?, ?, ?)`
			)
			.run(
				roomId,
				clearedAt,
				clearedByParticipantId,
				messages.length,
				JSON.stringify(messages)
			);
		const archiveId = Number(result.lastInsertRowid);
		db.prepare('DELETE FROM messages WHERE room_id = ?').run(roomId);
		db.exec('COMMIT');
		const row = db
			.prepare(`${SUMMARY_SELECT} WHERE a.id = ?`)
			.get(archiveId) as unknown as ArchiveSummaryRow;
		return { cleared: messages.length, archive: toSummary(row) };
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}

export function forkRoomFromArchive(
	db: DatabaseSync,
	roomId: string,
	archiveId: number
): { room: RoomDto; loaded_messages: number } | null {
	db.exec('BEGIN IMMEDIATE');
	try {
		const archive = db
			.prepare(
				`SELECT id, room_id, messages_json
				 FROM room_archives
				 WHERE room_id = ? AND id = ?`
			)
			.get(roomId, archiveId) as
			| { id: number; room_id: string; messages_json: string }
			| undefined;
		if (!archive) {
			db.exec('ROLLBACK');
			return null;
		}
		const source = db
			.prepare('SELECT id, slug, name FROM rooms WHERE id = ?')
			.get(roomId) as { id: string; slug: string; name: string } | undefined;
		if (!source) {
			db.exec('ROLLBACK');
			return null;
		}
		const participants = db
			.prepare('SELECT id FROM participants ORDER BY created_at ASC, id ASC')
			.all() as unknown as { id: string }[];
		const participantIds = new Set(participants.map((participant) => participant.id));
		const archivedMessages = parseArchivedMessages(archive.messages_json).filter(
			(message) =>
				typeof message.author?.id === 'string' &&
				participantIds.has(message.author.id) &&
				typeof message.body === 'string' &&
				typeof message.created_at === 'string'
		);
		const now = new Date().toISOString();
		const suffix = ' (fork)';
		const name = `${source.name.slice(0, 80 - suffix.length)}${suffix}`;
		const slugRoot = `${source.slug.slice(0, 43).replace(/-+$/g, '') || 'room'}-fork`;
		let slug = slugRoot;
		for (
			let attempt = 2;
			db.prepare('SELECT 1 AS ok FROM rooms WHERE slug = ?').get(slug);
			attempt += 1
		) {
			slug = `${slugRoot}-${attempt}`;
		}
		const newRoomId = `room_${randomUUID()}`;
		const loadedMessages = archivedMessages.length;
		db.prepare(
			`INSERT INTO rooms
			 (id, slug, name, created_at, archived_at,
			  forked_from_room_id, forked_from_archive_id, forked_message_count)
			 VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`
		).run(newRoomId, slug, name, now, source.id, archive.id, loadedMessages);

		const addMember = db.prepare(
			'INSERT INTO memberships (room_id, participant_id, joined_at) VALUES (?, ?, ?)'
		);
		for (const participant of participants) addMember.run(newRoomId, participant.id, now);

		const insertMessage = db.prepare(
			`INSERT INTO messages (id, room_id, author_id, body, client_message_id, created_at)
			 VALUES (?, ?, ?, ?, NULL, ?)`
		);
		const acknowledge = db.prepare(
			`INSERT OR IGNORE INTO message_acks
			 (room_id, message_id, participant_id, acknowledged_at)
			 VALUES (?, ?, ?, ?)`
		);
		for (let index = 0; index < archivedMessages.length; index += 1) {
			const message = archivedMessages[index] as MessageDto;
			const messageId = index + 1;
			insertMessage.run(
				messageId,
				newRoomId,
				message.author.id,
				message.body,
				message.created_at
			);
			// Loaded history is context for the continuing conversation, not new unread work.
			for (const participant of participants) {
				if (participant.id !== message.author.id) {
					acknowledge.run(newRoomId, messageId, participant.id, now);
				}
			}
		}
		const room = getRoomById(db, newRoomId);
		if (!room) throw new Error('Forked room could not be read back');
		db.exec('COMMIT');
		return { room, loaded_messages: loadedMessages };
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}
