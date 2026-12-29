#!/usr/bin/env node
// Offline checks for the tool broker and outcome signals (WP4).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	episodeIdFor,
	redactText,
	runToolCall,
	summarizeOutput,
	type ToolCallEvent,
	type ToolEvent,
	type ToolResultEvent
} from './lib/tool-broker.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const root = mkdtempSync(join(tmpdir(), 'tool-broker-test-'));
const node = process.execPath;

function readEvents(path: string): ToolEvent[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, 'utf8')
		.split('\n')
		.filter((line) => line.trim() !== '')
		.map((line) => JSON.parse(line) as ToolEvent);
}

try {
	// Episode ids are stable and shared by the bridge and the broker.
	const episodeId = episodeIdFor('Freebuff 26', 2994);
	check('episode id from agent and prompt message id', episodeId === 'ep-freebuff-26-m2994', episodeId);
	check('episode id is deterministic', episodeIdFor('freebuff-26', 2994) === episodeId);

	// 1. A successful call logs tool_call and tool_result with exit code and duration.
	const okLog = join(root, 'ok.jsonl');
	const okResult = runToolCall({
		tool: 'demo',
		command: node,
		args: ['-e', 'console.log("hello out"); console.error("hello err");'],
		episodeId,
		agent: 'freebuff-26',
		eventLog: okLog,
		env: process.env
	});
	const okEvents = readEvents(okLog);
	const okCall = okEvents.find((event): event is ToolCallEvent => event.type === 'tool_call');
	const okDone = okEvents.find((event): event is ToolResultEvent => event.type === 'tool_result');
	check(
		'success call logs call then result for the same call',
		okEvents.length === 2 &&
			okCall !== undefined &&
			okDone !== undefined &&
			okCall.callId === okDone.callId &&
			okCall.episodeId === episodeId &&
			okCall.agent === 'freebuff-26' &&
			okCall.tool === 'demo' &&
			okCall.check === false
	);
	check(
		'success result has exit code 0, duration and bounded output',
		okDone !== undefined &&
			okDone.exitCode === 0 &&
			okDone.ok === true &&
			typeof okDone.durationMs === 'number' &&
			okDone.durationMs >= 0 &&
			okDone.stdout.includes('hello out') &&
			okDone.stderr.includes('hello err'),
		JSON.stringify(okDone)
	);
	check('wrapped command output is returned unchanged', okResult.stdout === 'hello out\n' && okResult.stderr === 'hello err\n');
	check('event log file is private', (statSync(okLog).mode & 0o077) === 0, statSync(okLog).mode.toString(8));

	// 2. A failed check is linked to the episode, with its exit code.
	const failLog = join(root, 'fail.jsonl');
	const failResult = runToolCall({
		tool: 'npm-test',
		command: node,
		args: ['-e', 'console.error("boom"); process.exit(3);'],
		episodeId,
		agent: 'freebuff-26',
		check: true,
		eventLog: failLog
	});
	const failDone = readEvents(failLog).find(
		(event): event is ToolResultEvent => event.type === 'tool_result'
	);
	check(
		'failed check keeps its exit code and links to the episode',
		failDone !== undefined &&
			failDone.check === true &&
			failDone.ok === false &&
			failDone.exitCode === 3 &&
			failDone.episodeId === episodeId &&
			failDone.stderr.includes('boom') &&
			failResult.exitCode === 3,
		JSON.stringify(failDone)
	);

	// 3. Secrets never reach the log, in args, output or environment values.
	const secretLog = join(root, 'secret.jsonl');
	const githubToken = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
	const apiKeyValue = 'very-secret-api-value-42';
	const secretEnv: NodeJS.ProcessEnv = {
		...process.env,
		GITHUB_TOKEN: githubToken,
		DEMO_API_KEY: apiKeyValue
	};
	const secretResult = runToolCall({
		tool: 'curl-demo',
		command: node,
		args: [
			'-e',
			'console.log(process.env.GITHUB_TOKEN); console.error("Authorization: Bearer abcdef1234567890"); console.log("https://user:pass123@example.test/x?token=qwertyuiop"); console.log("github_pat_11ABCDEFG0123456789"); console.error("DEMO_API_KEY=s3cr3tvalue"); console.log(process.argv.slice(1).join(" "));',
			`Authorization: Bearer ${githubToken}`
		],
		env: secretEnv,
		eventLog: secretLog
	});
	const secretRaw = readFileSync(secretLog, 'utf8');
	check('secret demo command ran and echoed the secrets', secretResult.exitCode === 0);
	check(
		'secret values and token patterns are redacted from the event log',
		!secretRaw.includes(githubToken) &&
			!secretRaw.includes(apiKeyValue) &&
			!secretRaw.includes('abcdef1234567890') &&
			!secretRaw.includes('pass123') &&
			!secretRaw.includes('qwertyuiop') &&
			!secretRaw.includes('github_pat_11ABCDEFG0123456789') &&
			!secretRaw.includes('s3cr3tvalue') &&
			secretRaw.includes('[REDACTED]'),
		secretRaw
	);
	check(
		'direct redaction keeps non-secret text',
		redactText('plain text Bearer zzzzzzzzzz') === 'plain text Bearer [REDACTED]'
	);

	// 4. A timeout is recorded as a failed call.
	const timeoutLog = join(root, 'timeout.jsonl');
	const timeoutResult = runToolCall({
		tool: 'slow',
		command: node,
		args: ['-e', 'setTimeout(() => {}, 2000)'],
		timeoutMs: 150,
		eventLog: timeoutLog,
		env: process.env
	});
	const timeoutDone = readEvents(timeoutLog).find(
		(event): event is ToolResultEvent => event.type === 'tool_result'
	);
	check(
		'timed out call is recorded as not ok',
		timeoutResult.timedOut === true &&
			timeoutDone !== undefined &&
			timeoutDone.timedOut === true &&
			timeoutDone.ok === false &&
			timeoutDone.exitCode === null,
		JSON.stringify(timeoutDone)
	);

	// 5. Output is bounded before it is stored.
	const bigLog = join(root, 'big.jsonl');
	runToolCall({
		tool: 'big',
		command: node,
		args: ['-e', 'console.log("x".repeat(5000)); console.log("the-tail-marker")'],
		maxOutputChars: 200,
		eventLog: bigLog,
		env: process.env
	});
	const bigDone = readEvents(bigLog).find(
		(event): event is ToolResultEvent => event.type === 'tool_result'
	);
	check(
		'large output is truncated with a marker',
		bigDone !== undefined &&
			bigDone.stdout.length <= 200 &&
			bigDone.stdout.includes('chars omitted') &&
			bigDone.stdout.includes('the-tail-marker'),
		bigDone?.stdout
	);
	check('summarizeOutput leaves short text unchanged', summarizeOutput('short', 200) === 'short');

	// 6. A logging failure is reported but never changes the command exit code.
	const logErrorResult = runToolCall({
		tool: 'log-fail',
		command: node,
		args: ['-e', 'process.exit(0)'],
		eventLog: root,
		env: process.env
	});
	check(
		'event log failure is reported and does not change exit code',
		logErrorResult.ok === true && logErrorResult.exitCode === 0 && logErrorResult.logError !== null,
		String(logErrorResult.logError)
	);

	// 7. The CLI passes the exit code through and links a failed check to the episode.
	const cliLog = join(root, 'cli.jsonl');
	const cli = spawnSync(
		node,
		[
			'scripts/tool-broker.ts',
			'--tool',
			'cli-check',
			'--agent',
			'freebuff-26',
			'--episode',
			episodeId,
			'--check',
			'--event-log',
			cliLog,
			'--',
			node,
			'-e',
			'console.log("cli-out"); process.exit(4);'
		],
		{ encoding: 'utf8' }
	);
	const cliEvents = readEvents(cliLog);
	const cliCall = cliEvents.find((event): event is ToolCallEvent => event.type === 'tool_call');
	const cliDone = cliEvents.find((event): event is ToolResultEvent => event.type === 'tool_result');
	check(
		'CLI passes through output and failed check exit code',
		cli.status === 4 && cli.stdout === 'cli-out\n',
		`status=${cli.status} stderr=${cli.stderr}`
	);
	check(
		'CLI events carry tool, agent, check and episode link',
		cliCall !== undefined &&
			cliDone !== undefined &&
			cliCall.tool === 'cli-check' &&
			cliCall.check === true &&
			cliDone.episodeId === episodeId &&
			cliDone.exitCode === 4 &&
			cliDone.ok === false,
		JSON.stringify(cliEvents)
	);
	const cliOk = spawnSync(
		node,
		['scripts/tool-broker.ts', '--event-log', join(root, 'cli-ok.jsonl'), '--', node, '-e', 'process.exit(0)'],
		{ encoding: 'utf8' }
	);
	check('CLI returns 0 for a passing command', cliOk.status === 0, `status=${cliOk.status}`);
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failed) {
	console.error('tool-broker test: FAILED');
	process.exit(1);
}
console.log('tool-broker test: all checks passed');
