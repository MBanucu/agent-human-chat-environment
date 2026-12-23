import { json } from '@sveltejs/kit';
import { listPlugins } from '#lib/server/plugin-host';

export const GET = () =>
	json({ plugins: listPlugins() }, { headers: { 'cache-control': 'no-store' } });
