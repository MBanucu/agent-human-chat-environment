import type { DatabaseSync } from 'node:sqlite';

export const POLL_QUESTION_MAX = 240;
export const POLL_OPTION_MAX = 120;
export const POLL_OPTIONS_MIN = 2;
export const POLL_OPTIONS_MAX = 10;
export const POLL_LIMIT = 200;

export type PollAuthor = {
	id: string;
	username: string;
	display_name: string;
	kind: 'human' | 'agent';
};

export type PollOptionDto = {
	index: number;
	label: string;
	votes: number;
};

export type RoomPollDto = {
	id: number;
	room_id: string;
	question: string;
	options: PollOptionDto[];
	total_votes: number;
	my_vote: number | null;
	created_by: PollAuthor;
	created_at: string;
};

export type RoomPollsDto = {
	room_id: string;
	polls: RoomPollDto[];
};

type PollRow = {
	id: number;
	room_id: string;
	question: string;
	options_json: string;
	created_at: string;
	created_by_id: string;
	username: string;
	display_name: string;
	kind: 'human' | 'agent';
};

type VoteCountRow = {
	poll_id: number;
	option_index: number;
	votes: number;
};

type MyVoteRow = {
	poll_id: number;
	option_index: number;
};

const POLL_SELECT = `
	SELECT p.id, p.room_id, p.question, p.options_json, p.created_at,
	       u.id AS created_by_id, u.username, u.display_name, u.kind
	FROM room_polls p
	JOIN participants u ON u.id = p.created_by
`;

function parseOptions(optionsJson: string): string[] {
	try {
		const parsed: unknown = JSON.parse(optionsJson);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((entry): entry is string => typeof entry === 'string');
	} catch {
		return [];
	}
}

export function getRoomPolls(
	db: DatabaseSync,
	roomId: string,
	viewerId: string
): RoomPollsDto {
	const rows = db
		.prepare(`${POLL_SELECT} WHERE p.room_id = ? ORDER BY p.id DESC`)
		.all(roomId) as unknown as PollRow[];

	const countRows = db
		.prepare(
			`SELECT poll_id, option_index, COUNT(*) AS votes
			 FROM room_poll_votes
			 WHERE room_id = ?
			 GROUP BY poll_id, option_index`
		)
		.all(roomId) as unknown as VoteCountRow[];
	const votesByPoll = new Map<number, Map<number, number>>();
	for (const row of countRows) {
		let byOption = votesByPoll.get(row.poll_id);
		if (!byOption) {
			byOption = new Map<number, number>();
			votesByPoll.set(row.poll_id, byOption);
		}
		byOption.set(row.option_index, Number(row.votes));
	}

	const myVoteRows = db
		.prepare(
			`SELECT poll_id, option_index
			 FROM room_poll_votes
			 WHERE room_id = ? AND participant_id = ?`
		)
		.all(roomId, viewerId) as unknown as MyVoteRow[];
	const myVotes = new Map<number, number>(
		myVoteRows.map((row) => [row.poll_id, row.option_index])
	);

	const polls = rows.map((row): RoomPollDto => {
		const counts = votesByPoll.get(row.id);
		const options = parseOptions(row.options_json).map((label, index) => ({
			index,
			label,
			votes: counts?.get(index) ?? 0
		}));
		const totalVotes = options.reduce((sum, option) => sum + option.votes, 0);
		return {
			id: row.id,
			room_id: row.room_id,
			question: row.question,
			options,
			total_votes: totalVotes,
			my_vote: myVotes.get(row.id) ?? null,
			created_by: {
				id: row.created_by_id,
				username: row.username,
				display_name: row.display_name,
				kind: row.kind
			},
			created_at: row.created_at
		};
	});

	return { room_id: roomId, polls };
}

export type CreatePollInput = {
	roomId: string;
	question: string;
	options: string[];
	createdBy: string;
};

export function createPoll(db: DatabaseSync, input: CreatePollInput): RoomPollDto | null {
	db.exec('BEGIN IMMEDIATE');
	let pollId: number;
	try {
		const countRow = db
			.prepare('SELECT COUNT(*) AS c FROM room_polls WHERE room_id = ?')
			.get(input.roomId) as { c: number };
		if (Number(countRow.c) >= POLL_LIMIT) {
			db.exec('COMMIT');
			return null;
		}
		const idRow = db
			.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM room_polls WHERE room_id = ?')
			.get(input.roomId) as { next_id: number };
		pollId = Number(idRow.next_id);
		db.prepare(
			`INSERT INTO room_polls
			 (room_id, id, question, options_json, created_by, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`
		).run(
			input.roomId,
			pollId,
			input.question,
			JSON.stringify(input.options),
			input.createdBy,
			new Date().toISOString()
		);
		db.exec('COMMIT');
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
	return (
		getRoomPolls(db, input.roomId, input.createdBy).polls.find((poll) => poll.id === pollId) ??
		null
	);
}

export type VotePollInput = {
	roomId: string;
	pollId: number;
	participantId: string;
	optionIndex: number;
};

export type VotePollResult =
	| { status: 'ok'; poll: RoomPollDto }
	| { status: 'poll_not_found' }
	| { status: 'invalid_option' };

export function castPollVote(db: DatabaseSync, input: VotePollInput): VotePollResult {
	if (!Number.isInteger(input.optionIndex) || input.optionIndex < 0) {
		return { status: 'invalid_option' };
	}
	db.exec('BEGIN IMMEDIATE');
	try {
		const row = db
			.prepare('SELECT options_json FROM room_polls WHERE room_id = ? AND id = ?')
			.get(input.roomId, input.pollId) as { options_json: string } | undefined;
		if (!row) {
			db.exec('COMMIT');
			return { status: 'poll_not_found' };
		}
		const options = parseOptions(row.options_json);
		if (input.optionIndex >= options.length) {
			db.exec('COMMIT');
			return { status: 'invalid_option' };
		}
		db.prepare(
			`INSERT INTO room_poll_votes
			 (room_id, poll_id, participant_id, option_index, voted_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(room_id, poll_id, participant_id)
			 DO UPDATE SET option_index = excluded.option_index, voted_at = excluded.voted_at`
		).run(
			input.roomId,
			input.pollId,
			input.participantId,
			input.optionIndex,
			new Date().toISOString()
		);
		db.exec('COMMIT');
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
	const poll = getRoomPolls(db, input.roomId, input.participantId).polls.find(
		(entry) => entry.id === input.pollId
	);
	if (!poll) throw new Error('Voted poll could not be read back');
	return { status: 'ok', poll };
}
