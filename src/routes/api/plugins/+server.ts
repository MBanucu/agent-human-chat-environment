import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { listPlugins } from '#lib/server/plugin-host';

export const GET = () => {
	const db = getDb();
	return json({ plugins: listPlugins(db) }, { headers: { 'cache-control': 'no-store' } });
};
