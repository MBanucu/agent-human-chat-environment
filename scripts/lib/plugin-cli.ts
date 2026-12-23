import type { Room } from './common.ts';

export type ApiOptions = {
	method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
	token?: string;
	body?: unknown;
};

export type PluginCliContext = {
	command: string;
	name: string;
	roomArg: string | undefined;
	rest: string[];
	token: string;
	api: <T>(path: string, options?: ApiOptions) => Promise<T>;
	resolveRoom: (roomRef: string) => Promise<Room>;
};

export type PluginCliModule = {
	commands: readonly string[];
	usage: readonly string[];
	run(ctx: PluginCliContext): Promise<boolean>;
};

export function parseCliFlags(
	args: string[],
	allowed: ReadonlySet<string>
): { positional: string[]; flags: Map<string, string> } {
	const positional: string[] = [];
	const flags = new Map<string, string>();
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg.startsWith('--')) {
			const key = arg.slice(2);
			if (!allowed.has(key)) throw new Error(`unknown option: --${key}`);
			const value = args[index + 1];
			if (value === undefined) throw new Error(`--${key} requires a value`);
			flags.set(key, value);
			index += 1;
		} else {
			positional.push(arg);
		}
	}
	return { positional, flags };
}

export function parsePositiveId(raw: string | undefined, label: string): number {
	if (!raw || !/^[1-9]\d*$/.test(raw)) {
		throw new Error(`${label} must be a positive integer`);
	}
	return Number(raw);
}
