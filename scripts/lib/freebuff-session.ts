// Read-only helpers for locating a freebuff chat session and extracting its final answer.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

type JsonRecord = Record<string, unknown>;

export type FreebuffSessionBaseline = {
	sessionDir: string;
	aiMessageIds: Set<string>;
};

export type FreebuffTurnResult =
	| { status: 'pending' }
	| { status: 'empty'; messageId: string }
	| { status: 'no-reply'; messageId: string }
	| { status: 'error'; messageId: string }
	| { status: 'answer'; messageId: string; text: string };

export const NO_REPLY_MARKER = '[no-reply]';

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projectsRoot(): string {
	return process.env.FREEBUFF_PROJECTS_DIR ?? join(homedir(), '.config', 'manicode', 'projects');
}

function readSessionMessages(sessionDir: string): JsonRecord[] | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(sessionDir, 'chat-messages.json'), 'utf8'));
		if (!Array.isArray(parsed)) return null;
		return parsed.filter((entry): entry is JsonRecord => isRecord(entry));
	} catch {
		// The session file can be missing or mid-write; the next poll retries.
		return null;
	}
}

export function findFreebuffChatDir(agentName: string, cwd?: string | null): string | null {
	const candidates = [cwd ? basename(cwd) : null, agentName].filter(
		(project): project is string => Boolean(project)
	);
	let best: { dir: string; mtimeMs: number } | null = null;
	for (const project of new Set(candidates)) {
		const chatsDir = join(projectsRoot(), project, 'chats');
		let entries;
		try {
			entries = readdirSync(chatsDir, { withFileTypes: true });
		} catch {
			// No chats directory for this project candidate.
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const sessionDir = join(chatsDir, entry.name);
			let mtimeMs: number;
			try {
				mtimeMs = statSync(join(sessionDir, 'chat-messages.json')).mtimeMs;
			} catch {
				// Session directories without a transcript are not usable.
				continue;
			}
			if (!best || mtimeMs > best.mtimeMs) best = { dir: sessionDir, mtimeMs };
		}
	}
	return best?.dir ?? null;
}

function aiMessageIds(sessionDir: string): Set<string> {
	const messages = readSessionMessages(sessionDir) ?? [];
	const ids = new Set<string>();
	for (const message of messages) {
		if (message.variant === 'ai' && typeof message.id === 'string') ids.add(message.id);
	}
	return ids;
}

export function snapshotFreebuffSession(
	agentName: string,
	cwd?: string | null
): FreebuffSessionBaseline | null {
	const sessionDir = findFreebuffChatDir(agentName, cwd);
	if (!sessionDir) return null;
	return { sessionDir, aiMessageIds: aiMessageIds(sessionDir) };
}

function finalAnswerText(message: JsonRecord): string {
	const blocks = Array.isArray(message.blocks) ? message.blocks : [];
	let lastToolIndex = -1;
	for (let index = blocks.length - 1; index >= 0; index -= 1) {
		const block = blocks[index];
		if (isRecord(block) && block.type === 'tool') {
			lastToolIndex = index;
			break;
		}
	}
	const parts: string[] = [];
	for (const block of blocks.slice(lastToolIndex + 1)) {
		if (
			isRecord(block) &&
			block.type === 'text' &&
			block.textType === 'text' &&
			typeof block.content === 'string'
		) {
			const text = block.content.trim();
			if (text) parts.push(text);
		}
	}
	const fromBlocks = parts.join('\n').trim();
	if (fromBlocks) return fromBlocks;
	if (lastToolIndex === -1 && typeof message.content === 'string') return message.content.trim();
	return '';
}

export function readFreebuffTurnResult(
	agentName: string,
	cwd: string | null | undefined,
	baseline: FreebuffSessionBaseline
): FreebuffTurnResult {
	const sessionDir = findFreebuffChatDir(agentName, cwd) ?? baseline.sessionDir;
	const messages = readSessionMessages(sessionDir);
	if (!messages) return { status: 'pending' };
	let latest: JsonRecord | null = null;
	for (const message of messages) {
		if (message.variant !== 'ai' || typeof message.id !== 'string') continue;
		if (baseline.aiMessageIds.has(message.id)) continue;
		// Streaming transcripts can contain an AI entry before isComplete is written.
		if (message.isComplete !== true) continue;
		latest = message;
	}
	if (!latest || typeof latest.id !== 'string') return { status: 'pending' };
	if (latest.userError) return { status: 'error', messageId: latest.id };
	const text = finalAnswerText(latest);
	if (!text) return { status: 'empty', messageId: latest.id };
	const lastLine = text
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1);
	if (lastLine && /(^|\s)\[no-reply\]\s*$/i.test(lastLine)) {
		return { status: 'no-reply', messageId: latest.id };
	}
	return { status: 'answer', messageId: latest.id, text };
}
