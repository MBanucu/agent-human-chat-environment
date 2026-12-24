import type { DatabaseSync } from 'node:sqlite';

export type SpawnedBySummary = {
	participant_id: string;
	username: string;
	display_name: string;
};

export type AgentEntryDto = {
	participant_id: string;
	username: string;
	display_name: string;
	spawn_kind: string | null;
	model: string | null;
	spawned: boolean;
	workspace_path: string | null;
	herdr_tab_id: string | null;
	herdr_pane_id: string | null;
	spawned_at: string | null;
	terminated_at: string | null;
	closed_at: string | null;
	closable: boolean;
	spawned_by: SpawnedBySummary | null;
	freebuff_session_id: string | null;
};

export type RoomAgentsDto = {
	room_id: string;
	agents: AgentEntryDto[];
};

type AgentRow = {
	participant_id: string;
	username: string;
	display_name: string;
	kind: string | null;
	model: string | null;
	workspace_path: string | null;
	herdr_tab_id: string | null;
	herdr_pane_id: string | null;
	spawned_at: string | null;
	terminated_at: string | null;
	closed_at: string | null;
	spawned_by: string | null;
	spawner_username: string | null;
	spawner_display_name: string | null;
};

const AGENT_SELECT = `
	SELECT p.id AS participant_id, p.username, p.display_name,
	       s.kind, s.model, s.workspace_path, s.herdr_tab_id, s.herdr_pane_id, s.spawned_at,
	       s.terminated_at, COALESCE(s.closed_at, c.closed_at) AS closed_at,
	       s.spawned_by, sp.username AS spawner_username, sp.display_name AS spawner_display_name
	FROM participants p
	LEFT JOIN spawned_agents s ON s.participant_id = p.id
	LEFT JOIN closed_agents c ON c.participant_id = p.id
	LEFT JOIN participants sp ON sp.id = s.spawned_by
	WHERE p.kind = 'agent'
`;

function toAgentEntry(row: AgentRow, freebuffSessionIds: Map<string, string>): AgentEntryDto {
	const spawned = row.kind !== null;
	return {
		participant_id: row.participant_id,
		username: row.username,
		display_name: row.display_name,
		spawn_kind: spawned ? row.kind : null,
		model: spawned ? row.model : null,
		spawned,
		workspace_path: spawned ? row.workspace_path : null,
		herdr_tab_id: spawned ? row.herdr_tab_id : null,
		herdr_pane_id: spawned ? row.herdr_pane_id : null,
		spawned_at: spawned ? row.spawned_at : null,
		terminated_at: spawned ? row.terminated_at : null,
		closed_at: row.closed_at,
		closable: spawned
			? row.terminated_at !== null && row.closed_at === null
			: row.closed_at === null,
		spawned_by:
			spawned && row.spawned_by && row.spawner_username
				? {
						participant_id: row.spawned_by,
						username: row.spawner_username,
						display_name: row.spawner_display_name ?? row.spawner_username
					}
				: null,
		freebuff_session_id: spawned ? (freebuffSessionIds.get(row.username) ?? null) : null
	};
}

function tokenizeUsername(value: string): { text?: string; number?: number }[] {
	const tokens: { text?: string; number?: number }[] = [];
	const pattern = /(\d+)|(\D+)/g;
	for (const match of value.matchAll(pattern)) {
		if (match[1] !== undefined) {
			tokens.push({ number: Number(match[1]) });
		} else if (match[2] !== undefined) {
			tokens.push({ text: match[2].toLocaleLowerCase('en-US') });
		}
	}
	return tokens;
}

function compareUsernames(a: string, b: string): number {
	const left = tokenizeUsername(a);
	const right = tokenizeUsername(b);
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index += 1) {
		const l = left[index];
		const r = right[index];
		if (l.text !== undefined && r.text !== undefined) {
			if (l.text !== r.text) return l.text < r.text ? -1 : 1;
		} else if (l.number !== undefined && r.number !== undefined) {
			if (l.number !== r.number) return l.number - r.number;
		} else if (l.number !== undefined) {
			return -1;
		} else {
			return 1;
		}
	}
	if (left.length !== right.length) return left.length - right.length;
	return a < b ? -1 : a > b ? 1 : 0;
}

export function listAgents(
	db: DatabaseSync,
	roomId: string,
	freebuffSessionIds: Map<string, string>
): RoomAgentsDto {
	const rows = db
		.prepare(`${AGENT_SELECT} AND s.closed_at IS NULL AND c.closed_at IS NULL`)
		.all() as unknown as AgentRow[];
	const agents = rows
		.map((row) => toAgentEntry(row, freebuffSessionIds))
		.sort((left, right) => compareUsernames(left.username, right.username));
	return { room_id: roomId, agents };
}

export function getAgentEntry(
	db: DatabaseSync,
	participantId: string,
	freebuffSessionIds: Map<string, string>
): AgentEntryDto | null {
	const row = db
		.prepare(`${AGENT_SELECT} AND p.id = ?`)
		.get(participantId) as unknown as AgentRow | undefined;
	return row ? toAgentEntry(row, freebuffSessionIds) : null;
}

export type SpawnedAgentTarget = {
	participantId: string;
	username: string;
	spawned: boolean;
	herdrTabId: string | null;
	herdrPaneId: string | null;
	terminatedAt: string | null;
	closedAt: string | null;
};

type SpawnedAgentRow = {
	participant_id: string;
	username: string;
	spawned_participant_id: string | null;
	herdr_tab_id: string | null;
	herdr_pane_id: string | null;
	terminated_at: string | null;
	closed_at: string | null;
};

export function getSpawnedAgentTarget(
	db: DatabaseSync,
	username: string
): SpawnedAgentTarget | null {
	const row = db
		.prepare(
			`SELECT p.id AS participant_id, p.username,
			        s.participant_id AS spawned_participant_id,
			        s.herdr_tab_id, s.herdr_pane_id, s.terminated_at,
			        COALESCE(s.closed_at, c.closed_at) AS closed_at
			 FROM participants p
			 LEFT JOIN spawned_agents s ON s.participant_id = p.id
			 LEFT JOIN closed_agents c ON c.participant_id = p.id
			 WHERE p.username = ? AND p.kind = 'agent'`
		)
		.get(username) as unknown as SpawnedAgentRow | undefined;
	if (!row) return null;
	return {
		participantId: row.participant_id,
		username: row.username,
		spawned: row.spawned_participant_id !== null,
		herdrTabId: row.herdr_tab_id,
		herdrPaneId: row.herdr_pane_id,
		terminatedAt: row.terminated_at,
		closedAt: row.closed_at
	};
}

export function closeSpawnedAgent(
	db: DatabaseSync,
	participantId: string,
	closedAt: string
): void {
	db.prepare('UPDATE spawned_agents SET closed_at = ? WHERE participant_id = ?').run(
		closedAt,
		participantId
	);
}

export function closeExistingAgent(
	db: DatabaseSync,
	participantId: string,
	closedAt: string
): void {
	db.exec('BEGIN IMMEDIATE');
	try {
		db.prepare('DELETE FROM api_tokens WHERE participant_id = ?').run(participantId);
		db.prepare('DELETE FROM sessions WHERE participant_id = ?').run(participantId);
		db.prepare(
			'INSERT INTO closed_agents (participant_id, closed_at) VALUES (?, ?) ON CONFLICT(participant_id) DO NOTHING'
		).run(participantId, closedAt);
		db.exec('COMMIT');
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}

export function terminateSpawnedAgent(
	db: DatabaseSync,
	participantId: string,
	terminatedAt: string
): void {
	db.exec('BEGIN IMMEDIATE');
	try {
		db.prepare('DELETE FROM api_tokens WHERE participant_id = ?').run(participantId);
		db.prepare('DELETE FROM sessions WHERE participant_id = ?').run(participantId);
		db.prepare('UPDATE spawned_agents SET terminated_at = ? WHERE participant_id = ?').run(
			terminatedAt,
			participantId
		);
		db.exec('COMMIT');
	} catch (error) {
		try {
			db.exec('ROLLBACK');
		} catch {
			// transaction already rolled back
		}
		throw error;
	}
}

export type InsertSpawnedAgentInput = {
	participantId: string;
	username: string;
	kind: string;
	herdrTabId: string;
	herdrPaneId: string;
	workspacePath: string;
	model: string | null;
	spawnedAt: string;
	spawnedBy: string;
};

export function insertSpawnedAgent(db: DatabaseSync, input: InsertSpawnedAgentInput): void {
	db.prepare(
		`INSERT INTO spawned_agents
		 (participant_id, username, kind, herdr_tab_id, herdr_pane_id, workspace_path, model, spawned_at, spawned_by)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
	).run(
		input.participantId,
		input.username,
		input.kind,
		input.herdrTabId,
		input.herdrPaneId,
		input.workspacePath,
		input.model,
		input.spawnedAt,
		input.spawnedBy
	);
}
