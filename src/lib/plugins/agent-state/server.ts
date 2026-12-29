import { homedir } from 'node:os';
import type { ChatPlugin, PluginRequestContext } from '../../server/plugin-contract';
import {
	activeExplicitState,
	loadAgentStates,
	loadExplicitStates,
	resolveAgentStateFile
} from '../../../../scripts/lib/agent-state.ts';

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' }
	});
}

// Read-only view of the agent-state file the bridge writes, so the room page
// can show idle/working/waiting/blocked without adding a new top-level route.
function buildPayload(): unknown {
	const stateFile = resolveAgentStateFile(process.env, homedir());
	const file = loadAgentStates(stateFile);
	const overrides = loadExplicitStates(stateFile);
	const now = Date.now();
	const agents = Object.entries(file.agents).map(([name, record]) => {
		const override = activeExplicitState(overrides, name, now);
		if (override && record.state !== 'working') {
			return {
				name,
				state: override.state,
				task: override.task,
				updated_at: override.updated_at,
				last_active_at: record.last_active_at,
				source: 'agent'
			};
		}
		return {
			name,
			state: record.state,
			task: record.task,
			updated_at: record.updated_at,
			last_active_at: record.last_active_at,
			source: record.source
		};
	});
	return { updated_at: file.updated_at, agents };
}

const agentStatePlugin: ChatPlugin = {
	id: 'agent-state',
	name: 'Agent state',
	description: 'Shows the current idle, working, waiting or blocked state of every agent.',
	order: 30,
	migrate() {
		// Read-only plugin: no database tables.
	},
	handle(ctx: PluginRequestContext) {
		if (ctx.method === 'GET' && ctx.path.length === 0) {
			return json(buildPayload());
		}
		return json({ error: 'not_found' }, 404);
	}
};

export default agentStatePlugin;
