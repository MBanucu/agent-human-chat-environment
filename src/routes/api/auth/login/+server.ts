import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { SESSION_COOKIE, createSession, verifyLogin } from '#lib/server/auth';
import { checkOrigin, readJson } from '#lib/server/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, cookies }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const body = await readJson(request);
	const username = typeof body.username === 'string' ? body.username.trim() : '';
	const password = typeof body.password === 'string' ? body.password : '';
	if (!username || !password) {
		return json({ error: 'username and password are required' }, { status: 400 });
	}
	const db = getDb();
	const user = verifyLogin(db, username, password);
	if (!user) return json({ error: 'invalid username or password' }, { status: 401 });
	const session = createSession(db, user.id);
	cookies.set(SESSION_COOKIE, session.token, {
		path: '/',
		httpOnly: true,
		sameSite: 'lax',
		maxAge: session.maxAge
	});
	return json({
		participant: {
			id: user.id,
			username: user.username,
			display_name: user.display_name,
			kind: user.kind
		},
		expires_at: session.expiresAt
	});
};
