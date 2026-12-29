import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, requireAuth } from '#lib/server/http';
import {
	checkImageBytes,
	MAX_IMAGE_BYTES,
	saveImageUpload
} from '#lib/server/uploads';
import type { RequestHandler } from './$types';

// Upload one pasted image. The body is the raw image bytes; the stored type
// comes from the bytes, not from the request header or a file name.
export const POST: RequestHandler = async ({ request }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;

	const declaredLength = Number(request.headers.get('content-length') ?? '');
	if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
		return json({ error: 'image_too_large', max_bytes: MAX_IMAGE_BYTES }, { status: 413 });
	}

	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(await request.arrayBuffer());
	} catch {
		return json({ error: 'invalid_body' }, { status: 400 });
	}
	const check = checkImageBytes(bytes);
	if (!check.ok) {
		if (check.error === 'too_large') {
			return json({ error: 'image_too_large', max_bytes: MAX_IMAGE_BYTES }, { status: 413 });
		}
		if (check.error === 'empty') {
			return json({ error: 'empty_body' }, { status: 400 });
		}
		return json(
			{ error: 'unsupported_image_type', accepted: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] },
			{ status: 415 }
		);
	}

	const upload = saveImageUpload(db, auth.participantId, bytes, check.mime);
	return json(upload, { status: 201 });
};
