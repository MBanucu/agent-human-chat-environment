#!/usr/bin/env node
// Retrieval-layer evaluation pilot for baseline, shadow and learn modes (WP10 companion).
// Usage:
//   node eval-pilot.ts run --db <scratch-learning.db> --cases <cases.json> --agent <name> [--room <roomId>] [--out <report.json>]
// Never accepts the live learning DB path as input; copies the given scratch DB to a
// temporary directory and writes manifests only inside that directory.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { buildContextForPrompt } from './lib/context-orchestrator.ts';
import { LearningStore } from './lib/learning-store.ts';

type EvalCase = {
	query: string;
	target?: string | null;
	note?: string;
};

type CaseFile = {
	agent?: string;
	roomId?: string;
	cases: EvalCase[];
};

type ModeName = 'baseline' | 'shadow' | 'learn';

type ModeRow = {
	ids: string[];
	blockEmpty: boolean;
	blockChars: number;
	manifest: boolean;
	injected: boolean;
	tokenCount: number;
	manifestError: string | null;
};

type Row = {
	query: string;
	target: string | null;
	baseline: ModeRow;
	shadow: ModeRow;
	learn: ModeRow;
};

type ModeStats = {
	queries: number;
	relevantQueries: number;
	irrelevantQueries: number;
	targetHits: number;
	recall: number | null;
	deliveredIds: number;
	usefulDelivered: number;
	extraIds: number;
	precision: number | null;
	irrelevantQueryExposures: number;
	totalRecallTokens: number;
	maxTokenCount: number;
};

function usage(): never {
	console.error(
		'usage: eval-pilot.ts run --db <scratch-learning.db> --cases <cases.json> --agent <name> [--room <roomId>] [--out <report.json>]'
	);
	process.exit(2);
}

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function liveLearningDbPath(): string {
	return join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'learning', 'learning.db');
}

function isLiveDbPath(candidate: string): boolean {
	const target = resolve(candidate);
	const live = resolve(liveLearningDbPath());
	if (target === live) return true;
	try {
		return existsSync(target) && existsSync(live) && realpathSync(target) === realpathSync(live);
	} catch {
		return false;
	}
}

function parseArgs(argv: string[]): {
	db: string;
	cases: string;
	agent: string;
	roomId: string;
	out: string | null;
} {
	let cmd: string | null = null;
	let db: string | null = null;
	let cases: string | null = null;
	let agent: string | null = null;
	let roomId = 'eval-pilot';
	let out: string | null = null;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] as string;
		if (cmd === null) {
			cmd = arg;
		} else if (arg === '--db' || arg === '--cases' || arg === '--agent' || arg === '--room' || arg === '--out') {
			const value = argv[i + 1];
			if (value === undefined) usage();
			if (arg === '--db') db = value;
			else if (arg === '--cases') cases = value;
			else if (arg === '--agent') agent = value;
			else if (arg === '--room') roomId = value;
			else out = value;
			i += 1;
		} else {
			usage();
		}
	}
	if (cmd !== 'run' || !db || !cases || !agent) usage();
	return { db, cases, agent, roomId, out };
}

function readCases(path: string): CaseFile {
	const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('cases file must be a JSON object');
	}
	const object = parsed as Record<string, unknown>;
	if (!Array.isArray(object.cases) || object.cases.length === 0) {
		throw new Error('cases file must contain a non-empty cases array');
	}
	const cases: EvalCase[] = object.cases.map((entry, index) => {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new Error(`case ${index + 1} must be an object`);
		}
		const item = entry as Record<string, unknown>;
		const query = typeof item.query === 'string' ? item.query.trim() : '';
		if (!query) throw new Error(`case ${index + 1} has no query`);
		const target = item.target === undefined || item.target === null ? null : item.target;
		if (target !== null && typeof target !== 'string') {
			throw new Error(`case ${index + 1} target must be a string or null`);
		}
		const note = typeof item.note === 'string' ? item.note : undefined;
		return { query, target, ...(note ? { note } : {}) };
	});
	return {
		...(typeof object.agent === 'string' ? { agent: object.agent } : {}),
		...(typeof object.roomId === 'string' ? { roomId: object.roomId } : {}),
		cases
	};
}

function summarize(rows: Row[], mode: ModeName): ModeStats {
	const relevant = rows.filter((row) => row.target !== null);
	const irrelevant = rows.filter((row) => row.target === null);
	const targetsHit = relevant.filter((row) => row[mode].ids.includes(row.target as string));
	const delivered = rows.flatMap((row) => row[mode].ids);
	const extraOnRelevant = relevant.flatMap((row) => row[mode].ids.filter((id) => id !== row.target));
	const extraOnIrrelevant = irrelevant.flatMap((row) => row[mode].ids);
	const extraIds = extraOnRelevant.length + extraOnIrrelevant.length;
	const tokens = rows.map((row) => row[mode].tokenCount);
	return {
		queries: rows.length,
		relevantQueries: relevant.length,
		irrelevantQueries: irrelevant.length,
		targetHits: targetsHit.length,
		recall: relevant.length > 0 ? Number((targetsHit.length / relevant.length).toFixed(3)) : null,
		deliveredIds: delivered.length,
		usefulDelivered: targetsHit.length,
		extraIds,
		precision: delivered.length > 0 ? Number((targetsHit.length / delivered.length).toFixed(3)) : null,
		irrelevantQueryExposures: irrelevant.filter((row) => row[mode].ids.length > 0).length,
		totalRecallTokens: tokens.reduce((sum, value) => sum + value, 0),
		maxTokenCount: tokens.length > 0 ? Math.max(...tokens) : 0
	};
}

function runPilot(dbPath: string, caseFile: CaseFile, agent: string, roomId: string): Record<string, unknown> {
	const tempRoot = mkdtempSync(join(tmpdir(), 'eval-pilot-'));
	const workingDb = join(tempRoot, 'learning.db');
	const manifestLog = join(tempRoot, 'context-manifests.jsonl');
	let store: LearningStore | null = null;
	try {
		copyFileSync(dbPath, workingDb);
		for (const suffix of ['-wal', '-shm']) {
			if (existsSync(`${dbPath}${suffix}`)) copyFileSync(`${dbPath}${suffix}`, `${workingDb}${suffix}`);
		}
		store = new LearningStore(workingDb);
		const rows: Row[] = [];
		for (let index = 0; index < caseFile.cases.length; index += 1) {
			const item = caseFile.cases[index] as EvalCase;
			const messageId = 900_000 + index;
			const call = (mode: 'off' | 'shadow' | 'active'): ModeRow => {
				const result = buildContextForPrompt({
					mode,
					agent,
					roomId,
					messageId,
					query: item.query,
					manifestLog,
					store: store as LearningStore
				});
				return {
					ids: result.manifest?.memoryIds ?? [],
					blockEmpty: result.block === '',
					blockChars: result.block.length,
					manifest: result.manifest !== null,
					injected: result.manifest?.injected ?? false,
					tokenCount: result.manifest?.tokenCount ?? 0,
					manifestError: result.manifestError
				};
			};
			rows.push({
				query: item.query,
				target: item.target ?? null,
				baseline: call('off'),
				shadow: call('shadow'),
				learn: call('active')
			});
		}
		const promptContract = {
			baselineWritesManifest: rows.some((row) => row.baseline.manifest),
			shadowPromptIdenticalToBaseline: rows.every((row) => row.shadow.blockEmpty),
			shadowInjectedAny: rows.some((row) => row.shadow.injected),
			shadowManifestsWritten: rows.every((row) => row.shadow.manifest),
			learnInjectedWhenBlockNonEmpty: rows.every((row) =>
				row.learn.blockEmpty ? !row.learn.injected : row.learn.injected
			),
			manifestErrors: rows.filter(
				(row) => row.shadow.manifestError !== null || row.learn.manifestError !== null
			).length
		};
		return {
			createdAt: new Date().toISOString(),
			mode: 'retrieval-layer pilot on scratch copy; no live DB or service touched',
			sourceDb: basename(dbPath),
			agent,
			roomId,
			cases: rows.length,
			stats: {
				baseline: summarize(rows, 'baseline'),
				shadow: summarize(rows, 'shadow'),
				learn: summarize(rows, 'learn')
			},
			promptContract,
			rows
		};
	} finally {
		store?.close();
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

function main(): void {
	const args = parseArgs(process.argv.slice(2));
	if (isLiveDbPath(args.db)) {
		fail('refusing to use the live learning DB; pass a scratch copy');
	}
	if (!existsSync(args.db)) fail(`scratch DB not found: ${args.db}`);
	let caseFile: CaseFile;
	try {
		caseFile = readCases(args.cases);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
	}
	const agent = args.agent;
	const roomId = caseFile.roomId ?? args.roomId;
	const report = runPilot(args.db, caseFile, agent, roomId);
	const text = `${JSON.stringify(report, null, 2)}\n`;
	if (args.out) {
		writeFileSync(args.out, text);
	} else {
		process.stdout.write(text);
	}
}

main();
