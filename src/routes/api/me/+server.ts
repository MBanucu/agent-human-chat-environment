import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { authenticate } from '#lib/server/auth';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request }) => {
	const db = getDb();
	const auth = authenticate(db, request);
	if (!auth) return json({ error: 'unauthorized' }, { status: 401 });
	return json(
		{
			participant: {
				id: auth.participantId,
				username: auth.username,
				display_name: auth.displayName,
				kind: auth.kind
			},
			via: auth.via
		},
		{ headers: { 'cache-control': 'no-store' } }
	);
};
