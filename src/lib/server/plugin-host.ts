import type { DatabaseSync } from 'node:sqlite';
import { publishPluginEvent } from './bus';
import type { ChatPlugin, PluginManifest, PluginRequestContext } from './plugin-contract';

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

export function listPlugins(): PluginManifest[] {
	return orderedPlugins.map(({ id, name, description, order }) => ({
		id,
		name,
		description,
		order
	}));
}

export function getPlugin(id: string): ChatPlugin | null {
	return plugins.get(id) ?? null;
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
