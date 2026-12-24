import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const AGENT_NAME_PATTERN = /^freebuff-\d+$/;

export type ProvisionedAgent = {
	participantId: string;
	username: string;
	displayName: string;
	tokenFile: string;
	createdAt: string;
};

export type WorkspaceTemplateValues = {
	display_name: string;
	username: string;
	repo_dir: string;
};

export function resolveConfigDir(): string {
	return (
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_CONFIG_DIR?.trim() ||
		join(homedir(), '.config', 'agent-human-chat-environment')
	);
}

export function resolveWorkspaceRoot(): string {
	return (
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_WORKSPACE_ROOT?.trim() ||
		join(homedir(), 'workspace', 'agent-human-chat-environment-agents')
	);
}

export function resolveTemplatesDir(): string {
	return (
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_TEMPLATES_DIR?.trim() ||
		join(process.cwd(), 'templates', 'agent-workspace')
	);
}

export function resolveRepoDir(): string {
	return (
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_REPO_DIR?.trim() ||
		join(homedir(), 'projects', 'agent-human-chat-environment')
	);
}

export function resolveHerdrBin(): string {
	const configured =
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_BIN?.trim() ||
		process.env.HERDR_BIN?.trim();
	return configured || join(homedir(), 'bin', 'herdr');
}

export function resolveHerdrSessionFile(): string {
	return (
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_HERDR_SESSION_FILE?.trim() ||
		join(homedir(), '.config', 'herdr', 'session.json')
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function freebuffContinueId(argv: unknown): string | null {
	if (!Array.isArray(argv)) return null;
	const args = argv.filter((value): value is string => typeof value === 'string');
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === '--continue') {
			const next = args[index + 1]?.trim();
			return next ? next : null;
		}
		if (arg.startsWith('--continue=')) {
			const value = arg.slice('--continue='.length).trim();
			return value ? value : null;
		}
	}
	return null;
}

function isFreebuffResume(resume: unknown): boolean {
	if (!isRecord(resume)) return false;
	if (resume.agent === 'freebuff' || resume.source === 'freebuff') return true;
	if (!Array.isArray(resume.argv)) return false;
	const command = resume.argv[0];
	return typeof command === 'string' && command.split('/').pop() === 'freebuff';
}

function collectFreebuffSessionIds(node: unknown, result: Map<string, string>): void {
	if (Array.isArray(node)) {
		for (const item of node) collectFreebuffSessionIds(item, result);
		return;
	}
	if (!isRecord(node)) return;
	const agentName = typeof node.agent_name === 'string' ? node.agent_name.trim() : '';
	const resume = node.agent_resume;
	if (agentName && isRecord(resume) && isFreebuffResume(resume)) {
		const chatId = freebuffContinueId(resume.argv);
		if (chatId) result.set(agentName, chatId);
	}
	for (const value of Object.values(node)) collectFreebuffSessionIds(value, result);
}

export function readFreebuffSessionIds(
	sessionFile = resolveHerdrSessionFile()
): Map<string, string> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(sessionFile, 'utf8'));
	} catch {
		// Missing, unreadable or malformed session metadata yields no ids.
		return new Map();
	}
	const result = new Map<string, string>();
	collectFreebuffSessionIds(parsed, result);
	return result;
}

export function herdrChildEnv(herdrBin: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		PATH: `${dirname(herdrBin)}${delimiter}${process.env.PATH ?? ''}`
	};
}

export function agentsTokenDir(configDir = resolveConfigDir()): string {
	return join(configDir, 'agents');
}

function numericAgentSuffix(name: string): number | null {
	const match = /^freebuff-(\d+)$/.exec(name);
	if (!match) return null;
	const value = Number(match[1]);
	return Number.isSafeInteger(value) ? value : null;
}

function listDirectory(path: string): string[] {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}

function listDirectoryEntries(
	path: string
): { name: string; isDirectory: boolean; isFile: boolean }[] {
	try {
		return readdirSync(path, { withFileTypes: true }).map((entry) => ({
			name: entry.name,
			isDirectory: entry.isDirectory(),
			isFile: entry.isFile()
		}));
	} catch {
		return [];
	}
}

export function chooseAgentName(
	db: DatabaseSync,
	configDir = resolveConfigDir(),
	workspaceRoot = resolveWorkspaceRoot()
): { username: string; displayName: string } {
	const tokenDir = agentsTokenDir(configDir);
	let highest = 0;

	const participantRows = db.prepare('SELECT username FROM participants').all() as unknown as {
		username: string;
	}[];
	for (const row of participantRows) {
		const suffix = numericAgentSuffix(row.username);
		if (suffix !== null && suffix > highest) highest = suffix;
	}
	for (const entry of listDirectoryEntries(tokenDir)) {
		const match = /^freebuff-(\d+)\.token$/.exec(entry.name);
		if (!match) continue;
		const suffix = Number(match[1]);
		if (Number.isSafeInteger(suffix) && suffix > highest) highest = suffix;
	}
	for (const entry of listDirectoryEntries(workspaceRoot)) {
		if (!entry.isDirectory) continue;
		const suffix = numericAgentSuffix(entry.name);
		if (suffix !== null && suffix > highest) highest = suffix;
	}

	let next = highest + 1;
	for (;;) {
		const username = `freebuff-${next}`;
		if (!AGENT_NAME_PATTERN.test(username)) {
			throw new Error('Invalid generated agent username');
		}
		const existsParticipant = Boolean(
			db.prepare('SELECT 1 AS ok FROM participants WHERE username = ?').get(username)
		);
		const existsToken = listDirectory(tokenDir).includes(`${username}.token`);
		const existsWorkspace = existsSync(join(workspaceRoot, username));
		if (!existsParticipant && !existsToken && !existsWorkspace) {
			return { username, displayName: `Freebuff ${next}` };
		}
		next += 1;
	}
}

export function renderTemplate(content: string, values: WorkspaceTemplateValues, source: string): string {
	let rendered = content;
	for (const [key, value] of Object.entries(values)) {
		rendered = rendered.split(`{{${key}}}`).join(value);
	}
	if (rendered.includes('{{')) {
		throw new Error(`Unrendered template placeholder in ${source}`);
	}
	return rendered;
}

function listTemplateFiles(templatesDir: string): string[] {
	const files: string[] = [];
	const walk = (relativeDir: string): void => {
		const absoluteDir = relativeDir ? join(templatesDir, relativeDir) : templatesDir;
		for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
			const relativePath = relativeDir ? join(relativeDir, entry.name) : entry.name;
			if (entry.isDirectory()) {
				walk(relativePath);
			} else if (entry.isFile()) {
				files.push(relativePath);
			}
		}
	};
	walk('');
	return files.sort();
}

export function createWorkspaceDirectory(workspaceRoot: string, username: string): string {
	if (!AGENT_NAME_PATTERN.test(username)) {
		throw new Error('Invalid agent username for workspace');
	}
	mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
	const workspacePath = join(workspaceRoot, username);
	// Non-recursive mkdir fails when the directory already exists.
	mkdirSync(workspacePath, { mode: 0o700 });
	chmodSync(workspacePath, 0o700);
	return workspacePath;
}

export function populateWorkspaceFromTemplates(
	workspacePath: string,
	templatesDir: string,
	values: WorkspaceTemplateValues
): void {
	const files = listTemplateFiles(templatesDir);
	if (!files.includes('AGENTS.md')) {
		throw new Error(`Workspace templates missing AGENTS.md in ${templatesDir}`);
	}
	for (const relativePath of files) {
		const sourcePath = join(templatesDir, relativePath);
		const raw = readFileSync(sourcePath, 'utf8');
		const rendered = renderTemplate(raw, values, relativePath);
		const destination = join(workspacePath, relativePath);
		const destinationDir = dirname(destination);
		mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
		chmodSync(destinationDir, 0o700);
		writeFileSync(destination, rendered, { mode: 0o600 });
		chmodSync(destination, 0o600);
	}
}

export function removeWorkspaceDirectory(workspacePath: string): void {
	try {
		rmSync(workspacePath, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup.
	}
}

export function removeFileIfExists(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Best-effort cleanup.
	}
}

export function ensureForeignKeys(db: DatabaseSync): void {
	const row = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
	if (row?.foreign_keys === 1) return;
	db.exec('PRAGMA foreign_keys = ON');
	const updated = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
	if (updated?.foreign_keys !== 1) {
		throw new Error('SQLite foreign keys are not enabled');
	}
}

function tableExists(db: DatabaseSync, name: string): boolean {
	return Boolean(
		db
			.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(name)
	);
}

export type ProvisionAgentInput = {
	username: string;
	displayName: string;
	configDir?: string;
	now?: string;
};

export function provisionAgent(db: DatabaseSync, input: ProvisionAgentInput): ProvisionedAgent {
	const configDir = input.configDir ?? resolveConfigDir();
	if (!AGENT_NAME_PATTERN.test(input.username)) {
		throw new Error('Invalid agent username');
	}
	const now = input.now ?? new Date().toISOString();
	const tokenDir = agentsTokenDir(configDir);
	mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
	chmodSync(tokenDir, 0o700);

	const tokenFile = join(tokenDir, `${input.username}.token`);
	if (existsSync(tokenFile)) {
		throw new Error('Agent token file already exists');
	}

	ensureForeignKeys(db);

	const participantId = `p_${randomUUID()}`;
	const token = `cre_${randomBytes(32).toString('base64url')}`;
	const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');

	const rooms = db.prepare('SELECT id FROM rooms').all() as unknown as { id: string }[];
	const hasAcksTable = tableExists(db, 'message_acks');

	let tokenFileCreated = false;
	db.exec('BEGIN IMMEDIATE');
	try {
		db.prepare(
			"INSERT INTO participants (id, kind, username, display_name, password_hash, created_at) VALUES (?, 'agent', ?, ?, NULL, ?)"
		).run(participantId, input.username, input.displayName, now);
		db.prepare(
			'INSERT INTO api_tokens (token_hash, participant_id, label, created_at) VALUES (?, ?, ?, ?)'
		).run(tokenHash, participantId, `agent-${input.username}`, now);

		// 'wx' never overwrites an existing token file.
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600, flag: 'wx' });
		tokenFileCreated = true;
		chmodSync(tokenFile, 0o600);

		const insertMembership = db.prepare(
			'INSERT OR IGNORE INTO memberships (room_id, participant_id, joined_at) VALUES (?, ?, ?)'
		);
		for (const room of rooms) {
			insertMembership.run(room.id, participantId, now);
		}
		if (hasAcksTable) {
			db.prepare(
				`INSERT OR IGNORE INTO message_acks (room_id, message_id, participant_id, acknowledged_at)
				 SELECT m.room_id, m.id, ?, ?
				 FROM messages m
				 JOIN memberships mem ON mem.room_id = m.room_id
				 WHERE mem.participant_id = ? AND m.author_id != ?`
			).run(participantId, now, participantId, participantId);
		}
		db.exec('COMMIT');
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// Transaction already rolled back.
		}
		if (tokenFileCreated) removeFileIfExists(tokenFile);
		throw error;
	}

	return {
		participantId,
		username: input.username,
		displayName: input.displayName,
		tokenFile,
		createdAt: now
	};
}

export function deleteParticipant(db: DatabaseSync, participantId: string): void {
	try {
		ensureForeignKeys(db);
		db.prepare('DELETE FROM participants WHERE id = ?').run(participantId);
	} catch {
		// Best-effort rollback.
	}
}

export function directoryExists(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
