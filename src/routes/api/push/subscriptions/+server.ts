import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { authenticate } from '#lib/server/auth';
import { checkOrigin, readJson } from '#lib/server/http';
import {
	deletePushSubscription,
	resolveWebPushConfig,
	savePushSubscription
} from '#lib/server/web-push';
import { parsePushSubscription } from '../../../../../scripts/lib/web-push.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = authenticate(db, request);
	if (!auth) return json({ error: 'unauthorized' }, { status: 401 });
	if (auth.kind !== 'human') return json({ error: 'humans_only' }, { status: 403 });
	if (!resolveWebPushConfig()) return json({ error: 'push_disabled' }, { status: 503 });
	const subscription = parsePushSubscription(await readJson(request));
	if (!subscription) return json({ error: 'invalid_subscription' }, { status: 400 });
	savePushSubscription(db, auth.participantId, subscription);
	return json({ ok: true }, { status: 201 });
};

export const DELETE: RequestHandler = async ({ request }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = authenticate(db, request);
	if (!auth) return json({ error: 'unauthorized' }, { status: 401 });
	if (auth.kind !== 'human') return json({ error: 'humans_only' }, { status: 403 });
	const body = await readJson(request);
	const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
	if (!endpoint) return json({ error: 'endpoint is required' }, { status: 400 });
	deletePushSubscription(db, auth.participantId, endpoint);
	return json({ ok: true });
};
