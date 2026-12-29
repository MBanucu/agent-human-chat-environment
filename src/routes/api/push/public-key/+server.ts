import { json } from '@sveltejs/kit';
import { resolveWebPushConfig } from '#lib/server/web-push';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => {
	const config = resolveWebPushConfig();
	return json(
		config
			? { enabled: true, public_key: config.publicKey }
			: { enabled: false, public_key: null },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
