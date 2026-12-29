// Tool broker and outcome signals for the learning harness (WP4).
// Every script or MCP call runs through runToolCall so the harness gets an
// objective record: exit code, duration, bounded and scrubbed output, linked
// to the episode that started the task. Recording is shadow-only: a logging
// failure never changes the exit code of the wrapped command.
// See docs/tool-broker.md for the event contract.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_MAX_OUTPUT_CHARS = 2000;
export const DEFAULT_TIMEOUT_MS = 120000;
export const REDACTED = '[REDACTED]';

const SECRET_ENV_NAME = /(TOKEN|SECRET|API_KEY|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)/i;
const MIN_SECRET_VALUE_LENGTH = 6;

// Patterns catch secrets that are not visible as environment values, such as
// bearer headers, provider tokens and credentials embedded in URLs.
const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
	[/(x-access-token:)\s*[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`],
	[/(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{10,})/g, REDACTED],
	[
		/(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*=)[^\s'"]+/g,
		`$1${REDACTED}`
	],
	[/([?&](?:token|access_token|key|api_key|secret|password)=)[^&\s]+/gi, `$1${REDACTED}`],
	[/(\/\/[^:/@\s]+:)[^@\s/]+@/g, `$1${REDACTED}@`]
];

export type ToolEventBase = {
	id: string;
	ts: string;
	callId: string;
	episodeId: string | null;
	agent: string | null;
	tool: string;
	check: boolean;
};

export type ToolCallEvent = ToolEventBase & {
	type: 'tool_call';
	command: string;
	args: string[];
	cwd: string | null;
	timeoutMs: number;
};

export type ToolResultEvent = ToolEventBase & {
	type: 'tool_result';
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	durationMs: number;
	ok: boolean;
	error: string | null;
	stdout: string;
	stderr: string;
};

export type ToolEvent = ToolCallEvent | ToolResultEvent;

export type RunToolOptions = {
	tool: string;
	command: string;
	args?: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	episodeId?: string | null;
	agent?: string | null;
	check?: boolean;
	eventLog?: string;
	maxOutputChars?: number;
	extraSecrets?: string[];
};

export type ToolCallResult = {
	callId: string;
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	durationMs: number;
	ok: boolean;
	stdout: string;
	stderr: string;
	events: ToolEvent[];
	logError: string | null;
};

// Stable episode id shared by the bridge episode record and tool events, so a
// failed check can be matched to the episode that ran it.
export function episodeIdFor(agent: string, promptMessageId: number): string {
	const slug = agent
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return `ep-${slug || 'agent'}-m${promptMessageId}`;
}

export function defaultEventLogPath(): string {
	return (
		process.env.HARNESS_EVENT_LOG?.trim() ||
		join(homedir(), '.local', 'share', 'agent-human-chat-environment', 'events.jsonl')
	);
}

// Values of secret-looking environment variables, longest first so a short
// value does not leave a partial secret behind.
export function secretValuesFromEnv(env: NodeJS.ProcessEnv): string[] {
	const values = new Set<string>();
	for (const [name, value] of Object.entries(env)) {
		if (!value || value.length < MIN_SECRET_VALUE_LENGTH) continue;
		if (SECRET_ENV_NAME.test(name)) values.add(value);
	}
	return [...values].sort((a, b) => b.length - a.length);
}

export function redactText(text: string, secretValues: Iterable<string> = []): string {
	let out = text;
	for (const secret of secretValues) {
		if (secret) out = out.split(secret).join(REDACTED);
	}
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

// Bound stored output. Keep most of the head and the tail, because errors
// usually sit at the end of stderr.
export function summarizeOutput(text: string, maxChars = DEFAULT_MAX_OUTPUT_CHARS): string {
	if (maxChars < 1 || text.length <= maxChars) return text;
	const omitted = text.length - maxChars;
	const marker = `…[${omitted} chars omitted]`;
	const keep = maxChars - marker.length;
	if (keep < 2) return text.slice(0, maxChars);
	const head = Math.ceil(keep * 0.6);
	const tail = keep - head;
	return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

export function appendToolEvents(events: ToolEvent[], eventLog: string): string | null {
	try {
		mkdirSync(dirname(eventLog), { recursive: true, mode: 0o700 });
		const lines = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
		appendFileSync(eventLog, lines, { mode: 0o600 });
		return null;
	} catch (error: unknown) {
		return error instanceof Error ? error.message : String(error);
	}
}

export function runToolCall(options: RunToolOptions): ToolCallResult {
	const callId = randomUUID();
	const env = options.env ?? process.env;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
	const secrets = [...secretValuesFromEnv(env), ...(options.extraSecrets ?? [])]
		.filter((value) => value.length > 0)
		.sort((a, b) => b.length - a.length);
	const args = options.args ?? [];
	const base: ToolEventBase = {
		id: randomUUID(),
		ts: new Date().toISOString(),
		callId,
		episodeId: options.episodeId ?? null,
		agent: options.agent ?? null,
		tool: options.tool,
		check: options.check === true
	};
	const callEvent: ToolCallEvent = {
		...base,
		type: 'tool_call',
		command: redactText(options.command, secrets),
		args: args.map((arg) => redactText(arg, secrets)),
		cwd: options.cwd ?? null,
		timeoutMs
	};

	const started = process.hrtime.bigint();
	let status: number | null = null;
	let signal: string | null = null;
	let stdout = '';
	let stderr = '';
	let errorMessage: string | null = null;
	let timedOut = false;
	try {
		const result = spawnSync(options.command, args, {
			cwd: options.cwd,
			env,
			encoding: 'utf8',
			timeout: timeoutMs,
			maxBuffer: 16 * 1024 * 1024,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		status = result.status;
		signal = result.signal;
		stdout = result.stdout ?? '';
		stderr = result.stderr ?? '';
		if (result.error) {
			const code = (result.error as NodeJS.ErrnoException).code;
			timedOut = code === 'ETIMEDOUT';
			errorMessage = redactText(result.error.message, secrets);
		}
	} catch (error: unknown) {
		errorMessage = redactText(error instanceof Error ? error.message : String(error), secrets);
	}
	const durationMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
	const exitCode = status;
	const ok = exitCode === 0;

	const resultEvent: ToolResultEvent = {
		...base,
		id: randomUUID(),
		ts: new Date().toISOString(),
		type: 'tool_result',
		exitCode,
		signal,
		timedOut,
		durationMs,
		ok,
		error: errorMessage,
		stdout: summarizeOutput(redactText(stdout, secrets), maxChars),
		stderr: summarizeOutput(redactText(stderr, secrets), maxChars)
	};

	const events: ToolEvent[] = [callEvent, resultEvent];
	const logError = appendToolEvents(events, options.eventLog ?? defaultEventLogPath());
	return {
		callId,
		exitCode,
		signal,
		timedOut,
		durationMs,
		ok,
		stdout,
		stderr,
		events,
		logError
	};
}
