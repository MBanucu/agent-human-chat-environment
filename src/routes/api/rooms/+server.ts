import { json } from '@sveltejs/kit';
import { randomUUID } from 'node:crypto';
import { getDb } from '#lib/server/db';
import { checkOrigin, readJson, requireAuth } from '#lib/server/http';
import { getRoomById, listRoomsForParticipant } from '#lib/server/rooms';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request }) => {
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	return json(
		{ rooms: listRoomsForParticipant(db, auth.participantId) },
		{ headers: { 'cache-control': 'no-store' } }
	);
};

export const POST: RequestHandler = async ({ request }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	const body = await readJson(request);
	const name = typeof body.name === 'string' ? body.name.trim() : '';
	if (!name || name.length > 80) {
		return json({ error: 'name must be 1-80 characters' }, { status: 400 });
	}
	const baseSlug =
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48) || 'room';
	let slug = baseSlug;
	for (let suffix = 2; db.prepare('SELECT 1 AS ok FROM rooms WHERE slug = ?').get(slug); suffix += 1) {
		slug = `${baseSlug}-${suffix}`;
	}
	const roomId = `room_${randomUUID()}`;
	const now = new Date().toISOString();
	db.prepare('INSERT INTO rooms (id, slug, name, created_at) VALUES (?, ?, ?, ?)').run(
		roomId,
		slug,
		name,
		now
	);
	const participants = db.prepare('SELECT id FROM participants').all() as unknown as {
		id: string;
	}[];
	const addMember = db.prepare(
		'INSERT INTO memberships (room_id, participant_id, joined_at) VALUES (?, ?, ?)'
	);
	for (const participant of participants) addMember.run(roomId, participant.id, now);
	const room = getRoomById(db, roomId);
	return json({ room }, { status: 201 });
};
