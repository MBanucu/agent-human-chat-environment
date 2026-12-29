import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type AgentModelOptionDto = {
	key: string;
	/** Compiled model id (the `fbm1...` handle the CLI writes to its session log). */
	handle: string | null;
	name: string;
	available: boolean;
	locked_label: string | null;
};

export type FreebuffModelOption = {
	key: string;
	handle: string | null;
	name: string;
};

export type AgentModelGroupDto = {
	id: string;
	label: string;
	models: AgentModelOptionDto[];
};

export type AgentModelsDto = {
	groups: AgentModelGroupDto[];
	source: 'catalog' | 'fallback';
};

type AgentModelOption = AgentModelOptionDto;
type AgentModelGroup = AgentModelGroupDto;

const DEFAULT_CATALOG_URL = 'https://www.codebuff.com/api/v1/freebuff/models';
const CATALOG_PROTOCOL_VERSION = '1';
const CATALOG_CLIENT = 'cli';
const CATALOG_TIMEOUT_MS = 6000;
const CATALOG_CACHE_MS = 10 * 60 * 1000;

// Snapshot of the open catalog used when the live catalog cannot be fetched.
const FALLBACK_GROUPS: AgentModelGroup[] = [
	{
		id: 'premium',
		label: 'Premium',
		models: [
			{ key: 'm-096e75164d', handle: null, name: 'DeepSeek V4.1 Flash Fast', available: true, locked_label: null },
			{ key: 'm-8db1ccbba6', handle: null, name: 'DeepSeek V4.1 Flash', available: true, locked_label: null }
		]
	},
	{
		id: 'powerful',
		label: 'Powerful',
		models: [
			{ key: 'm-5a5d0e255e', handle: null, name: 'GPT-6 Luna', available: false, locked_label: 'Paid plan' },
			{ key: 'm-ffcbc2bcf3', handle: null, name: 'Muse Spark 1.3', available: false, locked_label: 'Paid plan' },
			{ key: 'm-7d6e1b3ae0', handle: null, name: 'GPT-6.1 Terra', available: false, locked_label: 'Paid plan' },
			{
				key: 'm-5b6a604eb6',
				handle: null,
				name: 'Claude Haiku 5.5 · 100k context',
				available: false,
				locked_label: 'Paid plan'
			},
			{ key: 'm-7e3441b13b', handle: null, name: 'Muse Ember', available: false, locked_label: 'Paid plan' }
		]
	},
	{
		id: 'standard',
		label: 'Standard',
		models: [
			{
				key: 'm-61c26317cc',
				handle: null,
				name: 'DeepSeek V4.1 Flash Efficient',
				available: true,
				locked_label: null
			},
			{ key: 'm-9877f4d3ee', handle: null, name: 'Beam 1.0', available: true, locked_label: null },
			{ key: 'm-ddc687c50f', handle: null, name: 'Nemotron 3.5 Lightning', available: true, locked_label: null },
			{ key: 'm-52d8f320d5', handle: null, name: 'Flint 1.1', available: true, locked_label: null },
			{ key: 'm-02244092cb', handle: null, name: 'Glyph Cluster', available: true, locked_label: null },
			{ key: 'm-9a7e098cc1', handle: null, name: 'Solar Pro 4', available: true, locked_label: null },
			{ key: 'm-69307952f8', handle: null, name: 'Solar Mini 4.5', available: true, locked_label: null }
		]
	}
];

let cached: { until: number; groups: AgentModelGroup[] } | null = null;
let inflight: Promise<{ groups: AgentModelGroup[]; until: number } | null> | null = null;

function catalogUrl(): string {
	return (
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_FREEBUFF_CATALOG_URL?.trim() || DEFAULT_CATALOG_URL
	);
}

function credentialsPath(): string {
	return (
		process.env.AGENT_HUMAN_CHAT_ENVIRONMENT_FREEBUFF_CREDENTIALS?.trim() ||
		join(homedir(), '.config', 'manicode', 'credentials.json')
	);
}

function readAuthToken(): string | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(credentialsPath(), 'utf8'));
		if (!parsed || typeof parsed !== 'object') return null;
		const root = parsed as Record<string, unknown>;
		const profile =
			root.default && typeof root.default === 'object'
				? (root.default as Record<string, unknown>)
				: root;
		return typeof profile.authToken === 'string' && profile.authToken.trim()
			? profile.authToken.trim()
			: null;
	} catch {
		return null;
	}
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

type ParsedCatalog = { groups: AgentModelGroup[]; refreshAt: number | null };

export function parseFreebuffModelCatalog(body: unknown): ParsedCatalog | null {
	const root = asRecord(body);
	if (!root || !Array.isArray(root.rows)) return null;
	const issuedAt = typeof root.issuedAt === 'number' ? root.issuedAt : Date.now();

	const sections: { id: string; label: string }[] = [];
	if (Array.isArray(root.sections)) {
		for (const raw of root.sections) {
			const section = asRecord(raw);
			const id = typeof section?.id === 'string' ? section.id.trim() : '';
			const label = typeof section?.label === 'string' ? section.label.trim() : '';
			if (id && label && !sections.some((existing) => existing.id === id)) {
				sections.push({ id, label });
			}
		}
	}

	type PlacedRow = AgentModelOption & {
		sectionId: string;
		order: number;
		sortOrder: number;
	};
	const rows: PlacedRow[] = [];
	for (const raw of root.rows) {
		const row = asRecord(raw);
		if (!row) continue;
		const key = typeof row.key === 'string' ? row.key.trim() : '';
		const handle = typeof row.handle === 'string' ? row.handle.trim() : '';
		const name = typeof row.displayName === 'string' ? row.displayName.trim() : '';
		if (!key || !name) continue;
		if (typeof row.opensAt === 'number' && row.opensAt > issuedAt) continue;
		const placement = asRecord(row.placement);
		const sectionId =
			typeof placement?.section === 'string' && placement.section.trim()
				? placement.section.trim()
				: 'other';
		const order =
			typeof placement?.order === 'number' && Number.isFinite(placement.order)
				? placement.order
				: Number.MAX_SAFE_INTEGER;
		const sortOrder =
			typeof row.sortOrder === 'number' && Number.isFinite(row.sortOrder)
				? row.sortOrder
				: Number.MAX_SAFE_INTEGER;
		const available = row.access === 'open';
		const lockedLabel =
			!available && typeof row.lockedLabel === 'string' && row.lockedLabel.trim()
				? row.lockedLabel.trim()
				: !available
					? 'Unavailable'
					: null;
		rows.push({
			key,
			handle: handle || null,
			name,
			available,
			locked_label: lockedLabel,
			sectionId,
			order,
			sortOrder
		});
	}
	if (rows.length === 0) return null;

	for (const row of rows) {
		if (!sections.some((section) => section.id === row.sectionId)) {
			sections.push({
				id: row.sectionId,
				label: row.sectionId === 'other' ? 'Other' : row.sectionId
			});
		}
	}

	const groups: AgentModelGroup[] = [];
	for (const section of sections) {
		const models = rows
			.filter((row) => row.sectionId === section.id)
			.sort(
				(left, right) =>
					left.order - right.order ||
					left.sortOrder - right.sortOrder ||
					left.name.localeCompare(right.name)
			)
			.map((row) => ({
				key: row.key,
				handle: row.handle,
				name: row.name,
				available: row.available,
				locked_label: row.locked_label
			}));
		if (models.length > 0) {
			groups.push({ id: section.id, label: section.label, models });
		}
	}
	if (groups.length === 0) return null;

	const refreshAt =
		typeof root.refreshAt === 'number' && Number.isFinite(root.refreshAt) ? root.refreshAt : null;
	return { groups, refreshAt };
}

async function fetchCatalog(): Promise<{ groups: AgentModelGroup[]; until: number } | null> {
	const token = readAuthToken();
	if (!token) return null;
	const response = await fetch(catalogUrl(), {
		headers: {
			Authorization: `Bearer ${token}`,
			'x-freebuff-catalog-protocol': CATALOG_PROTOCOL_VERSION,
			'x-freebuff-client': CATALOG_CLIENT
		},
		signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS)
	});
	if (!response.ok) return null;
	const parsed = parseFreebuffModelCatalog(await response.json());
	if (!parsed) return null;
	const now = Date.now();
	const cacheUntil = now + CATALOG_CACHE_MS;
	const refreshUntil =
		parsed.refreshAt !== null && parsed.refreshAt > now ? parsed.refreshAt : cacheUntil;
	return { groups: parsed.groups, until: Math.min(cacheUntil, refreshUntil) };
}

export async function listFreebuffModels(): Promise<AgentModelsDto> {
	const now = Date.now();
	if (cached && now < cached.until) {
		return { groups: cached.groups, source: 'catalog' };
	}
	if (!inflight) {
		inflight = fetchCatalog()
			.then((result) => {
				if (result) cached = result;
				return result;
			})
			.catch(() => null)
			.finally(() => {
				inflight = null;
			});
	}
	const fetched = await inflight;
	if (fetched) return { groups: fetched.groups, source: 'catalog' };
	if (cached) return { groups: cached.groups, source: 'catalog' };
	return { groups: FALLBACK_GROUPS, source: 'fallback' };
}

/** Flat list of known models with both the catalog key and the compiled id. */
export async function listFreebuffModelOptions(): Promise<FreebuffModelOption[]> {
	const models = await listFreebuffModels();
	return models.groups.flatMap((group) =>
		group.models.map((model) => ({ key: model.key, handle: model.handle, name: model.name }))
	);
}
