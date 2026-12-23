import type { DatabaseSync } from 'node:sqlite';
import type { ChatPlugin, PluginRequestContext } from '../../server/plugin-contract';
import {
	POLL_LIMIT,
	POLL_OPTION_MAX,
	POLL_OPTIONS_MAX,
	POLL_OPTIONS_MIN,
	POLL_QUESTION_MAX,
	castPollVote,
	createPoll,
	getRoomPolls
} from './model';

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
}

function parsePollId(raw: string | undefined): number | null {
	if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
	const id = Number(raw);
	return Number.isSafeInteger(id) ? id : null;
}

function migrate(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS room_polls (
			room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
			id INTEGER NOT NULL,
			question TEXT NOT NULL,
			options_json TEXT NOT NULL,
			created_by TEXT NOT NULL REFERENCES participants(id),
			created_at TEXT NOT NULL,
			PRIMARY KEY (room_id, id)
		);
		CREATE TABLE IF NOT EXISTS room_poll_votes (
			room_id TEXT NOT NULL,
			poll_id INTEGER NOT NULL,
			participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			option_index INTEGER NOT NULL,
			voted_at TEXT NOT NULL,
			PRIMARY KEY (room_id, poll_id, participant_id),
			FOREIGN KEY (room_id, poll_id) REFERENCES room_polls(room_id, id) ON DELETE CASCADE
		);
		CREATE INDEX IF NOT EXISTS idx_room_poll_votes_room
			ON room_poll_votes(room_id, poll_id, option_index);
	`);
}

function validateCreate(body: Record<string, unknown>): { question: string; options: string[] } | Response {
	const question = typeof body.question === 'string' ? body.question.trim() : '';
	if (!question || question.length > POLL_QUESTION_MAX) {
		return json({ error: 'question must be 1-240 characters' }, 400);
	}
	if (!Array.isArray(body.options)) {
		return json({ error: 'options must be an array of 2-10 strings' }, 400);
	}
	if (body.options.length < POLL_OPTIONS_MIN || body.options.length > POLL_OPTIONS_MAX) {
		return json({ error: 'options must be an array of 2-10 strings' }, 400);
	}
	const options: string[] = [];
	const seen = new Set<string>();
	for (const rawOption of body.options) {
		if (typeof rawOption !== 'string') {
			return json({ error: 'option must be a string' }, 400);
		}
		const label = rawOption.trim();
		if (!label || label.length > POLL_OPTION_MAX) {
			return json({ error: 'option must be 1-120 characters' }, 400);
		}
		const key = label.toLocaleLowerCase('en-US');
		if (seen.has(key)) return json({ error: 'options must be unique' }, 400);
		seen.add(key);
		options.push(label);
	}
	return { question, options };
}

function handleCreate(ctx: PluginRequestContext): Response {
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	const validated = validateCreate(ctx.body);
	if (validated instanceof Response) return validated;
	const poll = createPoll(ctx.db, {
		roomId: ctx.roomId,
		question: validated.question,
		options: validated.options,
		createdBy: ctx.auth.participantId
	});
	if (!poll) return json({ error: 'poll_limit', limit: POLL_LIMIT }, 409);
	ctx.notify();
	return json({ poll }, 201);
}

function handleVote(ctx: PluginRequestContext, pollId: number): Response {
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	const optionIndex = ctx.body.option_index;
	if (typeof optionIndex !== 'number' || !Number.isInteger(optionIndex) || optionIndex < 0) {
		return json({ error: 'option_index must be a non-negative integer' }, 400);
	}
	const result = castPollVote(ctx.db, {
		roomId: ctx.roomId,
		pollId,
		participantId: ctx.auth.participantId,
		optionIndex
	});
	if (result.status === 'poll_not_found') return json({ error: 'not_found' }, 404);
	if (result.status === 'invalid_option') {
		return json({ error: 'option_index must be a valid option' }, 400);
	}
	ctx.notify();
	return json({ poll: result.poll });
}

const pollsPlugin: ChatPlugin = {
	id: 'polls',
	name: 'Polls',
	description: 'Room polls that any member can create and every member can vote on.',
	order: 20,
	migrate,
	handle(ctx) {
		if (ctx.method === 'GET' && ctx.path.length === 0) {
			return json(getRoomPolls(ctx.db, ctx.roomId, ctx.auth.participantId));
		}
		if (ctx.method === 'POST' && ctx.path.length === 0) {
			return handleCreate(ctx);
		}
		if (
			ctx.method === 'POST' &&
			ctx.path.length === 2 &&
			ctx.path[1] === 'votes'
		) {
			const pollId = parsePollId(ctx.path[0]);
			if (pollId === null) return json({ error: 'pollId must be a positive integer' }, 400);
			return handleVote(ctx, pollId);
		}
		return json({ error: 'not_found' }, 404);
	}
};

export default pollsPlugin;
