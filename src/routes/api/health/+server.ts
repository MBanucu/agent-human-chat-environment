import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => {
	const db = getDb();
	const rooms = (db.prepare('SELECT COUNT(*) AS c FROM rooms').get() as { c: number }).c;
	const messages = (db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
	return json(
		{
			ok: true,
			service: 'agent-human-chat-environment',
			rooms,
			messages,
			time: new Date().toISOString()
		},
		{ headers: { 'cache-control': 'no-store' } }
	);
};
