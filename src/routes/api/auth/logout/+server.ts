import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { SESSION_COOKIE, parseCookies, revokeSession } from '#lib/server/auth';
import { checkOrigin } from '#lib/server/http';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ request, cookies }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const token = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE];
	if (token) revokeSession(getDb(), token);
	cookies.delete(SESSION_COOKIE, { path: '/' });
	return json({ ok: true });
};
