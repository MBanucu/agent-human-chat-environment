#!/usr/bin/env node
// WP10 evaluation runner.
// Subcommands:
//   node eval-runner.ts validate <taskSet.json>
//   node eval-runner.ts plan <taskSet.json> --out <dir>
//   node eval-runner.ts report <runsDir> [--task-set <taskSet.json>]
//   node eval-runner.ts gate <runsDir> --task-set <taskSet.json> [--max-cost-ratio N]
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MODES = ['baseline', 'shadow', 'learn'];
const SPLITS = ['train', 'holdout'];
const METRICS = [
	'taskSuccess',
	'userCorrections',
	'retries',
	'toolCalls',
	'turns',
	'time',
	'tokens',
	'wrongMemoryIncidents',
	'recallUsefulness',
	'skillToolReuse'
];
// A learn-mode patch may not cost more than 20% extra tokens per solved task
// compared with baseline on any split.
const DEFAULT_MAX_COST_RATIO = 1.2;

type Task = {
	id: string;
	split?: string;
	title: string;
	outcome?: string;
	startingCommit?: string;
	replayPrompt?: string;
	setup?: string[];
};

type TaskSet = {
	setId?: string;
	minimumTasks?: number;
	split?: { train?: number; holdout?: number };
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
	split: string;
	modeOrder: string[];
	modes: PlanMode[];
};

type RunRecord = {
	taskId: string;
	mode: string;
	metrics: Record<string, number | null>;
};

type ModeSummary = {
	records: number;
	solved: number;
	tokens: number;
	tokenRecords: number;
	costPerSolved: number | null;
};

function usage(): never {
	console.error(
		'usage: eval-runner.ts validate <taskSet.json> | plan <taskSet.json> --out <dir> | report <runsDir> [--task-set <taskSet.json>] | gate <runsDir> --task-set <taskSet.json> [--max-cost-ratio N]'
	);
	process.exit(1);
}

function fail(msg: string): never {
	console.error(msg);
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
	const splitCounts: Record<string, number> = { train: 0, holdout: 0 };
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
		if (typeof t.split !== 'string' || !SPLITS.includes(t.split)) {
			throw new Error(`task ${t.id} without split (train or holdout)`);
		}
		splitCounts[t.split] = (splitCounts[t.split] ?? 0) + 1;
	}
	if ((splitCounts.train ?? 0) === 0) {
		throw new Error('task set has no train task');
	}
	if ((splitCounts.holdout ?? 0) === 0) {
		throw new Error('task set has no holdout task');
	}
	if (ts.split && typeof ts.split === 'object') {
		for (const split of SPLITS) {
			const declared = ts.split[split as keyof typeof ts.split];
			if (typeof declared === 'number' && declared !== splitCounts[split]) {
				throw new Error(
					`declared ${split} split count ${declared} does not match ${splitCounts[split]} tasks`
				);
			}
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
		return { id: t.id, split: t.split as string, modeOrder, modes };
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
	const train = ts.tasks.filter((t) => t.split === 'train').length;
	const holdout = ts.tasks.filter((t) => t.split === 'holdout').length;
	console.log(
		`PASS task set ${ts.tasks.length} tasks (minimum ${ts.minimumTasks ?? 12}, train ${train}, holdout ${holdout})`
	);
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
		const parsedMetrics =
			typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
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

function formatCost(value: number | null): string {
	if (value === null) return 'n/a';
	return String(Math.round(value * 10) / 10);
}

function summarize(
	byTask: Map<string, Record<string, RunRecord>>,
	taskIds: string[] | null
): Record<string, ModeSummary> {
	const result: Record<string, ModeSummary> = {};
	for (const mode of MODES) {
		const summary: ModeSummary = { records: 0, solved: 0, tokens: 0, tokenRecords: 0, costPerSolved: null };
		const entries = taskIds === null
			? [...byTask.values()]
			: taskIds.map((id) => byTask.get(id)).filter((v): v is Record<string, RunRecord> => Boolean(v));
		for (const task of entries) {
			const rec = task[mode];
			if (!rec) continue;
			summary.records++;
			if (rec.metrics.taskSuccess === 1) summary.solved++;
			if (typeof rec.metrics.tokens === 'number') {
				summary.tokens += rec.metrics.tokens;
				summary.tokenRecords++;
			}
		}
		// Cost per solved task is only meaningful when every record in the
		// mode carries token data; partial token data would understate it.
		if (summary.solved > 0 && summary.records > 0 && summary.tokenRecords === summary.records) {
			summary.costPerSolved = summary.tokens / summary.solved;
		}
		result[mode] = summary;
	}
	return result;
}

function metricLines(
	byTask: Map<string, Record<string, RunRecord>>,
	prefix: string,
	taskIds: string[] | null
): void {
	const taskRecords = taskIds === null
		? [...byTask.values()]
		: taskIds
				.map((id) => byTask.get(id))
				.filter((v): v is Record<string, RunRecord> => Boolean(v));
	for (const metric of METRICS) {
		const parts: string[] = [];
		for (const mode of MODES) {
			let count = 0;
			let total = 0;
			for (const task of taskRecords) {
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
		console.log(`${prefix}${metric} baseline=${parts[0]} shadow=${parts[1]} learn=${parts[2]}`);
	}
	const cost = summarize(byTask, taskIds);
	console.log(
		`${prefix}costPerSolvedTask tokens baseline=${formatCost(cost.baseline?.costPerSolved ?? null)} shadow=${formatCost(cost.shadow?.costPerSolved ?? null)} learn=${formatCost(cost.learn?.costPerSolved ?? null)}`
	);
}

function cmdReport(runsDir: string, taskSetPath: string | null): void {
	if (!existsSync(runsDir)) {
		fail(`runs directory not found: ${runsDir}`);
	}
	const byTask = readRunRecords(runsDir);
	metricLines(byTask, '', null);
	if (!taskSetPath) return;
	let ts: TaskSet;
	try {
		ts = loadTaskSet(taskSetPath);
		validateTaskSet(ts);
	} catch (e) {
		fail(String(e));
	}
	const known = new Set(ts.tasks.map((t) => t.id));
	for (const taskId of byTask.keys()) {
		if (!known.has(taskId)) {
			fail(`run record for task ${taskId} is not in task set`);
		}
	}
	for (const split of SPLITS) {
		const ids = ts.tasks.filter((t) => t.split === split).map((t) => t.id);
		metricLines(byTask, `[${split}] `, ids);
	}
}

function cmdGate(runsDir: string, taskSetPath: string, maxCostRatio: number): void {
	if (!existsSync(runsDir)) {
		fail(`runs directory not found: ${runsDir}`);
	}
	let ts: TaskSet;
	try {
		ts = loadTaskSet(taskSetPath);
		validateTaskSet(ts);
	} catch (e) {
		fail(String(e));
	}
	const byTask = readRunRecords(runsDir);
	let failed = false;
	const check = (name: string, ok: boolean, detail = ''): void => {
		console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
		if (!ok) failed = true;
	};
	const setLabel = ts.setId ?? 'task set';
	for (const split of SPLITS) {
		const ids = ts.tasks.filter((t) => t.split === split).map((t) => t.id);
		const complete = ids.filter((id) => {
			const task = byTask.get(id);
			return Boolean(task && MODES.every((mode) => task[mode]));
		});
		// Every task in the split must have all three mode records. A partial
		// split would let a bad harness pass on a favourable subset.
		check(
			`${split} has complete replay records`,
			ids.length > 0 && complete.length === ids.length,
			`${complete.length}/${ids.length} tasks have baseline, shadow and learn records`
		);
		if (complete.length === 0) continue;
		const pair = new Map<string, Record<string, RunRecord>>();
		for (const id of complete) pair.set(id, byTask.get(id) as Record<string, RunRecord>);
		const summary = summarize(pair, null);
		const base = summary.baseline as ModeSummary;
		const learn = summary.learn as ModeSummary;
		// A split where baseline solves nothing gives no signal; 0 vs 0 must not
		// count as "no regression".
		check(
			`${split} baseline solves at least one task`,
			base.solved > 0,
			`baseline ${base.solved}/${complete.length}`
		);
		check(
			`${split} taskSuccess no regression`,
			learn.solved >= base.solved,
			`learn ${learn.solved}/${complete.length} vs baseline ${base.solved}/${complete.length}`
		);
		if (base.costPerSolved === null || learn.costPerSolved === null) {
			check(
				`${split} costPerSolvedTask recorded for baseline and learn`,
				false,
				`baseline ${formatCost(base.costPerSolved)}, learn ${formatCost(learn.costPerSolved)} tokens/solved (tokens metric missing on some records)`
			);
		} else {
			const limit = base.costPerSolved * maxCostRatio;
			check(
				`${split} costPerSolvedTask within ${maxCostRatio}x baseline`,
				learn.costPerSolved <= limit,
				`learn ${formatCost(learn.costPerSolved)} vs baseline ${formatCost(base.costPerSolved)} tokens/solved`
			);
		}
		let wrongMemory = 0;
		for (const id of complete) {
			const value = (byTask.get(id) as Record<string, RunRecord>).learn?.metrics.wrongMemoryIncidents;
			if (typeof value === 'number' && value > 0) wrongMemory += value;
		}
		check(`${split} no wrong-memory incidents in learn`, wrongMemory === 0, `${wrongMemory} recorded`);
	}
	if (failed) {
		console.log(`FAIL gate ${setLabel}`);
		process.exit(1);
	}
	console.log(`PASS gate ${setLabel}`);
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
		const path = argv[1];
		if (!path) usage();
		const taskSetIdx = argv.indexOf('--task-set');
		const taskSetPath = taskSetIdx >= 0 ? (argv[taskSetIdx + 1] ?? null) : null;
		if (taskSetIdx >= 0 && taskSetPath === null) usage();
		cmdReport(path, taskSetPath);
	} else if (cmd === 'gate') {
		const path = argv[1];
		const taskSetIdx = argv.indexOf('--task-set');
		if (!path || taskSetIdx < 0 || taskSetIdx + 1 >= argv.length) usage();
		const ratioIdx = argv.indexOf('--max-cost-ratio');
		let maxCostRatio = DEFAULT_MAX_COST_RATIO;
		if (ratioIdx >= 0) {
			const value = Number(argv[ratioIdx + 1]);
			if (!Number.isFinite(value) || value <= 0) fail('--max-cost-ratio needs a positive number');
			maxCostRatio = value;
		}
		cmdGate(path, argv[taskSetIdx + 1] as string, maxCostRatio);
	} else {
		usage();
	}
}

main();
