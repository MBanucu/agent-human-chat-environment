#!/usr/bin/env node
// CLI for the WP9 learning maintainer jobs.
// Examples:
//   node scripts/learning-maintainer.ts run --json
//   node scripts/learning-maintainer.ts audit --agent freebuff-26 --limit 20
//   node scripts/learning-maintainer.ts queue --status pending
//   node scripts/learning-maintainer.ts rollback --audit-id 3
import { argv, exit, stderr, stdout } from 'node:process';
import {
	DEFAULT_EPISODE_LOG,
	DEFAULT_WORKSPACES_DIR,
	MAINTAINER_ACTOR,
	MAINTAINER_JOBS,
	rollbackMaintainerAudit,
	runMaintainer,
	type MaintainerJob
} from './lib/learning-maintainer.ts';
import { LearningStore, StoreNotFoundError, StoreValidationError } from './lib/learning-store.ts';
import { decideReviewItem, parseReviewDecision, type ReviewDecision } from './lib/learning-review.ts';
import {
	MaintenanceError,
	MaintenanceStore,
	REVIEW_STATUSES,
	type MaintainerAuditRow,
	type ReviewQueueItem,
	type ReviewStatus
} from './lib/learning-maintenance.ts';

class UsageError extends Error {}

type FlagMap = Record<string, string | boolean>;
type Parsed = { command: string; flags: FlagMap; json: boolean };

const VALUE_FLAGS = new Set([
	'agent',
	'jobs',
	'episodes',
	'workspaces',
	'now',
	'audit-id',
	'status',
	'limit',
	'review-id',
	'decision'
]);

const ALLOWED_FLAGS: Record<string, Set<string>> = {
	run: new Set(['agent', 'jobs', 'episodes', 'workspaces', 'now']),
	audit: new Set(['agent', 'limit']),
	queue: new Set(['agent', 'status', 'limit']),
	rollback: new Set(['audit-id', 'now']),
	review: new Set(['review-id', 'decision', 'now'])
};

function parseCli(args: string[]): Parsed {
	let command = '';
	const flags: FlagMap = {};
	let json = false;
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === '--json') {
			json = true;
			continue;
		}
		if (arg === '--help' || arg === '-h') {
			flags.help = true;
			continue;
		}
		if (arg.startsWith('--')) {
			const eq = arg.indexOf('=');
			const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
			if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown flag: --${name}`);
			const value = eq >= 0 ? arg.slice(eq + 1) : args[i + 1];
			if (eq < 0) i += 1;
			if (value === undefined || value.startsWith('--')) throw new UsageError(`missing value for --${name}`);
			if (flags[name] !== undefined) throw new UsageError(`duplicate flag: --${name}`);
			flags[name] = value;
			continue;
		}
		if (!command) command = arg;
		else positionals.push(arg);
	}
	if (positionals.length > 0) throw new UsageError(`unexpected argument: ${positionals[0]}`);
	return { command, flags, json };
}

function allowedFlags(parsed: Parsed): void {
	const allowed = ALLOWED_FLAGS[parsed.command];
	if (!allowed) throw new UsageError(`unknown command: ${parsed.command}`);
	for (const name of Object.keys(parsed.flags)) {
		if (name !== 'help' && !allowed.has(name)) throw new UsageError(`--${name} is not allowed for ${parsed.command}`);
	}
}

function stringFlag(flags: FlagMap, name: string): string | undefined {
	const value = flags[name];
	return typeof value === 'string' ? value : undefined;
}

function positiveIntFlag(flags: FlagMap, name: string, fallback?: number): number | undefined {
	const raw = stringFlag(flags, name);
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1) throw new UsageError(`--${name} must be a positive integer`);
	return value;
}

function parseNow(flags: FlagMap): number | undefined {
	const raw = stringFlag(flags, 'now');
	if (raw === undefined) return undefined;
	const ms = Date.parse(raw);
	if (!Number.isFinite(ms)) throw new UsageError('--now must be an ISO timestamp');
	return ms;
}

function parseAgents(flags: FlagMap): string[] | undefined {
	const raw = stringFlag(flags, 'agent');
	if (raw === undefined) return undefined;
	const agents = raw.split(',').map((part) => part.trim()).filter(Boolean);
	if (agents.length === 0) throw new UsageError('--agent must name at least one agent');
	return agents;
}

function parseJobs(flags: FlagMap): MaintainerJob[] | undefined {
	const raw = stringFlag(flags, 'jobs');
	if (raw === undefined) return undefined;
	const jobs = raw.split(',').map((part) => part.trim()).filter(Boolean);
	if (jobs.length === 0) throw new UsageError('--jobs must name at least one job');
	const allowed = new Set<string>(MAINTAINER_JOBS);
	for (const job of jobs) {
		if (!allowed.has(job)) throw new UsageError(`unknown job: ${job}`);
	}
	return jobs as MaintainerJob[];
}

function printUsage(): void {
	stdout.write(
		[
			'Usage:',
			'  learning-maintainer.ts run [--agent A[,B]] [--jobs extract,consolidate,promote,retire] [--episodes PATH] [--workspaces DIR] [--now ISO]',
			'  learning-maintainer.ts audit [--agent A] [--limit N]',
			'  learning-maintainer.ts queue [--agent A] [--status pending|approved|rejected] [--limit N]',
			'  learning-maintainer.ts review --review-id ID --decision approve|reject [--now ISO]',
			'  learning-maintainer.ts rollback --audit-id ID [--now ISO]',
			'',
			'Jobs: ' + MAINTAINER_JOBS.join(', '),
			'Add --json for structured output. LEARNING_DB overrides the learning.db path.',
			''
		].join('\n')
	);
}

type Output = { json: boolean };

function printRun(summary: Awaited<ReturnType<typeof runMaintainer>>, output: Output): void {
	if (output.json) {
		stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
		return;
	}
	stdout.write(`maintainer run ${summary.runId} at ${summary.startedAt}\n`);
	for (const bank of summary.banks) {
		if (bank.skippedLocked) {
			stdout.write(`- ${bank.agent}: skipped (bank locked)\n`);
			continue;
		}
		stdout.write(
			`- ${bank.agent}: extracted active=${bank.extracted.activeCreated} queued=${bank.extracted.candidatesQueued} skipped=${bank.extracted.skippedExisting} invalid=${bank.extracted.invalid}; consolidated=${bank.consolidated.superseded}; promoted=${bank.promoted.promoted} present=${bank.promoted.alreadyPresent} over-cap=${bank.promoted.skippedOverCap}; retired=${bank.retired.retired}; errors=${bank.errors.length}\n`
		);
		for (const error of bank.errors) stdout.write(`  error: ${error}\n`);
	}
}

function printQueue(items: ReviewQueueItem[], output: Output): void {
	if (output.json) {
		stdout.write(`${JSON.stringify(items, null, 2)}\n`);
		return;
	}
	if (items.length === 0) {
		stdout.write('review queue is empty\n');
		return;
	}
	for (const item of items) {
		stdout.write(
			`#${item.id} ${item.status} ${item.agent} ${item.kind} confidence=${item.confidence.toFixed(2)} entry=${item.entryId ?? '-'} ${item.text}\n`
		);
	}
}

function printAudit(rows: MaintainerAuditRow[], output: Output): void {
	if (output.json) {
		stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
		return;
	}
	if (rows.length === 0) {
		stdout.write('maintainer audit is empty\n');
		return;
	}
	for (const row of rows) {
		stdout.write(
			`#${row.id} ${row.ts} ${row.action} ${row.bankId} entry=${row.entryId ?? '-'} review=${row.reviewId ?? '-'} rolledBack=${row.rolledBackAt ?? '-'} ${row.reason}\n`
		);
	}
}

function main(): void {
	const parsed = parseCli(argv.slice(2));
	if (parsed.flags.help || parsed.command === '' || parsed.command === 'help') {
		printUsage();
		return;
	}
	allowedFlags(parsed);
	const store = new LearningStore();
	const maintenance = new MaintenanceStore(store.dbPath);
	try {
		if (parsed.command === 'run') {
			const summary = runMaintainer({
				store,
				maintenance,
				agents: parseAgents(parsed.flags),
				jobs: parseJobs(parsed.flags),
				episodeLogPath: stringFlag(parsed.flags, 'episodes') ?? process.env.LEARNING_EPISODES ?? DEFAULT_EPISODE_LOG,
				workspacesDir: stringFlag(parsed.flags, 'workspaces') ?? process.env.LEARNING_WORKSPACES_DIR ?? DEFAULT_WORKSPACES_DIR,
				nowMs: parseNow(parsed.flags),
				actor: process.env.LEARNING_MAINTAINER_ACTOR ?? MAINTAINER_ACTOR
			});
			printRun(summary, { json: parsed.json });
			return;
		}
		if (parsed.command === 'audit') {
			const rows = maintenance.listAudit({
				agent: stringFlag(parsed.flags, 'agent'),
				limit: positiveIntFlag(parsed.flags, 'limit', 100)
			});
			printAudit(rows, { json: parsed.json });
			return;
		}
		if (parsed.command === 'queue') {
			const statusRaw = stringFlag(parsed.flags, 'status');
			let status: ReviewStatus | undefined;
			if (statusRaw !== undefined) {
				if (!(REVIEW_STATUSES as readonly string[]).includes(statusRaw)) {
					throw new UsageError(`--status must be one of: ${REVIEW_STATUSES.join(', ')}`);
				}
				status = statusRaw as ReviewStatus;
			}
			const limit = positiveIntFlag(parsed.flags, 'limit', 100);
			const items = maintenance.listReviewQueue({ agent: stringFlag(parsed.flags, 'agent'), status }).slice(0, limit);
			printQueue(items, { json: parsed.json });
			return;
		}
		if (parsed.command === 'review') {
			const reviewId = positiveIntFlag(parsed.flags, 'review-id');
			if (reviewId === undefined) throw new UsageError('--review-id is required');
			const decisionRaw = stringFlag(parsed.flags, 'decision');
			if (decisionRaw === undefined) throw new UsageError('--decision is required');
			let decision: ReviewDecision;
			try {
				decision = parseReviewDecision(decisionRaw);
			} catch (error) {
				throw new UsageError(error instanceof Error ? error.message : 'invalid decision');
			}
			const result = decideReviewItem({
				store,
				maintenance,
				reviewId,
				decision,
				actor: process.env.LEARNING_MAINTAINER_ACTOR ?? MAINTAINER_ACTOR,
				nowMs: parseNow(parsed.flags)
			});
			if (parsed.json) {
				stdout.write(`${JSON.stringify(result, null, 2)}\n`);
			} else {
				stdout.write(
					`review #${result.item.id} ${result.item.status} ${result.item.agent} entry=${result.entry.id} status=${result.entry.status}${result.alreadyDecided ? ' (already decided)' : ''}\n`
				);
			}
			return;
		}
		if (parsed.command === 'rollback') {
			const auditId = positiveIntFlag(parsed.flags, 'audit-id');
			if (auditId === undefined) throw new UsageError('--audit-id is required');
			const row = rollbackMaintainerAudit({
				store,
				maintenance,
				auditId,
				nowMs: parseNow(parsed.flags),
				actor: process.env.LEARNING_MAINTAINER_ACTOR ?? MAINTAINER_ACTOR
			});
			if (parsed.json) stdout.write(`${JSON.stringify(row, null, 2)}\n`);
			else printAudit([row], { json: false });
			return;
		}
		throw new UsageError(`unknown command: ${parsed.command}`);
	} finally {
		maintenance.close();
		store.close();
	}
}

try {
	main();
} catch (error) {
	if (error instanceof UsageError) {
		stderr.write(`usage: ${error.message}\n`);
		exit(2);
	}
	if (error instanceof StoreNotFoundError || error instanceof StoreValidationError || error instanceof MaintenanceError) {
		stderr.write(`error: ${error.message}\n`);
		exit(1);
	}
	stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
	exit(1);
}
