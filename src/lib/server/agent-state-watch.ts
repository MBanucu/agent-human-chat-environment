import { watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { resolveAgentStateFile } from '../../../scripts/lib/agent-state.ts';

type Listener = () => void;

// One shared file watcher for every open room event stream. The bridge writes
// agent-state.json as soon as an agent changes state, so watching that file is
// the event source for live agent-state updates in the browser.
const listeners = new Set<Listener>();
let watcher: FSWatcher | null = null;
let debounce: ReturnType<typeof setTimeout> | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;

function notifyListeners(): void {
	debounce = null;
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			// One broken client must not stop the others.
		}
	}
}

function scheduleRetry(): void {
	if (retry || listeners.size === 0) return;
	retry = setTimeout(() => {
		retry = null;
		ensureWatcher();
	}, 2000);
	retry.unref?.();
}

function stopWatcher(): void {
	watcher?.close();
	watcher = null;
}

function ensureWatcher(): void {
	if (watcher || retry) return;
	const stateFile = resolveAgentStateFile(process.env, homedir());
	const dir = dirname(stateFile);
	const name = basename(stateFile);
	try {
		watcher = watch(dir, (_event, filename) => {
			if (filename && filename.toString() !== name) return;
			if (debounce) clearTimeout(debounce);
			debounce = setTimeout(notifyListeners, 50);
		});
		watcher.on('error', () => {
			stopWatcher();
			scheduleRetry();
		});
		watcher.unref?.();
	} catch {
		scheduleRetry();
	}
}

export function subscribeAgentStateFile(listener: Listener): () => void {
	listeners.add(listener);
	ensureWatcher();
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) {
			stopWatcher();
			if (debounce) {
				clearTimeout(debounce);
				debounce = null;
			}
		}
	};
}
