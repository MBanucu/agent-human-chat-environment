import type { DatabaseSync } from 'node:sqlite';
import type { ChatPlugin, PluginRequestContext } from '../../server/plugin-contract.ts';
import {
	LearningSurfaceError,
	buildLearningSurface,
	reviewLearningItem,
	type LearningSurfacePaths
} from './model.ts';

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'cache-control': 'no-store'
		}
	});
}

function roomAgentNames(db: DatabaseSync, roomId: string): string[] {
	const rows = db
		.prepare(
			`SELECT p.username AS username
			 FROM memberships m
			 JOIN participants p ON p.id = m.participant_id
			 WHERE m.room_id = ? AND p.kind = 'agent'
			 ORDER BY p.username ASC`
		)
		.all(roomId) as unknown as { username: string }[];
	return rows.map((row) => row.username);
}

function parseReviewId(raw: string | undefined): number | null {
	const id = Number(raw);
	if (!Number.isInteger(id) || id <= 0) return null;
	return id;
}

function errorStatus(code: LearningSurfaceError['code']): number {
	if (code === 'invalid') return 400;
	if (code === 'forbidden') return 403;
	if (code === 'not_found') return 404;
	if (code === 'conflict') return 409;
	return 503;
}

function handleGet(ctx: PluginRequestContext, paths: LearningSurfacePaths): Response {
	const roomAgents = roomAgentNames(ctx.db, ctx.roomId);
	return json(buildLearningSurface({ roomId: ctx.roomId, roomAgents, paths }));
}

function handleReview(ctx: PluginRequestContext, rawId: string | undefined, paths: LearningSurfacePaths): Response {
	if (ctx.roomArchived) return json({ error: 'room_archived' }, 409);
	const reviewId = parseReviewId(rawId);
	if (reviewId === null) return json({ error: 'reviewId must be a positive integer' }, 400);
	const roomAgents = roomAgentNames(ctx.db, ctx.roomId);
	try {
		const result = reviewLearningItem({
			roomAgents,
			reviewId,
			decision: ctx.body.decision,
			actor: ctx.auth.username,
			paths
		});
		ctx.notify();
		return json(result);
	} catch (error) {
		if (error instanceof LearningSurfaceError) {
			return json({ error: error.message }, errorStatus(error.code));
		}
		return json({ error: 'internal_error' }, 500);
	}
}

const learningPlugin: ChatPlugin = {
	id: 'learning',
	name: 'Learning',
	description: 'Shadow learning surface: recall traces, after-task summaries and review queue.',
	order: 45,
	migrate() {
		// The learning store owns its own learning.db; no chat tables are added here.
	},
	handle(ctx) {
		const paths: LearningSurfacePaths = {};
		const [first, second] = ctx.path;
		if (ctx.method === 'GET' && ctx.path.length === 0) return handleGet(ctx, paths);
		if (ctx.method === 'POST' && ctx.path.length === 2 && first === 'review') {
			return handleReview(ctx, second, paths);
		}
		return json({ error: 'not_found' }, 404);
	}
};
export default learningPlugin;
