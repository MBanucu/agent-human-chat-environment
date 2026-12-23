import type { DatabaseSync } from 'node:sqlite';
import { publishPluginEvent, publishPluginSettingsChanged } from './bus';
import type { ChatPlugin, PluginRequestContext, PluginState } from './plugin-contract';

type PluginModule = { default: ChatPlugin };

// Plugins are discovered from their own directories. Add a plugin by creating
// src/lib/plugins/<id>/server.ts (server contract) and ui/Panel.svelte (client UI).
const pluginModules = import.meta.glob('/src/lib/plugins/*/server.ts', {
	eager: true
}) as Record<string, PluginModule>;

const plugins = new Map<string, ChatPlugin>();
for (const [file, module] of Object.entries(pluginModules)) {
	const plugin = module.default;
	if (
		!plugin ||
		typeof plugin.id !== 'string' ||
		typeof plugin.name !== 'string' ||
		typeof plugin.description !== 'string' ||
		typeof plugin.order !== 'number' ||
		typeof plugin.migrate !== 'function' ||
		typeof plugin.handle !== 'function'
	) {
		throw new Error(`Invalid chat plugin module: ${file}`);
	}
	if (plugins.has(plugin.id)) {
		throw new Error(`Duplicate chat plugin id: ${plugin.id}`);
	}
	plugins.set(plugin.id, plugin);
}

const orderedPlugins = [...plugins.values()].sort(
	(a, b) => a.order - b.order || a.name.localeCompare(b.name)
);

export function listPlugins(db: DatabaseSync): PluginState[] {
	const rows = db.prepare('SELECT plugin_id, enabled FROM plugin_settings').all() as unknown as {
		plugin_id: string;
		enabled: number;
	}[];
	const enabledById = new Map(rows.map((row) => [row.plugin_id, row.enabled === 1]));
	return orderedPlugins.map(({ id, name, description, order }) => ({
		id,
		name,
		description,
		order,
		enabled: enabledById.get(id) ?? true
	}));
}

export function getPlugin(id: string): ChatPlugin | null {
	return plugins.get(id) ?? null;
}

export function isPluginEnabled(db: DatabaseSync, id: string): boolean {
	const row = db.prepare('SELECT enabled FROM plugin_settings WHERE plugin_id = ?').get(id) as
		| { enabled: number }
		| undefined;
	return row ? row.enabled === 1 : true;
}

export function setPluginEnabled(
	db: DatabaseSync,
	id: string,
	enabled: boolean,
	actorId: string
): PluginState | null {
	const plugin = plugins.get(id);
	if (!plugin) return null;
	db.prepare(
		`INSERT INTO plugin_settings (plugin_id, enabled, updated_at, updated_by)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(plugin_id) DO UPDATE SET
			enabled = excluded.enabled,
			updated_at = excluded.updated_at,
			updated_by = excluded.updated_by`
	).run(id, enabled ? 1 : 0, new Date().toISOString(), actorId);
	publishPluginSettingsChanged();
	const { name, description, order } = plugin;
	return { id, name, description, order, enabled };
}

export function migratePlugins(db: DatabaseSync): void {
	for (const plugin of orderedPlugins) plugin.migrate(db);
}

export function handlePluginRequest(
	plugin: ChatPlugin,
	ctx: Omit<PluginRequestContext, 'notify'>
): Response | Promise<Response> {
	return plugin.handle({
		...ctx,
		notify: () => publishPluginEvent(ctx.roomId, plugin.id)
	});
}
