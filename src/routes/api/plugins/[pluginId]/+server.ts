import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { checkOrigin, readJson, requireAuth } from '#lib/server/http';
import { setPluginEnabled } from '#lib/server/plugin-host';
import type { RequestHandler } from './$types';

export const PATCH: RequestHandler = async ({ request, params }) => {
	const originError = checkOrigin(request);
	if (originError) return originError;
	const db = getDb();
	const auth = requireAuth(db, request);
	if (auth instanceof Response) return auth;
	if (auth.kind !== 'human') {
		return json({ error: 'humans_only' }, { status: 403 });
	}
	const body = await readJson(request);
	if (typeof body.enabled !== 'boolean') {
		return json({ error: 'enabled must be a boolean' }, { status: 400 });
	}
	const plugin = setPluginEnabled(db, params.pluginId, body.enabled, auth.participantId);
	if (!plugin) return json({ error: 'not_found' }, { status: 404 });
	return json({ plugin }, { headers: { 'cache-control': 'no-store' } });
};
