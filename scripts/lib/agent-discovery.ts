// Pure helpers for discovering chat-bridge agent names from token file names.
// This module never reads or returns token file contents.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{1,30}$/;
const TOKEN_SUFFIX = '.token';

export function isValidAgentName(name: string): boolean {
	return AGENT_NAME_PATTERN.test(name);
}

// Parse CHAT_BRIDGE_AGENTS. Returns null when the value is unset or whitespace-only,
// otherwise the validated, deduplicated names in the order given (empty array if all invalid).
export function parseExplicitAgentNames(envValue: string | undefined): string[] | null {
	if (envValue === undefined || envValue.trim() === '') return null;
	const seen = new Set<string>();
	const names: string[] = [];
	for (const raw of envValue.split(',')) {
		const name = raw.trim();
		if (!name || seen.has(name) || !isValidAgentName(name)) continue;
		seen.add(name);
		names.push(name);
	}
	return names;
}

function naturalCompare(a: string, b: string): number {
	const aParts = a.split(/(\d+)/);
	const bParts = b.split(/(\d+)/);
	const length = Math.max(aParts.length, bParts.length);
	for (let index = 0; index < length; index += 1) {
		const aPart = aParts[index];
		const bPart = bParts[index];
		if (aPart === undefined) return -1;
		if (bPart === undefined) return 1;
		const aNumeric = /^\d+$/.test(aPart);
		const bNumeric = /^\d+$/.test(bPart);
		if (aNumeric && bNumeric) {
			const diff = Number(aPart) - Number(bPart);
			if (diff !== 0) return diff;
		} else if (aPart !== bPart) {
			return aPart < bPart ? -1 : 1;
		}
	}
	return a < b ? -1 : a > b ? 1 : 0;
}

export function discoverAgentNames(configDir: string, envValue?: string): string[] {
	const explicit = parseExplicitAgentNames(
		envValue === undefined ? process.env.CHAT_BRIDGE_AGENTS : envValue
	);
	if (explicit !== null) return explicit;
	const tokenDir = join(configDir, 'agents');
	let entries: string[];
	try {
		entries = readdirSync(tokenDir);
	} catch {
		return [];
	}
	const names: string[] = [];
	for (const entry of entries) {
		if (entry.startsWith('.')) continue;
		if (!entry.endsWith(TOKEN_SUFFIX)) continue;
		const name = entry.slice(0, -TOKEN_SUFFIX.length);
		if (!isValidAgentName(name)) continue;
		try {
			if (!lstatSync(join(tokenDir, entry)).isFile()) continue;
		} catch {
			continue;
		}
		names.push(name);
	}
	names.sort(naturalCompare);
	return names;
}
