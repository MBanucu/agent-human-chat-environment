// Shared helper logic for the per-agent learning CLI and MCP server.
// All memory writes stay inside LearningStore private banks; Hermes memory is
// only ever read through readHermesCore().
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	MEMORY_KINDS,
	SHARED_BANK_ID,
	StoreNotFoundError,
	redactSensitiveText,
	validateAgent,
	type LearningStore,
	type ListOptions,
	type MemoryAuditRow,
	type MemoryEntry,
	type MemoryKind,
	type MemoryPatch,
	type MemoryStatus,
	type SharedDecision,
	type SharedProposalInput
} from './learning-store.ts';

export type MemoryCitation = {
	id: string;
	bankId: string;
	source: string;
	kind: MemoryKind;
	status: MemoryStatus;
	confidence: number;
	createdAt: string;
};

export type CitedMemory = MemoryEntry & { citation: MemoryCitation };

export type RememberArgs = {
	agent: string;
	kind: MemoryKind;
	text: string;
	source: string;
	confidence?: number;
	status?: 'candidate' | 'active';
	idempotencyKey?: string;
};

export type RecallOptions = {
	limit?: number;
	kind?: MemoryKind;
};

export type RecallResult = {
	agent: string;
	bankId: string;
	query: string;
	items: CitedMemory[];
	citations: MemoryCitation[];
};

export type ReflectResult = {
	agent: string;
	bankId: string;
	query: string;
	groups: Array<{ kind: MemoryKind; items: CitedMemory[] }>;
	citations: MemoryCitation[];
};

export type ForgetResult = {
	agent: string;
	entry: MemoryEntry;
	citation: MemoryCitation;
};

export type TraceResult = {
	agent: string;
	bankId: string;
	id: string;
	events: MemoryAuditRow[];
};

export type SharedProposalArgs = SharedProposalInput & {
	agent: string;
};

export type SharedRecallResult = {
	bankId: string;
	query: string;
	items: CitedMemory[];
	citations: MemoryCitation[];
};

export type SharedDecisionResult = {
	actor: string;
	entry: MemoryEntry;
	citation: MemoryCitation;
};

export type SharedTraceResult = {
	bankId: string;
	id: string;
	events: MemoryAuditRow[];
};

export type HermesCoreFile = {
	name: 'MEMORY.md' | 'USER.md';
	path: string;
	exists: boolean;
	content: string;
	readOnly: true;
};

export type HermesCoreResult = {
	directory: string;
	files: HermesCoreFile[];
	readOnly: true;
};

export function citationOf(entry: MemoryEntry): MemoryCitation {
	return {
		id: entry.id,
		bankId: entry.bankId,
		source: entry.source,
		kind: entry.kind,
		status: entry.status,
		confidence: entry.confidence,
		createdAt: entry.createdAt
	};
}

function cite(entry: MemoryEntry): CitedMemory {
	return { ...entry, citation: citationOf(entry) };
}

export function expandHome(path: string): string {
	if (path === '~') return homedir();
	if (path.startsWith('~/')) return join(homedir(), path.slice(2));
	return path;
}

export function resolveHermesMemoryDir(): string {
	const homeMemory = join(homedir(), 'hermes-memory');
	if (existsSync(homeMemory)) return homeMemory;
	const hermesHome = expandHome(process.env.HERMES_HOME ?? '~/hermes-trial/home');
	return join(hermesHome, 'memories');
}

// Read-only by construction: this function only opens the two core files for
// reading and never returns a writable handle or path-operation helper.
export function readHermesCore(memoryDir = resolveHermesMemoryDir()): HermesCoreResult {
	const names: Array<HermesCoreFile['name']> = ['MEMORY.md', 'USER.md'];
	const files = names.map((name): HermesCoreFile => {
		const path = join(memoryDir, name);
		const exists = existsSync(path);
		return {
			name,
			path,
			exists,
			content: exists ? readFileSync(path, 'utf8') : '',
			readOnly: true
		};
	});
	return { directory: memoryDir, files, readOnly: true };
}

export class LearningService {
	readonly store: LearningStore;

	constructor(store: LearningStore) {
		this.store = store;
	}

	remember(args: RememberArgs): { agent: string; bankId: string; entry: MemoryEntry; citation: MemoryCitation } {
		const agent = validateAgent(args.agent);
		const entry = this.store.remember(agent, {
			kind: args.kind,
			text: args.text,
			source: args.source,
			confidence: args.confidence,
			status: args.status,
			idempotencyKey: args.idempotencyKey
		});
		return { agent, bankId: entry.bankId, entry, citation: citationOf(entry) };
	}

	recall(agent: string, query: string, options: RecallOptions = {}): RecallResult {
		const bankAgent = validateAgent(agent);
		const items = this.store.recall(bankAgent, query, options).map(cite);
		return {
			agent: bankAgent,
			bankId: `private:${bankAgent}`,
			query: redactSensitiveText(query.trim()),
			items,
			citations: items.map((item) => item.citation)
		};
	}

	reflect(agent: string, query: string, options: RecallOptions = {}): ReflectResult {
		const bankAgent = validateAgent(agent);
		const items = this.store.recall(bankAgent, query, options).map(cite);
		const groups = MEMORY_KINDS.map((kind) => ({
			kind,
			items: items.filter((item) => item.kind === kind)
		})).filter((group) => group.items.length > 0);
		return {
			agent: bankAgent,
			bankId: `private:${bankAgent}`,
			query: redactSensitiveText(query.trim()),
			groups,
			citations: items.map((item) => item.citation)
		};
	}

	get(agent: string, id: string): CitedMemory {
		const entry = this.store.get(agent, id);
		if (!entry) throw new StoreNotFoundError(`memory not found in agent bank: ${id}`);
		return cite(entry);
	}

	list(agent: string, options: ListOptions = {}): { agent: string; bankId: string; items: CitedMemory[] } {
		const bankAgent = validateAgent(agent);
		const items = this.store.list(bankAgent, options).map(cite);
		return { agent: bankAgent, bankId: `private:${bankAgent}`, items };
	}

	update(agent: string, id: string, patch: MemoryPatch): { agent: string; entry: MemoryEntry; citation: MemoryCitation } {
		const bankAgent = validateAgent(agent);
		const entry = this.store.update(bankAgent, id, patch);
		return { agent: bankAgent, entry, citation: citationOf(entry) };
	}

	forget(agent: string, id: string): ForgetResult {
		const bankAgent = validateAgent(agent);
		const entry = this.store.forget(bankAgent, id);
		return { agent: bankAgent, entry, citation: citationOf(entry) };
	}

	trace(agent: string, id: string): TraceResult {
		const bankAgent = validateAgent(agent);
		const events = this.store.trace(bankAgent, id);
		return { agent: bankAgent, bankId: `private:${bankAgent}`, id, events };
	}

	status(agent?: string): ReturnType<LearningStore['status']> {
		return this.store.status(agent);
	}

	core(memoryDir?: string): HermesCoreResult {
		return readHermesCore(memoryDir);
	}

	proposeShared(args: SharedProposalArgs): {
		agent: string;
		bankId: string;
		entry: MemoryEntry;
		citation: MemoryCitation;
	} {
		const agent = validateAgent(args.agent);
		const entry = this.store.proposeShared(agent, {
			kind: args.kind,
			text: args.text,
			source: args.source,
			confidence: args.confidence,
			idempotencyKey: args.idempotencyKey,
			supersedes: args.supersedes
		});
		return { agent, bankId: SHARED_BANK_ID, entry, citation: citationOf(entry) };
	}

	recallShared(query: string, options: RecallOptions = {}): SharedRecallResult {
		const items = this.store.recallShared(query, options).map(cite);
		return {
			bankId: SHARED_BANK_ID,
			query: redactSensitiveText(query.trim()),
			items,
			citations: items.map((item) => item.citation)
		};
	}

	listShared(options: ListOptions = {}): { bankId: string; items: CitedMemory[] } {
		const items = this.store.listShared(options).map(cite);
		return { bankId: SHARED_BANK_ID, items };
	}

	getShared(id: string): CitedMemory {
		const entry = this.store.getShared(id);
		if (!entry) throw new StoreNotFoundError(`shared memory not found: ${id}`);
		return cite(entry);
	}

	decideShared(actor: string, id: string, decision: SharedDecision): SharedDecisionResult {
		const owner = validateAgent(actor);
		const entry = this.store.decideShared(owner, id, decision);
		return { actor: owner, entry, citation: citationOf(entry) };
	}

	traceShared(id: string): SharedTraceResult {
		const events = this.store.traceShared(id);
		return { bankId: SHARED_BANK_ID, id, events };
	}
}
