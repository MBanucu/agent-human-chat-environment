import { json } from '@sveltejs/kit';
import { dispatchPluginRequest } from '#lib/server/plugin-http';
import type { RequestHandler } from './$types';

const handle: RequestHandler = (event) => {
	const segments = (event.params.path ?? '').split('/').filter(Boolean);
	const [pluginId, ...path] = segments;
	if (!pluginId) return json({ error: 'not_found' }, { status: 404 });
	return dispatchPluginRequest(event, pluginId, path);
};

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
