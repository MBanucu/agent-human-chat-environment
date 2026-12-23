import { json } from '@sveltejs/kit';
import { authenticate } from './auth';
import { getDb } from './db';
import { checkOrigin, readJson, requireMembership } from './http';
import { isRoomArchived } from './messages';
import { handlePluginRequest, getPlugin, isPluginEnabled } from './plugin-host';

export async function dispatchPluginRequest(
	event: { request: Request; params: { roomId: string } },
	pluginId: string,
	path: string[]
): Promise<Response> {
	const { request, params } = event;
	const originError = checkOrigin(request);
	if (originError) return originError;

	const db = getDb();
	const auth = authenticate(db, request);
	if (!auth) return json({ error: 'unauthorized' }, { status: 401 });

	const membershipError = requireMembership(db, auth, params.roomId);
	if (membershipError) return membershipError;

	const plugin = getPlugin(pluginId);
	if (!plugin) return json({ error: 'not_found' }, { status: 404 });
	if (!isPluginEnabled(db, pluginId)) {
		return json({ error: 'plugin_disabled' }, { status: 403 });
	}

	const method = request.method.toUpperCase();
	const body = method === 'GET' || method === 'HEAD' ? {} : await readJson(request);
	return handlePluginRequest(plugin, {
		db,
		roomId: params.roomId,
		auth,
		request,
		method,
		path,
		body,
		roomArchived: isRoomArchived(db, params.roomId)
	});
}
