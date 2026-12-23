import { json } from '@sveltejs/kit';
import type { DatabaseSync } from 'node:sqlite';
import { authenticate, type AuthContext } from './auth';
import { isRoomMember } from './messages';

export function requireAuth(db: DatabaseSync, request: Request): AuthContext | Response {
	const auth = authenticate(db, request);
	if (!auth) return json({ error: 'unauthorized' }, { status: 401 });
	return auth;
}

export function requireMembership(
	db: DatabaseSync,
	auth: AuthContext,
	roomId: string
): Response | null {
	if (!isRoomMember(db, roomId, auth.participantId)) {
		return json({ error: 'not_found' }, { status: 404 });
	}
	return null;
}

export function checkOrigin(request: Request): Response | null {
	if (request.method === 'GET' || request.method === 'HEAD') return null;
	const origin = request.headers.get('origin');
	if (!origin) return null;
	let originHost: string;
	try {
		originHost = new URL(origin).host;
	} catch {
		return json({ error: 'bad_origin' }, { status: 403 });
	}
	const host = request.headers.get('host') ?? new URL(request.url).host;
	if (originHost !== host) return json({ error: 'bad_origin' }, { status: 403 });
	return null;
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
	try {
		const body = await request.json();
		return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}
