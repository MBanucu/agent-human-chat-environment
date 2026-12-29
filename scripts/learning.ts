#!/usr/bin/env node
// CLI helper for the per-agent learning memory store (WP2).
// Usage examples:
//   node scripts/learning.ts remember --agent freebuff-26 --kind lesson \
//     --text "Check raw PR diffs before merging" --source "pr:#114"
//   node scripts/learning.ts recall --agent freebuff-26 "raw PR diffs" --json
//   node scripts/learning.ts core
import { argv, exit, stderr, stdout } from 'node:process';
import { LearningService, readHermesCore, type MemoryCitation } from './lib/learning-helper.ts';
import {
	LearningStore,
	MEMORY_KINDS,
	StoreNotFoundError,
	StorePermissionError,
	StoreValidationError,
	type ListOptions,
	type MemoryKind,
	type MemoryPatch,
	type MemoryStatus,
	type SharedDecision
} from './lib/learning-store.ts';

class UsageError extends Error {}

type FlagMap = Record<string, string | boolean>;

const VALUE_FLAGS = new Set([
	'agent',
	'kind',
	'text',
	'source',
	'confidence',
	'status',
	'idempotency-key',
	'id',
	'query',
	'limit',
	'actor',
	'decision',
	'supersedes'
]);

const ALLOWED_FLAGS: Record<string, Set<string>> = {
	remember: new Set(['agent', 'kind', 'text', 'source', 'confidence', 'status', 'idempotency-key']),
	recall: new Set(['agent', 'query', 'limit', 'kind']),
	reflect: new Set(['agent', 'query', 'limit', 'kind']),
	get: new Set(['agent', 'id']),
	show: new Set(['agent', 'id']),
	list: new Set(['agent', 'status', 'kind', 'limit']),
	update: new Set(['agent', 'id', 'text', 'kind', 'source', 'confidence', 'status']),
	forget: new Set(['agent', 'id']),
	trace: new Set(['agent', 'id']),
	'propose-shared': new Set(['agent', 'kind', 'text', 'source', 'confidence', 'idempotency-key', 'supersedes']),
	'recall-shared': new Set(['query', 'limit', 'kind']),
	'list-shared': new Set(['status', 'kind', 'limit']),
	'get-shared': new Set(['id']),
	'trace-shared': new Set(['id']),
	'decide-shared': new Set(['actor', 'id', 'decision']),
	status: new Set(['agent']),
	core: new Set()
};

const COMMAND_ALIASES: Record<string, string> = { show: 'get' };

function printUsage(stream: typeof stdout | typeof stderr): void {
	const lines = [
		'Usage:',
		'  learning.ts remember --agent A --kind KIND --text TEXT --source SOURCE [--confidence N] [--status active|candidate] [--idempotency-key KEY]',
		'  learning.ts recall --agent A QUERY [--limit N] [--kind KIND]',
		'  learning.ts reflect --agent A QUERY [--limit N] [--kind KIND]',
		'  learning.ts get --agent A --id ID',
		'  learning.ts list --agent A [--status STATUS|all] [--kind KIND] [--limit N]',
		'  learning.ts update --agent A --id ID [--text TEXT] [--kind KIND] [--source SOURCE] [--confidence N] [--status STATUS]',
		'  learning.ts forget --agent A --id ID',
		'  learning.ts trace --agent A --id ID',
		'  learning.ts status [--agent A]',
		'  learning.ts core',
		'  learning.ts propose-shared --agent A --kind KIND --text TEXT --source SOURCE [--confidence N] [--idempotency-key KEY] [--supersedes ID]',
		'  learning.ts recall-shared QUERY [--limit N] [--kind KIND]',
		'  learning.ts list-shared [--status STATUS|all] [--kind KIND] [--limit N]',
		'  learning.ts get-shared --id ID',
		'  learning.ts trace-shared --id ID',
		'  learning.ts decide-shared --actor OWNER --id ID --decision approve|reject|retire',
		'',
		'Kinds: ' + MEMORY_KINDS.join(', '),
		'Statuses: candidate, active, superseded, retired, rejected',
		'Add --json for structured output with citations; --help shows this text.',
		'Environment: LEARNING_DB overrides the learning.db path; Hermes memory is read-only.'
	];
	stream.write(lines.join('\n') + '\n');
}

function parseCli(args: string[]): {
	command: string;
	flags: FlagMap;
	positionals: string[];
	json: boolean;
	help: boolean;
} {
	if (args.length === 0) throw new UsageError('missing command');
	const rawCommand = args[0]!;
	if (rawCommand === '--help' || rawCommand === '-h' || rawCommand === 'help') {
		return { command: 'help', flags: {}, positionals: [], json: false, help: true };
	}
	const command = COMMAND_ALIASES[rawCommand] ?? rawCommand;
	if (!ALLOWED_FLAGS[command]) throw new UsageError(`unknown command: ${rawCommand}`);

	const flags: FlagMap = {};
	const positionals: string[] = [];
	let json = false;
	let help = false;

	for (let i = 1; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg === '--json') {
			json = true;
			continue;
		}
		if (arg === '--help' || arg === '-h') {
			help = true;
			continue;
		}
		if (!arg.startsWith('--')) {
			positionals.push(arg);
			continue;
		}
		const equalsAt = arg.indexOf('=');
		const name = equalsAt >= 0 ? arg.slice(2, equalsAt) : arg.slice(2);
		if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown flag --${name}`);
		if (!ALLOWED_FLAGS[command]!.has(name)) {
			throw new UsageError(`--${name} is not valid for ${command}`);
		}
		let value: string;
		if (equalsAt >= 0) {
			value = arg.slice(equalsAt + 1);
		} else {
			const next = args[i + 1];
			if (next === undefined || next.startsWith('--')) {
				throw new UsageError(`--${name} requires a value`);
			}
			value = next;
			i += 1;
		}
		flags[name] = value;
	}

	return { command, flags, positionals, json, help };
}

function stringFlag(flags: FlagMap, name: string, required = true): string | undefined {
	const value = flags[name];
	if (value === undefined) {
		if (required) throw new UsageError(`--${name} is required`);
		return undefined;
	}
	if (typeof value !== 'string' || value.trim() === '') {
		throw new UsageError(`--${name} must not be empty`);
	}
	return value;
}

function optionalNumberFlag(flags: FlagMap, name: string): number | undefined {
	const raw = stringFlag(flags, name, false);
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (!Number.isFinite(value)) throw new UsageError(`--${name} must be a number`);
	return value;
}

function optionalLimitFlag(flags: FlagMap): number | undefined {
	const value = optionalNumberFlag(flags, 'limit');
	if (value !== undefined && !Number.isInteger(value)) throw new UsageError('--limit must be an integer');
	return value;
}

function oneOptionalPositional(command: string, positionals: string[]): string | undefined {
	if (positionals.length === 0) return undefined;
	if (positionals.length > 1) throw new UsageError(`${command} accepts at most one positional argument`);
	return positionals[0];
}

function queryFrom(command: string, flags: FlagMap, positionals: string[]): string {
	const flagQuery = stringFlag(flags, 'query', false);
	if (flagQuery !== undefined && positionals.length > 0) {
		throw new UsageError(`${command} accepts a query either positionally or with --query, not both`);
	}
	const query = flagQuery ?? positionals.join(' ');
	if (!query.trim()) throw new UsageError(`${command} requires a query`);
	return query;
}

function citationText(citation: MemoryCitation): string {
	return `[${citation.id}] (source: ${citation.source})`;
}

function entryText(entry: { id: string; kind: string; status: string; confidence: number; text: string; source: string }): string {
	return `[${entry.id}] ${entry.kind}/${entry.status} confidence=${entry.confidence.toFixed(2)}\n  ${entry.text}\n  source: ${entry.source}`;
}

function formatRecall(result: ReturnType<LearningService['recall']>): string {
	if (result.items.length === 0) {
		return `Agent ${result.agent}: no cited memories match "${result.query}".\n`;
	}
	const lines = [`Agent ${result.agent}: ${result.items.length} cited memories for "${result.query}"`];
	for (const item of result.items) lines.push(`- ${entryText(item)}`);
	return lines.join('\n') + '\n';
}

function formatSharedRecall(result: ReturnType<LearningService['recallShared']>): string {
	if (result.items.length === 0) {
		return `Shared bank (${result.bankId}): no cited shared memories match "${result.query}".\n`;
	}
	const lines = [`Shared bank (${result.bankId}): ${result.items.length} active shared memories for "${result.query}"`];
	for (const item of result.items) lines.push(`- ${entryText(item)}`);
	return lines.join('\n') + '\n';
}

function formatReflect(result: ReturnType<LearningService['reflect']>): string {
	if (result.groups.length === 0) {
		return `Reflection for agent ${result.agent}: no cited memories match "${result.query}".\n`;
	}
	const lines = [
		`Reflection for agent ${result.agent}: ${result.citations.length} cited memories for "${result.query}"`
	];
	for (const group of result.groups) {
		lines.push(`${group.kind}:`);
		for (const item of group.items) lines.push(`- ${entryText(item)}`);
	}
	return lines.join('\n') + '\n';
}

function formatRemember(result: ReturnType<LearningService['remember']>): string {
	return `remembered ${citationText(result.citation)}\n- ${entryText(result.entry)}\n`;
}

function formatEntryResult(result: { agent: string; citation: MemoryCitation; entry: { text: string } }): string {
	return `agent ${result.agent}: ${citationText(result.citation)}\n  ${result.entry.text}\n`;
}

function formatTrace(result: { id: string; bankId: string; events: ReturnType<LearningService['trace']>['events'] }): string {
	const lines = [`Memory [${result.id}] in ${result.bankId}`];
	if (result.events.length === 0) lines.push('No audit events.');
	for (const event of result.events) {
		const source = event.after?.source ?? event.before?.source ?? '';
		lines.push(
			`- ${event.at} ${event.action} by ${event.actor}: ${event.before?.status ?? 'none'} -> ${event.after?.status ?? 'none'} (source: ${source})`
		);
	}
	return lines.join('\n') + '\n';
}

function formatStatus(result: ReturnType<LearningService['status']>): string {
	const lines = [`Database: ${result.dbPath}`];
	if ('banks' in result) {
		if (result.banks.length === 0) {
			lines.push('No private memory banks yet.');
		} else {
			for (const bank of result.banks) {
				lines.push(`${bank.agent} (${bank.bankId}): ${formatCounts(bank.counts)}`);
			}
		}
	} else {
		lines.push(`${result.agent} (${result.bankId}): ${formatCounts(result.counts)}`);
	}
	return lines.join('\n') + '\n';
}

function formatCounts(counts: {
	active: number;
	candidate: number;
	superseded: number;
	retired: number;
	rejected: number;
	total: number;
}): string {
	return `active=${counts.active} candidate=${counts.candidate} superseded=${counts.superseded} retired=${counts.retired} rejected=${counts.rejected} total=${counts.total}`;
}

function formatCore(result: ReturnType<LearningService['core']>): string {
	const lines = [`Hermes memory core (read-only; directory: ${result.directory})`];
	for (const file of result.files) {
		lines.push(`--- ${file.name}${file.exists ? '' : ' (missing)'} ---`);
		if (file.exists) lines.push(file.content.replace(/\n$/, ''));
	}
	return lines.join('\n') + '\n';
}

function output(result: unknown, json: boolean, human: () => string): void {
	if (json) stdout.write(JSON.stringify(result, null, 2) + '\n');
	else stdout.write(human());
}

function runCommand(command: string, flags: FlagMap, positionals: string[], json: boolean): void {
	switch (command) {
		case 'remember': {
			const agent = stringFlag(flags, 'agent')!;
			const kind = stringFlag(flags, 'kind')! as MemoryKind;
			const source = stringFlag(flags, 'source')!;
			const positionalText = positionals.join(' ');
			const flagText = stringFlag(flags, 'text', false);
			if (flagText !== undefined && positionalText) {
				throw new UsageError('remember accepts text either with --text or positionally, not both');
			}
			const text = flagText ?? positionalText;
			if (!text.trim()) throw new UsageError('--text is required');
			const service = new LearningService(new LearningStore());
			const result = service.remember({
				agent,
				kind,
				text,
				source,
				confidence: optionalNumberFlag(flags, 'confidence'),
				status: stringFlag(flags, 'status', false) as 'active' | 'candidate' | undefined,
				idempotencyKey: stringFlag(flags, 'idempotency-key', false)
			});
			service.store.close();
			output(result, json, () => formatRemember(result));
			return;
		}
		case 'recall':
		case 'reflect': {
			if (positionals.length === 0 && !flags.query) throw new UsageError(`${command} requires a query`);
			const agent = stringFlag(flags, 'agent')!;
			const query = queryFrom(command, flags, positionals);
			const options: { limit?: number; kind?: MemoryKind } = {
				limit: optionalLimitFlag(flags),
				kind: stringFlag(flags, 'kind', false) as MemoryKind | undefined
			};
			const service = new LearningService(new LearningStore());
			const result = command === 'recall' ? service.recall(agent, query, options) : service.reflect(agent, query, options);
			service.store.close();
			if (command === 'recall') {
				const recall = result as ReturnType<LearningService['recall']>;
				output(recall, json, () => formatRecall(recall));
			} else {
				const reflect = result as ReturnType<LearningService['reflect']>;
				output(reflect, json, () => formatReflect(reflect));
			}
			return;
		}
		case 'get':
		case 'forget':
		case 'trace': {
			const agent = stringFlag(flags, 'agent')!;
			const positionalId = oneOptionalPositional(command, positionals);
			const flagId = stringFlag(flags, 'id', false);
			if (positionalId && flagId) throw new UsageError(`${command} accepts an id either positionally or with --id, not both`);
			const id = flagId ?? positionalId;
			if (!id) throw new UsageError(`--id is required for ${command}`);
			const service = new LearningService(new LearningStore());
			if (command === 'get') {
				const result = service.get(agent, id);
				service.store.close();
				output(result, json, () => `agent ${agent}: ${entryText(result)}\n`);
			} else if (command === 'forget') {
				const result = service.forget(agent, id);
				service.store.close();
				output(result, json, () => formatEntryResult(result));
			} else {
				const result = service.trace(agent, id);
				service.store.close();
				output(result, json, () => formatTrace(result));
			}
			return;
		}
		case 'list': {
			const agent = stringFlag(flags, 'agent')!;
			const options: ListOptions = {
				status: stringFlag(flags, 'status', false) as MemoryStatus | 'all' | undefined,
				kind: stringFlag(flags, 'kind', false) as MemoryKind | undefined,
				limit: optionalLimitFlag(flags)
			};
			const service = new LearningService(new LearningStore());
			const result = service.list(agent, options);
			service.store.close();
			output(result, json, () => {
				if (result.items.length === 0) return `Agent ${result.agent}: no memories in private bank.\n`;
				const lines = [`Agent ${result.agent}: ${result.items.length} memories in private bank`];
				for (const item of result.items) lines.push(`- ${entryText(item)}`);
				return lines.join('\n') + '\n';
			});
			return;
		}
		case 'update': {
			const agent = stringFlag(flags, 'agent')!;
			const positionalId = oneOptionalPositional(command, positionals);
			const flagId = stringFlag(flags, 'id', false);
			if (positionalId && flagId) throw new UsageError('update accepts an id either positionally or with --id, not both');
			const id = flagId ?? positionalId;
			if (!id) throw new UsageError('--id is required for update');
			const patch: MemoryPatch = {};
			if (flags.text !== undefined) patch.text = stringFlag(flags, 'text')!;
			if (flags.kind !== undefined) patch.kind = stringFlag(flags, 'kind')! as MemoryKind;
			if (flags.source !== undefined) patch.source = stringFlag(flags, 'source')!;
			if (flags.confidence !== undefined) patch.confidence = optionalNumberFlag(flags, 'confidence')!;
			if (flags.status !== undefined) patch.status = stringFlag(flags, 'status')! as MemoryStatus;
			if (Object.keys(patch).length === 0) {
				throw new UsageError('update requires at least one of --text, --kind, --source, --confidence, --status');
			}
			const service = new LearningService(new LearningStore());
			const result = service.update(agent, id, patch);
			service.store.close();
			output(result, json, () => formatEntryResult(result));
			return;
		}
		case 'propose-shared': {
			const agent = stringFlag(flags, 'agent')!;
			const kind = stringFlag(flags, 'kind')! as MemoryKind;
			const source = stringFlag(flags, 'source')!;
			const positionalText = positionals.join(' ');
			const flagText = stringFlag(flags, 'text', false);
			if (flagText !== undefined && positionalText) {
				throw new UsageError('propose-shared accepts text either with --text or positionally, not both');
			}
			const text = flagText ?? positionalText;
			if (!text.trim()) throw new UsageError('--text is required');
			const service = new LearningService(new LearningStore());
			const result = service.proposeShared({
				agent,
				kind,
				text,
				source,
				confidence: optionalNumberFlag(flags, 'confidence'),
				idempotencyKey: stringFlag(flags, 'idempotency-key', false),
				supersedes: stringFlag(flags, 'supersedes', false)
			});
			service.store.close();
			output(result, json, () => {
				const lines = [
					`shared proposal ${citationText(result.citation)} by ${result.agent}`,
					entryText(result.entry),
					'Status candidate: owner approval is required before shared recall returns it.'
				];
				return lines.join('\n') + '\n';
			});
			return;
		}
		case 'recall-shared': {
			if (positionals.length === 0 && !flags.query) throw new UsageError('recall-shared requires a query');
			const query = queryFrom(command, flags, positionals);
			const options: { limit?: number; kind?: MemoryKind } = {
				limit: optionalLimitFlag(flags),
				kind: stringFlag(flags, 'kind', false) as MemoryKind | undefined
			};
			const service = new LearningService(new LearningStore());
			const result = service.recallShared(query, options);
			service.store.close();
			output(result, json, () => formatSharedRecall(result));
			return;
		}
		case 'list-shared': {
			const options: ListOptions = {
				status: stringFlag(flags, 'status', false) as MemoryStatus | 'all' | undefined,
				kind: stringFlag(flags, 'kind', false) as MemoryKind | undefined,
				limit: optionalLimitFlag(flags)
			};
			const service = new LearningService(new LearningStore());
			const result = service.listShared(options);
			service.store.close();
			output(result, json, () => {
				if (result.items.length === 0) return `Shared bank (${result.bankId}): no memories.\n`;
				const lines = [`Shared bank (${result.bankId}): ${result.items.length} memories`];
				for (const item of result.items) lines.push(`- ${entryText(item)}`);
				return lines.join('\n') + '\n';
			});
			return;
		}
		case 'get-shared':
		case 'trace-shared': {
			const positionalId = oneOptionalPositional(command, positionals);
			const flagId = stringFlag(flags, 'id', false);
			if (positionalId && flagId) throw new UsageError(`${command} accepts an id either positionally or with --id, not both`);
			const id = flagId ?? positionalId;
			if (!id) throw new UsageError(`--id is required for ${command}`);
			const service = new LearningService(new LearningStore());
			if (command === 'get-shared') {
				const result = service.getShared(id);
				service.store.close();
				output(result, json, () => `shared: ${entryText(result)}\n`);
			} else {
				const result = service.traceShared(id);
				service.store.close();
				output(result, json, () => formatTrace(result));
			}
			return;
		}
		case 'decide-shared': {
			const actor = stringFlag(flags, 'actor')!;
			const id = stringFlag(flags, 'id')!;
			const decision = stringFlag(flags, 'decision')!;
			if (decision !== 'approve' && decision !== 'reject' && decision !== 'retire') {
				throw new UsageError('--decision must be approve, reject or retire');
			}
			if (positionals.length > 0) throw new UsageError('decide-shared does not accept positional arguments');
			const service = new LearningService(new LearningStore());
			const result = service.decideShared(actor, id, decision as SharedDecision);
			service.store.close();
			output(result, json, () => {
				return `shared ${decision} by ${result.actor}: ${entryText(result.entry)}\n`;
			});
			return;
		}
		case 'status': {
			const agent = stringFlag(flags, 'agent', false);
			if (positionals.length > 0) throw new UsageError('status does not accept positional arguments');
			const service = new LearningService(new LearningStore());
			const result = service.status(agent);
			service.store.close();
			output(result, json, () => formatStatus(result));
			return;
		}
		case 'core': {
			if (positionals.length > 0) throw new UsageError('core does not accept positional arguments');
			const result = readHermesCore();
			output(result, json, () => formatCore(result));
			return;
		}
		default:
			throw new UsageError(`unknown command: ${command}`);
	}
}

async function main(): Promise<number> {
	try {
		const parsed = parseCli(argv.slice(2));
		if (parsed.help) {
			printUsage(stdout);
			return 0;
		}
		runCommand(parsed.command, parsed.flags, parsed.positionals, parsed.json);
		return 0;
	} catch (error) {
		if (error instanceof UsageError) {
			stderr.write(`error: ${error.message}\n`);
			return 2;
		}
		if (
			error instanceof StoreValidationError ||
			error instanceof StoreNotFoundError ||
			error instanceof StorePermissionError
		) {
			stderr.write(`error: ${error.message}\n`);
			return 1;
		}
		stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}

exit(await main());
