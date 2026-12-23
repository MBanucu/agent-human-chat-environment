import { boardCli } from './board.ts';
import { pollsCli } from './polls.ts';
import type { PluginCliContext, PluginCliModule } from '../lib/plugin-cli.ts';

const modules: PluginCliModule[] = [boardCli, pollsCli];

export function pluginCliUsage(): string[] {
	return modules.flatMap((plugin) => [...plugin.usage]);
}

export async function runPluginCli(ctx: PluginCliContext): Promise<boolean> {
	for (const plugin of modules) {
		if ((plugin.commands as readonly string[]).includes(ctx.command)) {
			return plugin.run(ctx);
		}
	}
	return false;
}
