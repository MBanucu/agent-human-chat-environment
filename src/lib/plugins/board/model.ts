import type { DatabaseSync } from 'node:sqlite';

export const BOARD_STATUSES = ['todo', 'doing', 'blocked', 'done'] as const;
export type BoardStatus = (typeof BOARD_STATUSES)[number];
export const BOARD_CARD_LIMIT = 200;

export type BoardCardCreator = {
	id: string;
	username: string;
	display_name: string;
	kind: 'human' | 'agent';
};

export type BoardCardDto = {
	id: number;
	room_id: string;
	title: string;
	details: string;
	owner: string | null;
	status: BoardStatus;
	position: number;
	created_by: BoardCardCreator;
	created_at: string;
	updated_at: string;
};

export type RoomBoardDto = {
	room_id: string;
	cards: BoardCardDto[];
};

type BoardCardRow = {
	id: number;
	room_id: string;
	title: string;
	details: string;
	owner: string | null;
	status: BoardStatus;
	position: number;
	created_by_id: string;
	username: string;
	display_name: string;
	kind: 'human' | 'agent';
	created_at: string;
	updated_at: string;
};

const BOARD_CARD_SELECT = `
	SELECT c.id, c.room_id, c.title, c.details, c.owner, c.status, c.position,
	       c.created_at, c.updated_at,
	       p.id AS created_by_id, p.username, p.display_name, p.kind
	FROM room_board_cards c
	JOIN participants p ON p.id = c.created_by
`;

const BOARD_CARD_ORDER = `
	ORDER BY CASE c.status
	           WHEN 'todo' THEN 0
	           WHEN 'doing' THEN 1
	           WHEN 'blocked' THEN 2
	           WHEN 'done' THEN 3
	         END,
	         c.position ASC, c.id ASC
`;

function toBoardCardDto(row: BoardCardRow): BoardCardDto {
	return {
		id: row.id,
		room_id: row.room_id,
		title: row.title,
		details: row.details,
		owner: row.owner,
		status: row.status,
		position: row.position,
		created_by: {
			id: row.created_by_id,
			username: row.username,
			display_name: row.display_name,
			kind: row.kind
		},
		created_at: row.created_at,
		updated_at: row.updated_at
	};
}

export function isBoardStatus(value: unknown): value is BoardStatus {
	return typeof value === 'string' && (BOARD_STATUSES as readonly string[]).includes(value);
}

function getBoardCardRow(
	db: DatabaseSync,
	roomId: string,
	cardId: number
): BoardCardRow | null {
	const row = db
		.prepare(`${BOARD_CARD_SELECT} WHERE c.room_id = ? AND c.id = ?`)
		.get(roomId, cardId) as unknown as BoardCardRow | undefined;
	return row ?? null;
}

export function getRoomBoard(db: DatabaseSync, roomId: string): RoomBoardDto {
	const rows = db
		.prepare(`${BOARD_CARD_SELECT} WHERE c.room_id = ? ${BOARD_CARD_ORDER}`)
		.all(roomId) as unknown as BoardCardRow[];
	return { room_id: roomId, cards: rows.map(toBoardCardDto) };
}

export type CreateBoardCardResult =
	| { created: true; card: BoardCardDto }
	| { created: false; reason: 'limit' };

export type CreateBoardCardInput = {
	roomId: string;
	title: string;
	details: string;
	owner: string | null;
	status: BoardStatus;
	createdBy: string;
};

export function createBoardCard(
	db: DatabaseSync,
	input: CreateBoardCardInput
): CreateBoardCardResult {
	db.exec('BEGIN IMMEDIATE');
	try {
		const countRow = db
			.prepare('SELECT COUNT(*) AS c FROM room_board_cards WHERE room_id = ?')
			.get(input.roomId) as { c: number };
		if (Number(countRow.c) >= BOARD_CARD_LIMIT) {
			db.exec('COMMIT');
			return { created: false, reason: 'limit' };
		}
		const idRow = db
			.prepare(
				'SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM room_board_cards WHERE room_id = ?'
			)
			.get(input.roomId) as { next_id: number };
		const positionRow = db
			.prepare(
				`SELECT COALESCE(MAX(position), -1) + 1 AS next_position
				 FROM room_board_cards
				 WHERE room_id = ? AND status = ?`
			)
			.get(input.roomId, input.status) as { next_position: number };
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO room_board_cards
			 (room_id, id, title, details, owner, status, position, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		).run(
			input.roomId,
			Number(idRow.next_id),
			input.title,
			input.details,
			input.owner,
			input.status,
			Number(positionRow.next_position),
			input.createdBy,
			now,
			now
		);
		const row = getBoardCardRow(db, input.roomId, Number(idRow.next_id));
		if (!row) throw new Error('Inserted board card could not be read back');
		db.exec('COMMIT');
		return { created: true, card: toBoardCardDto(row) };
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}

export type UpdateBoardCardInput = {
	title?: string;
	details?: string;
	owner?: string | null;
	status?: BoardStatus;
};

export function updateBoardCard(
	db: DatabaseSync,
	roomId: string,
	cardId: number,
	changes: UpdateBoardCardInput
): BoardCardDto | null {
	db.exec('BEGIN IMMEDIATE');
	try {
		const existing = getBoardCardRow(db, roomId, cardId);
		if (!existing) {
			db.exec('COMMIT');
			return null;
		}
		const nextTitle = changes.title ?? existing.title;
		const nextDetails = changes.details ?? existing.details;
		const nextOwner = changes.owner !== undefined ? changes.owner : existing.owner;
		const nextStatus = changes.status ?? existing.status;
		const unchanged =
			nextTitle === existing.title &&
			nextDetails === existing.details &&
			nextOwner === existing.owner &&
			nextStatus === existing.status;
		if (unchanged) {
			db.exec('COMMIT');
			return toBoardCardDto(existing);
		}
		let nextPosition = existing.position;
		if (nextStatus !== existing.status) {
			const positionRow = db
				.prepare(
					`SELECT COALESCE(MAX(position), -1) + 1 AS next_position
					 FROM room_board_cards
					 WHERE room_id = ? AND status = ?`
				)
				.get(roomId, nextStatus) as { next_position: number };
			nextPosition = Number(positionRow.next_position);
		}
		db.prepare(
			`UPDATE room_board_cards
			 SET title = ?, details = ?, owner = ?, status = ?, position = ?, updated_at = ?
			 WHERE room_id = ? AND id = ?`
		).run(
			nextTitle,
			nextDetails,
			nextOwner,
			nextStatus,
			nextPosition,
			new Date().toISOString(),
			roomId,
			cardId
		);
		const row = getBoardCardRow(db, roomId, cardId);
		if (!row) throw new Error('Updated board card could not be read back');
		db.exec('COMMIT');
		return toBoardCardDto(row);
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}

export function deleteBoardCard(
	db: DatabaseSync,
	roomId: string,
	cardId: number
): BoardCardDto | null {
	db.exec('BEGIN IMMEDIATE');
	try {
		const existing = getBoardCardRow(db, roomId, cardId);
		if (!existing) {
			db.exec('COMMIT');
			return null;
		}
		db.prepare('DELETE FROM room_board_cards WHERE room_id = ? AND id = ?').run(roomId, cardId);
		db.exec('COMMIT');
		return toBoardCardDto(existing);
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}
