import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { requireAuth } from '#lib/server/http';
import { getImageUpload } from '#lib/server/uploads';
import type { RequestHandler } from './$types';

const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const GET: RequestHandler = ({ request, params }) => {
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	if (!UPLOAD_ID_PATTERN.test(params.id)) return json({ error: 'not_found' }, { status: 404 });
	const upload = getImageUpload(db, params.id);
	if (!upload) return json({ error: 'not_found' }, { status: 404 });
	return new Response(new Uint8Array(upload.data), {
		headers: {
			'content-type': upload.mime,
			'content-length': String(upload.size),
			'cache-control': 'private, max-age=31536000, immutable',
			'x-content-type-options': 'nosniff'
		}
	});
};
