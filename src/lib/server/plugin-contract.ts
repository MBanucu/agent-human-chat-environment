import type { DatabaseSync } from 'node:sqlite';
import type { AuthContext } from './auth';

export type PluginManifest = {
	id: string;
	name: string;
	description: string;
	order: number;
};

export type PluginState = PluginManifest & {
	enabled: boolean;
};

export type PluginRequestContext = {
	db: DatabaseSync;
	roomId: string;
	auth: AuthContext;
	request: Request;
	method: string;
	path: string[];
	body: Record<string, unknown>;
	roomArchived: boolean;
	notify: () => void;
};

export type ChatPlugin = PluginManifest & {
	migrate(db: DatabaseSync): void;
	handle(ctx: PluginRequestContext): Response | Promise<Response>;
};
