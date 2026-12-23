import type { DatabaseSync } from 'node:sqlite';

export type RoomDto = {
	id: string;
	slug: string;
	name: string;
	created_at: string;
	archived_at: string | null;
	last_message_id: number | null;
	cleared_at: string | null;
	forked_from_room_id: string | null;
	forked_from_archive_id: number | null;
	forked_message_count: number;
};

export const ROOM_SELECT = `
	SELECT r.id, r.slug, r.name, r.created_at, r.archived_at,
	       r.forked_from_room_id, r.forked_from_archive_id, r.forked_message_count,
	       (SELECT MAX(m.id) FROM messages m WHERE m.room_id = r.id) AS last_message_id,
	       (SELECT MAX(a.cleared_at) FROM room_archives a WHERE a.room_id = r.id) AS cleared_at
	FROM rooms r
`;

export function getRoomById(db: DatabaseSync, roomId: string): RoomDto | null {
	const row = db
		.prepare(`${ROOM_SELECT} WHERE r.id = ?`)
		.get(roomId) as unknown as RoomDto | undefined;
	return row ?? null;
}

export function listRoomsForParticipant(
	db: DatabaseSync,
	participantId: string
): RoomDto[] {
	return db
		.prepare(
			`${ROOM_SELECT}
			 JOIN memberships mm ON mm.room_id = r.id
			 WHERE mm.participant_id = ?
			 ORDER BY r.created_at ASC, r.slug ASC`
		)
		.all(participantId) as unknown as RoomDto[];
}
