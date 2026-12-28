// Read-only helpers for locating a freebuff chat session and extracting its intermediate and final answer text.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

type JsonRecord = Record<string, unknown>;
type ReplyTextBlock = JsonRecord & { content: string };

export type FreebuffSessionBaseline = {
	sessionDir: string | null;
	aiMessageIds: Set<string>;
	postedTextBlocks: Set<string>;
};

export type FreebuffIntermediateMessage = {
	messageId: string;
	blockKey: string;
	text: string;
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

function isReplyTextBlock(block: unknown): block is ReplyTextBlock {
	return (
		isRecord(block) &&
		block.type === 'text' &&
		block.textType === 'text' &&
		typeof block.content === 'string'
	);
}

function lastToolBlockIndex(blocks: unknown[]): number {
	for (let index = blocks.length - 1; index >= 0; index -= 1) {
		const block = blocks[index];
		if (isRecord(block) && block.type === 'tool') return index;
	}
	return -1;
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
): FreebuffSessionBaseline {
	const sessionDir = findFreebuffChatDir(agentName, cwd);
	return {
		sessionDir,
		aiMessageIds: sessionDir ? aiMessageIds(sessionDir) : new Set<string>(),
		postedTextBlocks: new Set<string>()
	};
}

export type FreebuffPromptBaseline = {
	sessionDir: string | null;
	matchCount: number;
};

function promptMatchCount(messages: JsonRecord[], promptHeader: string): number {
	let count = 0;
	for (const message of messages) {
		if (message.variant !== 'user') continue;
		const texts: string[] = [];
		if (typeof message.content === 'string' && message.content) texts.push(message.content);
		if (Array.isArray(message.textAttachments)) {
			for (const attachment of message.textAttachments) {
				if (isRecord(attachment) && typeof attachment.content === 'string') {
					texts.push(attachment.content);
				}
			}
		}
		for (const text of texts) {
			const lines = text.split(/\r?\n/);
			if (lines.some((line) => line.trim() === promptHeader)) count += 1;
		}
	}
	return count;
}

/**
 * True when the agent's latest Freebuff transcript ends in an unfinished turn:
 * the newest user or assistant entry is a prompt with no assistant answer yet,
 * or an assistant entry without isComplete. The bridge uses this to tell a
 * task boundary from a message injected mid-turn.
 */
export function freebuffTurnInProgress(agentName: string): boolean {
	const sessionDir = findFreebuffChatDir(agentName, null);
	if (!sessionDir) return false;
	const messages = readSessionMessages(sessionDir);
	if (!messages) return false;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message) continue;
		if (message.variant === 'user') return true;
		if (message.variant === 'ai') return message.isComplete !== true;
	}
	return false;
}

/**
 * Capture the transcript state at acceptance time: the latest session
 * directory and how many matching prompt headers it already contains. Room
 * clear resets message ids, so an old transcript can contain the same
 * `#<id> / @<user>` header as the new prompt. Confirmation must require a new
 * occurrence over this baseline, not any occurrence in the latest transcript.
 */
export function snapshotFreebuffPrompt(
	agentName: string,
	promptHeader: string
): FreebuffPromptBaseline {
	const sessionDir = findFreebuffChatDir(agentName, null);
	if (!sessionDir) return { sessionDir: null, matchCount: 0 };
	const messages = readSessionMessages(sessionDir) ?? [];
	return { sessionDir, matchCount: promptMatchCount(messages, promptHeader) };
}

/**
 * True when the agent's latest Freebuff transcript has a user message whose
 * first line is exactly `promptHeader` (for example `#90 / @freebuff-22`).
 * The transcript only records a user message once Freebuff accepted the
 * prompt into a turn, so this is delivery evidence and not just a herdr
 * command exit code.
 */
export function hasFreebuffPrompt(agentName: string, promptHeader: string): boolean {
	const sessionDir = findFreebuffChatDir(agentName, null);
	if (!sessionDir) return false;
	const messages = readSessionMessages(sessionDir);
	if (!messages) return false;
	return promptMatchCount(messages, promptHeader) > 0;
}

/**
 * True when a new occurrence of `promptHeader` appeared after the baseline was
 * captured: either the same session directory has more matches than before,
 * or a newly created session directory contains the header. A header that
 * already existed in the baseline session directory does not confirm delivery.
 */
export function hasNewFreebuffPrompt(
	agentName: string,
	promptHeader: string,
	baseline: FreebuffPromptBaseline
): boolean {
	const sessionDir = findFreebuffChatDir(agentName, null);
	if (!sessionDir) return false;
	const messages = readSessionMessages(sessionDir);
	if (!messages) return false;
	const matches = promptMatchCount(messages, promptHeader);
	if (sessionDir !== baseline.sessionDir) return matches > 0;
	return matches > baseline.matchCount;
}

function isNoReplyOnlyText(text: string): boolean {
	return /^(?:\s*\[no-reply\]\s*)+$/i.test(text);
}

function stripTrailingNoReplyMarkers(text: string): string {
	return text.replace(/(?:\s*\[no-reply\]\s*)+$/i, '').trim();
}

function replyTextBlocks(message: JsonRecord): string[] {
	const blocks = Array.isArray(message.blocks) ? message.blocks : [];
	const lastToolIndex = lastToolBlockIndex(blocks);
	const parts: string[] = [];
	for (const block of blocks.slice(lastToolIndex + 1)) {
		if (!isReplyTextBlock(block)) continue;
		const text = block.content.trim();
		if (text) parts.push(text);
	}
	return parts;
}

function finalAnswerText(message: JsonRecord): string {
	const blocks = Array.isArray(message.blocks) ? message.blocks : [];
	const lastToolIndex = lastToolBlockIndex(blocks);
	const parts = replyTextBlocks(message);
	// [no-reply] only suppresses a turn when it is the entire final answer.
	// Strip trailing marker blocks and trailing markers left on a real answer.
	while (parts.length > 0) {
		const cleaned = stripTrailingNoReplyMarkers(parts[parts.length - 1] ?? '');
		if (cleaned) {
			parts[parts.length - 1] = cleaned;
			break;
		}
		parts.pop();
	}
	const fromBlocks = parts.join('\n').trim();
	if (fromBlocks) return fromBlocks;
	if (lastToolIndex === -1 && typeof message.content === 'string') {
		return stripTrailingNoReplyMarkers(message.content);
	}
	return '';
}

function firstNewAiMessage(
	messages: JsonRecord[],
	baseline: FreebuffSessionBaseline
): JsonRecord | null {
	for (const message of messages) {
		if (message.variant !== 'ai' || typeof message.id !== 'string') continue;
		if (baseline.aiMessageIds.has(message.id)) continue;
		return message;
	}
	return null;
}

export function readFreebuffIntermediateMessages(
	agentName: string,
	cwd: string | null | undefined,
	baseline: FreebuffSessionBaseline
): FreebuffIntermediateMessage[] {
	const sessionDir = findFreebuffChatDir(agentName, cwd) ?? baseline.sessionDir;
	if (!sessionDir) return [];
	const messages = readSessionMessages(sessionDir);
	if (!messages) return [];
	const message = firstNewAiMessage(messages, baseline);
	if (!message || typeof message.id !== 'string') return [];
	const blocks = Array.isArray(message.blocks) ? message.blocks : [];
	const lastToolIndex = lastToolBlockIndex(blocks);
	if (lastToolIndex === -1) return [];
	const result: FreebuffIntermediateMessage[] = [];
	for (let index = 0; index < lastToolIndex; index += 1) {
		const block = blocks[index];
		if (!isReplyTextBlock(block)) continue;
		const text = block.content.trim();
		if (!text) continue;
		const blockKey = `${message.id}:${index}`;
		if (baseline.postedTextBlocks.has(blockKey)) continue;
		result.push({ messageId: message.id, blockKey, text });
	}
	return result;
}

export function readFreebuffTurnResult(
	agentName: string,
	cwd: string | null | undefined,
	baseline: FreebuffSessionBaseline
): FreebuffTurnResult {
	const sessionDir = findFreebuffChatDir(agentName, cwd) ?? baseline.sessionDir;
	if (!sessionDir) return { status: 'pending' };
	const messages = readSessionMessages(sessionDir);
	if (!messages) return { status: 'pending' };
	let next: JsonRecord | null = null;
	for (const message of messages) {
		if (message.variant !== 'ai' || typeof message.id !== 'string') continue;
		if (baseline.aiMessageIds.has(message.id)) continue;
		// Streaming transcripts can contain an AI entry before isComplete is written.
		if (message.isComplete !== true) continue;
		next = message;
		break;
	}
	if (!next || typeof next.id !== 'string') return { status: 'pending' };
	if (next.userError) return { status: 'error', messageId: next.id };
	const text = finalAnswerText(next);
	if (!text) {
		const blocks = replyTextBlocks(next);
		const content = typeof next.content === 'string' ? next.content.trim() : '';
		if (blocks.every(isNoReplyOnlyText) && (blocks.length > 0 || isNoReplyOnlyText(content))) {
			return { status: 'no-reply', messageId: next.id };
		}
		return { status: 'empty', messageId: next.id };
	}
	return { status: 'answer', messageId: next.id, text };
}
