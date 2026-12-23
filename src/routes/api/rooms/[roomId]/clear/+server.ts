import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, requireAuth, requireMembership } from '#lib/server/http';
import { clearRoom } from '#lib/server/archives';
import { publishClear } from '#lib/server/bus';
import { isRoomArchived } from '#lib/server/messages';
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
	if (isRoomArchived(db, params.roomId)) {
		return json({ error: 'room_archived' }, { status: 409 });
	}

	const { cleared, archive } = clearRoom(db, params.roomId, auth.participantId);
	publishClear(params.roomId, {
		archive_id: archive.id,
		cleared_at: archive.cleared_at,
		cleared_by: archive.cleared_by,
		cleared_count: cleared
	});
	return json(
		{ cleared, archive },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
