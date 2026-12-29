#!/usr/bin/env node
// Minimal stdio MCP server for the per-agent learning memory helper (WP2).
// Uses newline-delimited JSON-RPC 2.0, no external dependencies.
import { createInterface } from 'node:readline';
import { argv, exit, stdin, stdout } from 'node:process';
import { LearningService, readHermesCore } from './lib/learning-helper.ts';
import {
	LearningStore,
	MEMORY_KINDS,
	MEMORY_STATUSES,
	StoreNotFoundError,
	StorePermissionError,
	StoreValidationError,
	type ListOptions,
	type MemoryKind,
	type MemoryPatch,
	type MemoryStatus,
	type SharedDecision
} from './lib/learning-store.ts';

class ToolInputError extends Error {}

type JsonRecord = Record<string, unknown>;

const TOOL_DEFINITIONS: JsonRecord[] = [
	{
		name: 'learning_remember',
		description: 'Store a fact, preference, rule, lesson or observation in the caller agent private memory bank.',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string', description: 'Agent name whose private bank is used, e.g. freebuff-26' },
				kind: { type: 'string', enum: [...MEMORY_KINDS] },
				text: { type: 'string' },
				source: { type: 'string', description: 'Citation for the memory: room/message id, PR, transcript path or date' },
				confidence: { type: 'number', minimum: 0, maximum: 1 },
				status: { type: 'string', enum: ['candidate', 'active'] },
				idempotencyKey: { type: 'string' }
			},
			required: ['agent', 'kind', 'text', 'source'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_recall',
		description: 'Search the caller agent private bank and return active memories with citations.',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string' },
				query: { type: 'string' },
				limit: { type: 'integer', minimum: 1, maximum: 100 },
				kind: { type: 'string', enum: [...MEMORY_KINDS] }
			},
			required: ['agent', 'query'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_reflect',
		description: 'Return a deterministic cited summary of active memories grouped by kind (no model call).',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string' },
				query: { type: 'string' },
				limit: { type: 'integer', minimum: 1, maximum: 100 },
				kind: { type: 'string', enum: [...MEMORY_KINDS] }
			},
			required: ['agent', 'query'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_get',
		description: 'Read one memory entry from the caller agent private bank with its citation.',
		inputSchema: {
			type: 'object',
			properties: { agent: { type: 'string' }, id: { type: 'string' } },
			required: ['agent', 'id'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_list',
		description: 'List memory entries in the caller agent private bank, optionally filtered by status or kind.',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string' },
				status: { type: 'string', enum: [...MEMORY_STATUSES, 'all'] },
				kind: { type: 'string', enum: [...MEMORY_KINDS] },
				limit: { type: 'integer', minimum: 1, maximum: 200 }
			},
			required: ['agent'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_update',
		description: 'Update text, kind, source, confidence or status of one memory in the caller agent private bank.',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string' },
				id: { type: 'string' },
				text: { type: 'string' },
				kind: { type: 'string', enum: [...MEMORY_KINDS] },
				source: { type: 'string' },
				confidence: { type: 'number', minimum: 0, maximum: 1 },
				status: { type: 'string', enum: [...MEMORY_STATUSES] }
			},
			required: ['agent', 'id'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_forget',
		description: 'Retire a memory in the caller agent private bank (soft delete, audit log retained).',
		inputSchema: {
			type: 'object',
			properties: { agent: { type: 'string' }, id: { type: 'string' } },
			required: ['agent', 'id'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_trace',
		description: 'Read the audit history for one memory in the caller agent private bank.',
		inputSchema: {
			type: 'object',
			properties: { agent: { type: 'string' }, id: { type: 'string' } },
			required: ['agent', 'id'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_status',
		description: 'Report memory bank counts and database path for one agent or all agents.',
		inputSchema: {
			type: 'object',
			properties: { agent: { type: 'string' } },
			additionalProperties: false
		}
	},
	{
		name: 'learning_core',
		description: 'Read Hermes MEMORY.md and USER.md core files in read-only mode.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false }
	},
	{
		name: 'learning_propose_shared',
		description: 'Append a candidate shared team fact for owner approval; proposals never overwrite active shared facts.',
		inputSchema: {
			type: 'object',
			properties: {
				agent: { type: 'string', description: 'Proposing agent name' },
				kind: { type: 'string', enum: [...MEMORY_KINDS] },
				text: { type: 'string' },
				source: { type: 'string' },
				confidence: { type: 'number', minimum: 0, maximum: 1 },
				idempotencyKey: { type: 'string' },
				supersedes: { type: 'string', description: 'Optional active shared memory id this proposal replaces after approval' }
			},
			required: ['agent', 'kind', 'text', 'source'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_recall_shared',
		description: 'Search active shared team memories with citations.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string' },
				limit: { type: 'integer', minimum: 1, maximum: 100 },
				kind: { type: 'string', enum: [...MEMORY_KINDS] }
			},
			required: ['query'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_list_shared',
		description: 'List shared team memories including pending candidates for owner review.',
		inputSchema: {
			type: 'object',
			properties: {
				status: { type: 'string', enum: [...MEMORY_STATUSES, 'all'] },
				kind: { type: 'string', enum: [...MEMORY_KINDS] },
				limit: { type: 'integer', minimum: 1, maximum: 200 }
			},
			additionalProperties: false
		}
	},
	{
		name: 'learning_decide_shared',
		description: 'Owner-only approval decision for a shared team memory: approve, reject or retire.',
		inputSchema: {
			type: 'object',
			properties: {
				actor: { type: 'string', description: 'Acting shared owner name' },
				id: { type: 'string' },
				decision: { type: 'string', enum: ['approve', 'reject', 'retire'] }
			},
			required: ['actor', 'id', 'decision'],
			additionalProperties: false
		}
	},
	{
		name: 'learning_trace_shared',
		description: 'Read the audit history for one shared team memory.',
		inputSchema: {
			type: 'object',
			properties: { id: { type: 'string' } },
			required: ['id'],
			additionalProperties: false
		}
	}
];

function usage(): void {
	stdout.write(
		'Usage: node scripts/learning-mcp.ts\n' +
			'Starts a stdio MCP server exposing learning_* memory tools for private per-agent banks.\n'
	);
}

function asRecord(value: unknown): JsonRecord | null {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
	return value as JsonRecord;
}

function requiredString(args: JsonRecord, name: string): string {
	const value = args[name];
	if (typeof value !== 'string' || value.trim() === '') {
		throw new ToolInputError(`${name} must be a non-empty string`);
	}
	return value;
}

function optionalString(args: JsonRecord, name: string): string | undefined {
	const value = args[name];
	if (value === undefined) return undefined;
	if (typeof value !== 'string' || value.trim() === '') {
		throw new ToolInputError(`${name} must be a non-empty string`);
	}
	return value;
}

function optionalNumber(args: JsonRecord, name: string): number | undefined {
	const value = args[name];
	if (value === undefined) return undefined;
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new ToolInputError(`${name} must be a number`);
	}
	return value;
}

function optionalLimit(args: JsonRecord): number | undefined {
	const value = optionalNumber(args, 'limit');
	if (value !== undefined && !Number.isInteger(value)) {
		throw new ToolInputError('limit must be an integer');
	}
	return value;
}

class McpServer {
	private service: LearningService | null = null;

	private getService(): LearningService {
		if (!this.service) {
			this.service = new LearningService(new LearningStore());
		}
		return this.service;
	}

	close(): void {
		if (!this.service) return;
		this.service.store.close();
		this.service = null;
	}

	private remember(args: JsonRecord): unknown {
		return this.getService().remember({
			agent: requiredString(args, 'agent'),
			kind: requiredString(args, 'kind') as MemoryKind,
			text: requiredString(args, 'text'),
			source: requiredString(args, 'source'),
			confidence: optionalNumber(args, 'confidence'),
			status: optionalString(args, 'status') as 'active' | 'candidate' | undefined,
			idempotencyKey: optionalString(args, 'idempotencyKey')
		});
	}

	private recall(args: JsonRecord): unknown {
		return this.getService().recall(requiredString(args, 'agent'), requiredString(args, 'query'), {
			limit: optionalLimit(args),
			kind: optionalString(args, 'kind') as MemoryKind | undefined
		});
	}

	private reflect(args: JsonRecord): unknown {
		return this.getService().reflect(requiredString(args, 'agent'), requiredString(args, 'query'), {
			limit: optionalLimit(args),
			kind: optionalString(args, 'kind') as MemoryKind | undefined
		});
	}

	private list(args: JsonRecord): unknown {
		const options: ListOptions = {
			status: optionalString(args, 'status') as MemoryStatus | 'all' | undefined,
			kind: optionalString(args, 'kind') as MemoryKind | undefined,
			limit: optionalLimit(args)
		};
		return this.getService().list(requiredString(args, 'agent'), options);
	}

	private update(args: JsonRecord): unknown {
		const patch: MemoryPatch = {};
		if (args.text !== undefined) patch.text = requiredString(args, 'text');
		if (args.kind !== undefined) patch.kind = requiredString(args, 'kind') as MemoryKind;
		if (args.source !== undefined) patch.source = requiredString(args, 'source');
		if (args.confidence !== undefined) patch.confidence = optionalNumber(args, 'confidence');
		if (args.status !== undefined) patch.status = requiredString(args, 'status') as MemoryStatus;
		if (Object.keys(patch).length === 0) {
			throw new ToolInputError('update requires at least one of text, kind, source, confidence or status');
		}
		return this.getService().update(requiredString(args, 'agent'), requiredString(args, 'id'), patch);
	}

	private proposeShared(args: JsonRecord): unknown {
		return this.getService().proposeShared({
			agent: requiredString(args, 'agent'),
			kind: requiredString(args, 'kind') as MemoryKind,
			text: requiredString(args, 'text'),
			source: requiredString(args, 'source'),
			confidence: optionalNumber(args, 'confidence'),
			idempotencyKey: optionalString(args, 'idempotencyKey'),
			supersedes: optionalString(args, 'supersedes')
		});
	}

	private decideShared(args: JsonRecord): unknown {
		const decision = requiredString(args, 'decision');
		if (decision !== 'approve' && decision !== 'reject' && decision !== 'retire') {
			throw new ToolInputError('decision must be approve, reject or retire');
		}
		return this.getService().decideShared(
			requiredString(args, 'actor'),
			requiredString(args, 'id'),
			decision as SharedDecision
		);
	}

	private callTool(name: string, rawArgs: unknown): unknown {
		const args = rawArgs === undefined ? {} : asRecord(rawArgs);
		if (!args) throw new ToolInputError('tool arguments must be an object');
		switch (name) {
			case 'learning_remember':
				return this.remember(args);
			case 'learning_recall':
				return this.recall(args);
			case 'learning_reflect':
				return this.reflect(args);
			case 'learning_get':
				return this.getService().get(requiredString(args, 'agent'), requiredString(args, 'id'));
			case 'learning_list':
				return this.list(args);
			case 'learning_update':
				return this.update(args);
			case 'learning_forget':
				return this.getService().forget(requiredString(args, 'agent'), requiredString(args, 'id'));
			case 'learning_trace':
				return this.getService().trace(requiredString(args, 'agent'), requiredString(args, 'id'));
			case 'learning_status': {
				const agent = optionalString(args, 'agent');
				return this.getService().status(agent);
			}
			case 'learning_core':
				return readHermesCore();
			case 'learning_propose_shared':
				return this.proposeShared(args);
			case 'learning_recall_shared':
				return this.getService().recallShared(requiredString(args, 'query'), {
					limit: optionalLimit(args),
					kind: optionalString(args, 'kind') as MemoryKind | undefined
				});
			case 'learning_list_shared':
				return this.getService().listShared({
					status: optionalString(args, 'status') as MemoryStatus | 'all' | undefined,
					kind: optionalString(args, 'kind') as MemoryKind | undefined,
					limit: optionalLimit(args)
				});
			case 'learning_decide_shared':
				return this.decideShared(args);
			case 'learning_trace_shared':
				return this.getService().traceShared(requiredString(args, 'id'));
			default:
				throw new ToolInputError(`unknown tool: ${name}`);
		}
	}

	private toolResult(id: unknown, name: string, rawArgs: unknown): void {
		try {
			const result = this.callTool(name, rawArgs);
			this.respond(id, {
				content: [{ type: 'text', text: JSON.stringify(result) }],
				structuredContent: result
			});
		} catch (error) {
			if (
				error instanceof ToolInputError ||
				error instanceof StoreValidationError ||
				error instanceof StoreNotFoundError ||
				error instanceof StorePermissionError ||
				(error instanceof Error && /unknown tool/.test(error.message))
			) {
				this.respond(id, {
					content: [{ type: 'text', text: `error: ${error.message}` }],
					isError: true
				});
				return;
			}
			this.respond(id, {
				content: [{ type: 'text', text: `error: ${error instanceof Error ? error.message : String(error)}` }],
				isError: true
			});
		}
	}

	respond(id: unknown, result: unknown): void {
		stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
	}

	respondError(id: unknown, code: number, message: string): void {
		stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
	}

	handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			this.respondError(null, -32700, 'invalid JSON');
			return;
		}
		const request = asRecord(parsed);
		if (!request || typeof request.method !== 'string') {
			this.respondError(null, -32600, 'invalid request');
			return;
		}
		const hasId = Object.prototype.hasOwnProperty.call(request, 'id');
		const id = request.id;
		if (!hasId) {
			if (request.method === 'exit') {
				this.close();
				exit(0);
			}
			return;
		}
		try {
			switch (request.method) {
				case 'initialize': {
					const params = asRecord(request.params) ?? {};
					const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
					this.respond(id, {
						protocolVersion: requestedVersion || '2024-11-05',
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: 'learning-memory', version: '0.1.0' }
					});
					return;
				}
				case 'ping':
					this.respond(id, {});
					return;
				case 'tools/list':
					this.respond(id, { tools: TOOL_DEFINITIONS });
					return;
				case 'tools/call': {
					const params = asRecord(request.params);
					if (!params || typeof params.name !== 'string') {
						this.respondError(id, -32602, 'tools/call requires a tool name');
						return;
					}
					this.toolResult(id, params.name, params.arguments);
					return;
				}
				case 'shutdown':
					this.close();
					this.respond(id, null);
					return;
				default:
					this.respondError(id, -32601, `method not found: ${request.method}`);
			}
		} catch (error) {
			this.respondError(id, -32602, error instanceof Error ? error.message : String(error));
		}
	}
}

if (argv.includes('--help') || argv.includes('-h')) {
	usage();
	exit(0);
}

const server = new McpServer();
const lines = createInterface({ input: stdin, crlfDelay: Infinity });
lines.on('line', (line) => server.handleLine(line));
lines.on('close', () => server.close());
