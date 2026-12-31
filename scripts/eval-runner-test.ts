#!/usr/bin/env node
// Offline checks for the WP10 eval runner.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = process.cwd();
const runner = join(root, 'scripts', 'eval-runner.ts');
const taskSetPath = join(root, 'docs', 'eval', 'agent-harness', 'task-set-v1.json');
const MODES = ['baseline', 'shadow', 'learn'];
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

type RunOutcome = { status: number | null; stdout: string; stderr: string };
type PlanFile = {
	setId: string | null;
	tasks: { id: string; split: string; modeOrder: string[]; modes: { taskId: string; mode: string }[] }[];
};

function run(args: string[]): RunOutcome {
	try {
		const stdout = execFileSync('node', [runner, ...args], { encoding: 'utf8' });
		return { status: 0, stdout, stderr: '' };
	} catch (e) {
		const err = e as { status?: number; stdout?: string; stderr?: string };
		return { status: err.status ?? null, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
	}
}

type Task = { id: string; split?: string; title: string; outcome?: string; startingCommit?: string };

function makeTasks(count = 12): Task[] {
	const tasks: Task[] = [];
	for (let i = 1; i <= count; i++) {
		const isHoldout = i === count;
		tasks.push({
			id: `T${i}`,
			split: isHoldout ? 'holdout' : 'train',
			title: `Task ${i}`,
			outcome: 'done',
			startingCommit: 'abc'
		});
	}
	return tasks;
}

function writeTaskSet(dir: string, name: string, tasks: Task[], extra: Record<string, unknown> = {}): string {
	const path = join(dir, name);
	writeFileSync(path, JSON.stringify({ minimumTasks: 1, tasks, ...extra }), 'utf8');
	return path;
}

const workDir = mkdtempSync(join(tmpdir(), 'eval-runner-'));

// 1. validate the real task set.
const v = run(['validate', taskSetPath]);
check(
	'validate real task set passes',
	v.status === 0 && v.stdout.includes('PASS task set 18 tasks') && v.stdout.includes('train 15, holdout 3'),
	v.stderr
);

// 2. validate a task set with 12 tasks, one missing outcome.
const badTasks = makeTasks();
badTasks[0] = { id: 'T1', title: 'Task 1', startingCommit: 'abc' };
const badPath = writeTaskSet(workDir, 'bad.json', badTasks);
const v2 = run(['validate', badPath]);
check('validate rejects task without outcome', v2.status === 1 && v2.stderr.includes('task T1 without outcome'), v2.stderr.trim());

// 2b. validate rejects duplicate task ids.
const dupTasks = makeTasks();
dupTasks[1] = { id: 'T1', split: 'train', title: 'Task 2', outcome: 'done', startingCommit: 'abc' };
const dupPath = writeTaskSet(workDir, 'dup.json', dupTasks);
const vDup = run(['validate', dupPath]);
check('validate rejects duplicate task id', vDup.status === 1 && vDup.stderr.includes('duplicate task id T1'), vDup.stderr.trim());

// 2c. validate rejects a task without a split.
const noSplit = makeTasks();
delete noSplit[0]!.split;
const noSplitPath = writeTaskSet(workDir, 'nosplit.json', noSplit);
const vNoSplit = run(['validate', noSplitPath]);
check('validate rejects task without split', vNoSplit.status === 1 && vNoSplit.stderr.includes('task T1 without split'), vNoSplit.stderr.trim());

// 2d. validate rejects a task set with no holdout task.
const noHoldout = makeTasks();
for (const t of noHoldout) t.split = 'train';
const noHoldoutPath = writeTaskSet(workDir, 'noholdout.json', noHoldout);
const vNoHoldout = run(['validate', noHoldoutPath]);
check('validate rejects task set without holdout', vNoHoldout.status === 1 && vNoHoldout.stderr.includes('no holdout task'), vNoHoldout.stderr.trim());

// 2e. validate rejects declared split counts that do not match tasks.
const badCounts = makeTasks();
const badCountsPath = writeTaskSet(workDir, 'badcounts.json', badCounts, { split: { train: 15, holdout: 3 } });
const vBadCounts = run(['validate', badCountsPath]);
check(
	'validate rejects declared split count mismatch',
	vBadCounts.status === 1 && vBadCounts.stderr.includes('declared train split count 15 does not match 11 tasks'),
	vBadCounts.stderr.trim()
);

// 3. plan the real task set.
const planDir = join(workDir, 'plan');
const p = run(['plan', taskSetPath, '--out', planDir]);
check('plan passes', p.status === 0 && p.stdout.includes('PASS plan written'), p.stderr);
function readPlan(path: string): PlanFile | null {
	try {
		return JSON.parse(readFileSync(path, 'utf8')) as PlanFile;
	} catch {
		return null;
	}
}
const plan = readPlan(join(planDir, 'plan.json'));
check('plan has 18 tasks', plan !== null && plan.tasks.length === 18, plan ? String(plan.tasks.length) : 'no plan');
let planOk = plan !== null;
if (plan) {
	for (const t of plan.tasks) {
		const sorted = [...t.modeOrder].sort();
		if (sorted.join(',') !== [...MODES].sort().join(',')) planOk = false;
		if (t.modes.length !== MODES.length) planOk = false;
		if (t.split !== 'train' && t.split !== 'holdout') planOk = false;
		for (const m of t.modes) {
			if (m.taskId !== t.id || !MODES.includes(m.mode)) planOk = false;
		}
	}
}
check('plan mode orders are permutations and every task has a split', planOk);
check(
	'plan carries 3 holdout tasks',
	plan !== null && plan.tasks.filter((t) => t.split === 'holdout').length === 3,
	plan ? String(plan.tasks.filter((t) => t.split === 'holdout').length) : 'no plan'
);

// 4. report with sample records.
const runDir = join(workDir, 'runs');
mkdirSync(runDir, { recursive: true });
function writeRecord(dir: string, taskId: string, mode: string, metrics: Record<string, number | null>): void {
	writeFileSync(join(dir, `${taskId}-${mode}.json`), JSON.stringify({ taskId, mode, metrics }), 'utf8');
}
for (const mode of MODES) {
	writeRecord(runDir, 'T01', mode, {
		taskSuccess: 1,
		userCorrections: 0,
		retries: 0,
		toolCalls: 5,
		turns: 3,
		time: 120,
		tokens: 1000,
		wrongMemoryIncidents: 0,
		recallUsefulness: 1,
		skillToolReuse: 0
	});
}
const r = run(['report', runDir]);
const reportLines = r.stdout.trim().split('\n');
check(
	'report prints metric lines and cost line',
	r.status === 0 &&
		r.stdout.includes('taskSuccess baseline=1/1 shadow=1/1 learn=1/1') &&
		r.stdout.includes('tokens baseline=1/1 shadow=1/1 learn=1/1') &&
		r.stdout.includes('costPerSolvedTask tokens baseline=1000 shadow=1000 learn=1000') &&
		reportLines.length === METRICS.length + 1,
	(r.stdout.split('\n')[0] ?? '')
);

// 4b. report fails cleanly on a record with metrics: null (no TypeError).
writeFileSync(join(runDir, 'T02-baseline.json'), JSON.stringify({ taskId: 'T02', mode: 'baseline', metrics: null }), 'utf8');
const rn = run(['report', runDir]);
check('report rejects null metrics', rn.status === 1 && rn.stderr.includes('has no metrics object'), rn.stderr.trim());

// 4c. report with a split-aware task set.
const splitDir = join(workDir, 'split-runs');
mkdirSync(splitDir, { recursive: true });
writeRecord(splitDir, 'A', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(splitDir, 'A', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(splitDir, 'A', 'learn', { taskSuccess: 1, tokens: 110, wrongMemoryIncidents: 0 });
writeRecord(splitDir, 'B', 'baseline', { taskSuccess: 0, tokens: 200, wrongMemoryIncidents: 0 });
writeRecord(splitDir, 'B', 'shadow', { taskSuccess: 0, tokens: 200, wrongMemoryIncidents: 0 });
writeRecord(splitDir, 'B', 'learn', { taskSuccess: 1, tokens: 300, wrongMemoryIncidents: 0 });
const splitTasks = [
	{ id: 'A', split: 'train', title: 'A', outcome: 'ok', startingCommit: 'abc' },
	{ id: 'B', split: 'holdout', title: 'B', outcome: 'ok', startingCommit: 'abc' }
];
const splitSetPath = writeTaskSet(workDir, 'split-set.json', splitTasks, { setId: 'split-test' });
const rs = run(['report', splitDir, '--task-set', splitSetPath]);
check(
	'report prints per-split metric and cost lines',
	rs.status === 0 &&
		rs.stdout.includes('[train] taskSuccess baseline=1/1 shadow=1/1 learn=1/1') &&
		rs.stdout.includes('[holdout] taskSuccess baseline=1/1 shadow=1/1 learn=1/1') &&
		rs.stdout.includes('[train] costPerSolvedTask tokens baseline=100 shadow=100 learn=110') &&
		rs.stdout.includes('[holdout] costPerSolvedTask tokens baseline=n/a shadow=n/a learn=300'),
	rs.stderr || (rs.stdout.split('\n').find((l) => l.startsWith('[holdout] cost')) ?? '')
);

// 4d. report with a task set rejects a record for an unknown task id.
const unknownDir = join(workDir, 'unknown-runs');
mkdirSync(unknownDir, { recursive: true });
writeRecord(unknownDir, 'ZZ', 'baseline', { taskSuccess: 1, tokens: 10 });
const ru = run(['report', unknownDir, '--task-set', splitSetPath]);
check('report rejects record not in task set', ru.status === 1 && ru.stderr.includes('task ZZ is not in task set'), ru.stderr.trim());

// 5. gate: passing run (all records complete, baseline solves, full token data).
const passDir = join(workDir, 'pass-runs');
mkdirSync(passDir, { recursive: true });
writeRecord(passDir, 'A', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(passDir, 'A', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(passDir, 'A', 'learn', { taskSuccess: 1, tokens: 110, wrongMemoryIncidents: 0 });
writeRecord(passDir, 'B', 'baseline', { taskSuccess: 1, tokens: 200, wrongMemoryIncidents: 0 });
writeRecord(passDir, 'B', 'shadow', { taskSuccess: 1, tokens: 200, wrongMemoryIncidents: 0 });
writeRecord(passDir, 'B', 'learn', { taskSuccess: 1, tokens: 220, wrongMemoryIncidents: 0 });
const gatePass = run(['gate', passDir, '--task-set', splitSetPath]);
check(
	'gate passes when all records are complete and within the cost ratio',
	gatePass.status === 0 &&
		gatePass.stdout.includes('PASS train has complete replay records') &&
		gatePass.stdout.includes('PASS holdout has complete replay records') &&
		gatePass.stdout.includes('PASS train taskSuccess no regression') &&
		gatePass.stdout.includes('PASS holdout costPerSolvedTask within 1.2x baseline') &&
		gatePass.stdout.includes('PASS gate split-test'),
	gatePass.stderr || (gatePass.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ') ?? '')
);

// 5b. gate: success regression on holdout fails.
const regressDir = join(workDir, 'regress-runs');
mkdirSync(regressDir, { recursive: true });
writeRecord(regressDir, 'A', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(regressDir, 'A', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(regressDir, 'A', 'learn', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(regressDir, 'B', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(regressDir, 'B', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(regressDir, 'B', 'learn', { taskSuccess: 0, tokens: 100, wrongMemoryIncidents: 0 });
const gateRegress = run(['gate', regressDir, '--task-set', splitSetPath]);
check(
	'gate fails on holdout success regression',
	gateRegress.status === 1 &&
		gateRegress.stdout.includes('FAIL holdout taskSuccess no regression') &&
		gateRegress.stdout.includes('FAIL gate split-test'),
	gateRegress.stdout.split('\n').slice(-1)[0] ?? ''
);

// 5c. gate: cost over the ratio fails, and --max-cost-ratio overrides it.
const costDir = join(workDir, 'cost-runs');
mkdirSync(costDir, { recursive: true });
writeRecord(costDir, 'A', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(costDir, 'A', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(costDir, 'A', 'learn', { taskSuccess: 1, tokens: 200, wrongMemoryIncidents: 0 });
writeRecord(costDir, 'B', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(costDir, 'B', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(costDir, 'B', 'learn', { taskSuccess: 1, tokens: 200, wrongMemoryIncidents: 0 });
const gateCost = run(['gate', costDir, '--task-set', splitSetPath]);
check(
	'gate fails on cost regression above default ratio',
	gateCost.status === 1 && gateCost.stdout.includes('FAIL train costPerSolvedTask within 1.2x baseline'),
	gateCost.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ')
);
const gateCostLoose = run(['gate', costDir, '--task-set', splitSetPath, '--max-cost-ratio', '2']);
check('gate --max-cost-ratio overrides the limit', gateCostLoose.status === 0 && gateCostLoose.stdout.includes('PASS gate split-test'), gateCostLoose.stderr);

// 5d. gate: wrong-memory incident in learn fails.
const wrongDir = join(workDir, 'wrong-runs');
mkdirSync(wrongDir, { recursive: true });
writeRecord(wrongDir, 'A', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(wrongDir, 'A', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(wrongDir, 'A', 'learn', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 1 });
writeRecord(wrongDir, 'B', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(wrongDir, 'B', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(wrongDir, 'B', 'learn', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
const gateWrong = run(['gate', wrongDir, '--task-set', splitSetPath]);
check(
	'gate fails on wrong-memory incident in learn',
	gateWrong.status === 1 && gateWrong.stdout.includes('FAIL train no wrong-memory incidents in learn'),
	gateWrong.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ')
);

// 5e. gate: missing holdout records fails.
const noHoldoutRuns = join(workDir, 'noholdout-runs');
mkdirSync(noHoldoutRuns, { recursive: true });
writeRecord(noHoldoutRuns, 'A', 'baseline', { taskSuccess: 1, tokens: 100 });
writeRecord(noHoldoutRuns, 'A', 'shadow', { taskSuccess: 1, tokens: 100 });
writeRecord(noHoldoutRuns, 'A', 'learn', { taskSuccess: 1, tokens: 100 });
const gateNoHoldout = run(['gate', noHoldoutRuns, '--task-set', splitSetPath]);
check(
	'gate fails when holdout has no complete records',
	gateNoHoldout.status === 1 &&
		gateNoHoldout.stdout.includes('FAIL holdout has complete replay records'),
	gateNoHoldout.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ')
);

// 5f. gate: a partial split fails even when the recorded subset looks perfect.
const twoTaskSetPath = writeTaskSet(
	workDir,
	'two-task-set.json',
	[
		{ id: 'A', split: 'train', title: 'A', outcome: 'ok', startingCommit: 'abc' },
		{ id: 'C', split: 'train', title: 'C', outcome: 'ok', startingCommit: 'abc' },
		{ id: 'B', split: 'holdout', title: 'B', outcome: 'ok', startingCommit: 'abc' }
	],
	{ setId: 'two-task-test' }
);
const partialDir = join(workDir, 'partial-runs');
mkdirSync(partialDir, { recursive: true });
for (const mode of MODES) {
	writeRecord(partialDir, 'A', mode, { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
	writeRecord(partialDir, 'B', mode, { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
}
const gatePartial = run(['gate', partialDir, '--task-set', twoTaskSetPath]);
check(
	'gate fails on a partial split (1/2 train tasks recorded)',
	gatePartial.status === 1 &&
		gatePartial.stdout.includes('FAIL train has complete replay records') &&
		gatePartial.stdout.includes('1/2 tasks have baseline, shadow and learn records'),
	gatePartial.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ')
);

// 5g. gate: a harness that solves zero tasks fails.
const zeroDir = join(workDir, 'zero-runs');
mkdirSync(zeroDir, { recursive: true });
for (const mode of MODES) {
	writeRecord(zeroDir, 'A', mode, { taskSuccess: 0, tokens: 100, wrongMemoryIncidents: 0 });
	writeRecord(zeroDir, 'B', mode, { taskSuccess: 0, tokens: 100, wrongMemoryIncidents: 0 });
}
const gateZero = run(['gate', zeroDir, '--task-set', splitSetPath]);
check(
	'gate fails when baseline and learn solve zero tasks',
	gateZero.status === 1 &&
		gateZero.stdout.includes('FAIL train baseline solves at least one task') &&
		gateZero.stdout.includes('FAIL holdout baseline solves at least one task'),
	gateZero.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ')
);

// 5h. gate: missing tokens data fails the cost gate (no silent pass).
const noTokensDir = join(workDir, 'notokens-runs');
mkdirSync(noTokensDir, { recursive: true });
for (const mode of MODES) {
	writeRecord(noTokensDir, 'A', mode, { taskSuccess: 1, wrongMemoryIncidents: 0 });
	writeRecord(noTokensDir, 'B', mode, { taskSuccess: 1, wrongMemoryIncidents: 0 });
}
const gateNoTokens = run(['gate', noTokensDir, '--task-set', splitSetPath]);
check(
	'gate fails when tokens are missing',
	gateNoTokens.status === 1 &&
		gateNoTokens.stdout.includes('FAIL train costPerSolvedTask recorded for baseline and learn') &&
		!gateNoTokens.stdout.includes('SKIP'),
	gateNoTokens.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ')
);

// 5i. partial token data does not understate cost and fails the gate.
const partialTokensDir = join(workDir, 'partialtokens-runs');
mkdirSync(partialTokensDir, { recursive: true });
writeRecord(partialTokensDir, 'A', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'A', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'A', 'learn', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'C', 'baseline', { taskSuccess: 1, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'C', 'shadow', { taskSuccess: 1, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'C', 'learn', { taskSuccess: 1, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'B', 'baseline', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'B', 'shadow', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
writeRecord(partialTokensDir, 'B', 'learn', { taskSuccess: 1, tokens: 100, wrongMemoryIncidents: 0 });
const reportPartial = run(['report', partialTokensDir, '--task-set', twoTaskSetPath]);
check(
	'report shows n/a cost when token data is partial',
	reportPartial.status === 0 &&
		reportPartial.stdout.includes('[train] costPerSolvedTask tokens baseline=n/a shadow=n/a learn=n/a') &&
		reportPartial.stdout.includes('[holdout] costPerSolvedTask tokens baseline=100 shadow=100 learn=100'),
	reportPartial.stderr || (reportPartial.stdout.split('\n').find((l) => l.startsWith('[train] cost')) ?? '')
);
const gatePartialTokens = run(['gate', partialTokensDir, '--task-set', twoTaskSetPath]);
check(
	'gate fails when token data is partial (does not understate cost)',
	gatePartialTokens.status === 1 &&
		gatePartialTokens.stdout.includes('FAIL train costPerSolvedTask recorded for baseline and learn'),
	gatePartialTokens.stdout.split('\n').filter((l) => l.startsWith('FAIL')).join(' | ')
);

if (failed) {
	console.log('SOME CHECKS FAILED');
	process.exit(1);
}
console.log('ALL CHECKS PASSED');
