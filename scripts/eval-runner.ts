#!/usr/bin/env node
// WP10 evaluation runner.
// Subcommands:
//   node eval-runner.ts validate <taskSet.json>
//   node eval-runner.ts plan <taskSet.json> --out <dir>
//   node eval-runner.ts report <runsDir>
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MODES = ['baseline', 'shadow', 'learn'];
const METRICS = [
	'taskSuccess',
	'userCorrections',
	'retries',
	'toolCalls',
	'turns',
	'time',
	'wrongMemoryIncidents',
	'recallUsefulness',
	'skillToolReuse'
];

type Task = {
	id: string;
	title: string;
	outcome?: string;
	startingCommit?: string;
	replayPrompt?: string;
	setup?: string[];
};

type TaskSet = {
	setId?: string;
	minimumTasks?: number;
	tasks: Task[];
};

type PlanMode = {
	taskId: string;
	mode: string;
	baseCommit: string | null;
	replayPrompt: string | null;
	setup: string[];
};

type PlanTask = {
	id: string;
	modeOrder: string[];
	modes: PlanMode[];
};

type RunRecord = {
	taskId: string;
	mode: string;
	metrics: Record<string, number | null>;
};

function usage(): never {
	console.error(
		'usage: eval-runner.ts validate <taskSet.json> | plan <taskSet.json> --out <dir> | report <runsDir>'
	);
	process.exit(1);
}

function fail(msg: string): never {
	console.error(`FAIL ${msg}`);
	process.exit(1);
}

function loadTaskSet(path: string): TaskSet {
	const raw = readFileSync(path, 'utf8');
	return JSON.parse(raw) as TaskSet;
}

function validateTaskSet(ts: TaskSet): void {
	if (!Array.isArray(ts.tasks) || ts.tasks.length === 0) {
		throw new Error('task set has no tasks array');
	}
	const min = typeof ts.minimumTasks === 'number' ? ts.minimumTasks : 12;
	if (ts.tasks.length < min) {
		throw new Error(`task set has ${ts.tasks.length} tasks, minimum ${min}`);
	}
	const seen = new Set<string>();
	for (const t of ts.tasks) {
		if (typeof t.id !== 'string' || t.id.length === 0) {
			throw new Error('task without id');
		}
		if (seen.has(t.id)) {
			throw new Error(`duplicate task id ${t.id}`);
		}
		seen.add(t.id);
		if (typeof t.title !== 'string' || t.title.length === 0) {
			throw new Error(`task ${t.id} without title`);
		}
		if (typeof t.outcome !== 'string' || t.outcome.length === 0) {
			throw new Error(`task ${t.id} without outcome`);
		}
		if (typeof t.startingCommit !== 'string' || t.startingCommit.length === 0) {
			throw new Error(`task ${t.id} without startingCommit`);
		}
	}
}

function hashSeed(str: string): number {
	let h = 2166136261;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffledModes(taskId: string): string[] {
	const arr = [...MODES];
	const rand = mulberry32(hashSeed(taskId));
	for (let i = arr.length - 1; i > 0; i--) {
		const j = Math.floor(rand() * (i + 1));
		const tmp = arr[i] as string;
		arr[i] = arr[j] as string;
		arr[j] = tmp;
	}
	return arr;
}

function buildPlan(ts: TaskSet): { setId: string | null; tasks: PlanTask[] } {
	const tasks: PlanTask[] = ts.tasks.map((t) => {
		const modeOrder = shuffledModes(t.id);
		const modes: PlanMode[] = MODES.map((mode) => ({
			taskId: t.id,
			mode,
			baseCommit: typeof t.startingCommit === 'string' ? t.startingCommit : null,
			replayPrompt: typeof t.replayPrompt === 'string' ? t.replayPrompt : null,
			setup: Array.isArray(t.setup) ? t.setup : []
		}));
		return { id: t.id, modeOrder, modes };
	});
	return { setId: typeof ts.setId === 'string' ? ts.setId : null, tasks };
}

function cmdValidate(path: string): void {
	let ts: TaskSet;
	try {
		ts = loadTaskSet(path);
		validateTaskSet(ts);
	} catch (e) {
		fail(String(e));
	}
	console.log(`PASS task set ${ts.tasks.length} tasks (minimum ${ts.minimumTasks ?? 12})`);
}

function cmdPlan(path: string, outDir: string): void {
	let ts: TaskSet;
	try {
		ts = loadTaskSet(path);
		validateTaskSet(ts);
	} catch (e) {
		fail(String(e));
	}
	const plan = buildPlan(ts);
	mkdirSync(outDir, { recursive: true });
	const outPath = join(outDir, 'plan.json');
	writeFileSync(outPath, JSON.stringify(plan, null, '\t') + '\n', 'utf8');
	console.log(`PASS plan written to ${outPath}`);
}

function readRunRecords(runsDir: string): Map<string, Record<string, RunRecord>> {
	const files = readdirSync(runsDir).filter((f) => /^(.*)-(baseline|shadow|learn)\.json$/.test(f));
	if (files.length === 0) {
		fail(`no run records found in ${runsDir}`);
	}
	const byTask = new Map<string, Record<string, RunRecord>>();
	for (const f of files) {
		const m = /^(.*)-(baseline|shadow|learn)\.json$/.exec(f);
		if (!m) {
			fail(`bad run record name ${f}`);
		}
		const taskId = m[1] as string;
		const mode = m[2] as string;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(join(runsDir, f), 'utf8'));
		} catch (e) {
			fail(`bad run record ${f}: ${String(e)}`);
		}
		const parsedMetrics = (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
			? (parsed as { metrics?: unknown }).metrics
			: undefined;
		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			Array.isArray(parsed) ||
			typeof parsedMetrics !== 'object' ||
			parsedMetrics === null ||
			Array.isArray(parsedMetrics)
		) {
			fail(`run record ${f} has no metrics object`);
		}
		const rec = parsed as RunRecord;
		if (!byTask.has(taskId)) {
			byTask.set(taskId, {});
		}
		const taskRecords = byTask.get(taskId) as Record<string, RunRecord>;
		taskRecords[mode] = rec;
	}
	return byTask;
}

function cmdReport(runsDir: string): void {
	if (!existsSync(runsDir)) {
		fail(`runs directory not found: ${runsDir}`);
	}
	const byTask = readRunRecords(runsDir);
	for (const metric of METRICS) {
		const parts: string[] = [];
		for (const mode of MODES) {
			let count = 0;
			let total = 0;
			for (const task of byTask.values()) {
				const rec = task[mode];
				if (rec) {
					total++;
					if (typeof rec.metrics[metric] === 'number') {
						count++;
					}
				}
			}
			parts.push(`${count}/${total}`);
		}
		console.log(`${metric} baseline=${parts[0]} shadow=${parts[1]} learn=${parts[2]}`);
	}
}

function main(): void {
	const argv = process.argv.slice(2);
	const cmd = argv[0];
	if (cmd === 'validate') {
		if (argv.length < 2) usage();
		cmdValidate(argv[1] as string);
	} else if (cmd === 'plan') {
		const path = argv[1];
		const outIdx = argv.indexOf('--out');
		if (!path || outIdx < 0 || outIdx + 1 >= argv.length) usage();
		cmdPlan(path, argv[outIdx + 1] as string);
	} else if (cmd === 'report') {
		if (argv.length < 2) usage();
		cmdReport(argv[1] as string);
	} else {
		usage();
	}
}

main();
