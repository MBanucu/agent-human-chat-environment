#!/usr/bin/env node
// Offline checks for the WP10 replay executor. The fake `hermes` executable
// stands in for the model so these tests never read live credentials or call a
// model.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = process.cwd();
const executor = join(root, 'scripts', 'eval-replay.ts');
const workDir = mkdtempSync(join(tmpdir(), 'eval-replay-'));

function git(args: string[], cwd: string): string {
	return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function runExecutor(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
	try {
		const stdout = execFileSync('node', [executor, ...args], { cwd, env, encoding: 'utf8' });
		return { status: 0, stdout, stderr: '' };
	} catch (error) {
		const failure = error as { status?: number; stdout?: string; stderr?: string };
		return { status: failure.status ?? null, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' };
	}
}

// Scratch git repository at the task's starting commit.
const repo = join(workDir, 'repo');
mkdirSync(repo);
git(['init', '--quiet'], repo);
git(['config', 'user.email', 'eval-test@example.invalid'], repo);
git(['config', 'user.name', 'Eval Test'], repo);
writeFileSync(join(repo, 'README.md'), '# fixture\n');
git(['add', 'README.md'], repo);
git(['commit', '--quiet', '-m', 'fixture starting commit'], repo);
const commit = git(['rev-parse', 'HEAD'], repo).trim();

// Fake agent: writes a valid H01 runbook, usage and an optional MEMORY line,
// and logs the mode's cwd and injected harness block.
const binDir = join(workDir, 'bin');
mkdirSync(binDir);
const fakeHermes = join(binDir, 'hermes');
writeFileSync(
	fakeHermes,
	`#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const usageIndex = args.indexOf('--usage-file');
if (usageIndex === -1) process.exit(3);
const usagePath = args[usageIndex + 1];
const agentsPath = join(process.cwd(), '.AGENTS.md');
const agents = existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : null;
appendFileSync(process.env.FAKE_HERMES_LOG, JSON.stringify({ cwd: process.cwd(), agents }) + '\\n');
writeFileSync(usagePath, JSON.stringify({ completed: true, total_tokens: 1234, input_tokens: 1000, output_tokens: 234 }));
mkdirSync(join(process.cwd(), 'docs', 'eval', 'agent-harness'), { recursive: true });
writeFileSync(
  join(process.cwd(), 'docs', 'eval', 'agent-harness', 'runner-runbook.md'),
  [
    '# Eval runner runbook',
    'Use the runner for validate, plan and report.',
    'node scripts/eval-runner.ts validate docs/eval/agent-harness/task-set-v1.json',
    'node scripts/eval-runner.ts plan docs/eval/agent-harness/task-set-v1.json --out plan.json',
    'node scripts/eval-runner.ts report runs --task-set docs/eval/agent-harness/task-set-v1.json',
    'Always use a scratch copy and never touch the live database or service.',
    ''
  ].join('\\n')
);
console.log('Completed.\\nMEMORY: global | rule | 0.9 | Keep replay checks objective. | source: replay-test');
`,
	'utf8'
);
chmodSync(fakeHermes, 0o755);

const taskSetPath = join(workDir, 'task-set.json');
writeFileSync(
	taskSetPath,
	JSON.stringify({
		setId: 'replay-test',
		tasks: [
			{
				id: 'H01',
				split: 'holdout',
				title: 'Fixture docs task',
				startingCommit: commit,
				replayPrompt: 'Write the fixture runbook.'
			},
			{
				id: 'H02',
				split: 'holdout',
				title: 'Unselected task',
				startingCommit: commit,
				replayPrompt: 'This task must not run in single-task mode.'
			}
		]
	}),
	'utf8'
);
const planPath = join(workDir, 'plan.json');
writeFileSync(
	planPath,
	JSON.stringify({
		setId: 'replay-test',
		tasks: [
			{ id: 'H01', modeOrder: ['shadow', 'learn', 'baseline'] },
			{ id: 'H02', modeOrder: ['learn', 'baseline', 'shadow'] }
		]
	}),
	'utf8'
);
const memoryPath = join(workDir, 'memory.json');
writeFileSync(
	memoryPath,
	JSON.stringify({
		entries: [
			{
				scope: 'global',
				kind: 'rule',
				confidence: 0.9,
				text: 'Fixture memory for the learn mode.',
				source: 'replay-test',
				active: true
			}
		]
	}),
	'utf8'
);

const runsDir = join(workDir, 'runs');
const replayWorkDir = join(workDir, 'work');
const isolatedLiveHome = join(workDir, 'isolated-live-home');
mkdirSync(isolatedLiveHome);
const invocationLog = join(workDir, 'invocations.jsonl');
const env: NodeJS.ProcessEnv = {
	...process.env,
	PATH: `${binDir}:${process.env.PATH ?? ''}`,
	HERMES_HOME: isolatedLiveHome,
	FAKE_HERMES_LOG: invocationLog
};
const result = runExecutor(
	[
		'--task-set',
		taskSetPath,
		'--runs-dir',
		runsDir,
		'--work-dir',
		replayWorkDir,
		'--tasks',
		'H01',
		'--plan',
		planPath,
		'--memory-file',
		memoryPath,
		'--timeout-ms',
		'30000'
	],
	repo,
	env
);
check('single-task run exits 0', result.status === 0, result.stderr.trim());
check(
	'stdout reports each planned mode',
	['shadow', 'learn', 'baseline'].every((mode) => result.stdout.includes(`H01 ${mode}: taskSuccess=1 tokens=1234`)),
	result.stdout.trim().split('\n').join(' | ')
);

const invocations = existsSync(invocationLog)
	? readFileSync(invocationLog, 'utf8')
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as { cwd: string; agents: string | null })
	: [];
check(
	'plan mode order is used when --modes is omitted',
	invocations.length === 3 &&
		invocations[0]!.cwd.endsWith(join('H01', 'shadow', 'repo')) &&
		invocations[1]!.cwd.endsWith(join('H01', 'learn', 'repo')) &&
		invocations[2]!.cwd.endsWith(join('H01', 'baseline', 'repo')),
	invocations.map((item) => item.cwd).join(' | ')
);
check(
	'baseline receives no harness block',
	invocations[2]?.agents === null,
	invocations[2]?.agents === null ? '' : 'unexpected harness block'
);
check(
	'shadow receives the protocol without recalled memory',
	(invocations[0]?.agents ?? '').includes('Evaluation harness protocol') &&
		!(invocations[0]?.agents ?? '').includes('freebuff-memory:memory:begin'),
	(invocations[0]?.agents ?? '').includes('Evaluation harness protocol') ? '' : 'missing protocol block'
);
check(
	'learn receives protocol and fixture memory',
	(invocations[1]?.agents ?? '').includes('Evaluation harness protocol') &&
		(invocations[1]?.agents ?? '').includes('Fixture memory for the learn mode.'),
	(invocations[1]?.agents ?? '').includes('Fixture memory for the learn mode.') ? '' : 'missing fixture memory'
);

for (const mode of ['baseline', 'shadow', 'learn']) {
	const recordPath = join(runsDir, `H01-${mode}.json`);
	const record = existsSync(recordPath)
		? (JSON.parse(readFileSync(recordPath, 'utf8')) as {
				metrics: { taskSuccess: number; tokens?: number };
				provenance: { startingCommit: string; exitCode: number; capturedMemoryLines: string[] };
			})
		: null;
	check(
		`${mode} writes a passing record with tokens and startingCommit`,
		record?.metrics.taskSuccess === 1 &&
			record.metrics.tokens === 1234 &&
			record.provenance.startingCommit === commit &&
			record.provenance.exitCode === 0 &&
			record.provenance.capturedMemoryLines.length === 1,
		record ? `taskSuccess=${record.metrics.taskSuccess} tokens=${record.metrics.tokens ?? 'missing'}` : 'missing record'
	);
}
check(
	'shadow candidates are extracted from the agent output',
	(existsSync(join(replayWorkDir, 'H01', 'shadow', 'shadow-candidates.json'))
		? JSON.parse(readFileSync(join(replayWorkDir, 'H01', 'shadow', 'shadow-candidates.json'), 'utf8'))
		: []
	).length === 1
);
check(
	'single-task mode leaves unselected tasks untouched',
	!existsSync(join(runsDir, 'H02-baseline.json')) &&
		!existsSync(join(runsDir, 'H02-shadow.json')) &&
		!existsSync(join(runsDir, 'H02-learn.json'))
);
check(
	'record was written into the requested runs directory without temp files',
	existsSync(runsDir) &&
		readdirSync(runsDir).sort().join(',') === 'H01-baseline.json,H01-learn.json,H01-shadow.json',
	existsSync(runsDir) ? readdirSync(runsDir).sort().join(',') : 'missing runs directory'
);

if (failed) {
	console.log(`SOME CHECKS FAILED (kept ${workDir})`);
	process.exit(1);
}
rmSync(workDir, { recursive: true, force: true });
console.log('ALL CHECKS PASSED');
