import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, requireAuth, requireMembership } from '#lib/server/http';
import { forkRoomFromArchive } from '#lib/server/archives';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ request, params }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;
	if (auth.kind !== 'human') {
		return json({ error: 'humans_only' }, { status: 403 });
	}
	if (!/^[1-9]\d*$/.test(params.archiveId)) {
		return json({ error: 'archiveId must be a positive integer' }, { status: 400 });
	}
	const result = forkRoomFromArchive(db, params.roomId, Number(params.archiveId));
	if (!result) return json({ error: 'not_found' }, { status: 404 });
	return json(
		{ room: result.room, loaded_messages: result.loaded_messages },
		{ status: 201, headers: { 'cache-control': 'no-store' } }
	);
};
