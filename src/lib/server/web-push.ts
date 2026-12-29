import type { DatabaseSync } from 'node:sqlite';
import { watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import * as webPush from 'web-push';
import { getDb } from './db';
import { resolveAgentStateFile } from '../../../scripts/lib/agent-state.ts';
import {
	allIdlePushPayload,
	allIdleSnapshot,
	ALL_IDLE_PUSH_TAG,
	shouldSendAllIdlePush,
	type AllIdlePushPayload,
	type AllIdleSnapshot,
	type PushSubscriptionInput
} from '../../../scripts/lib/web-push.ts';

export type WebPushConfig = { subject: string; publicKey: string; privateKey: string };

export type PushResult = { sent: number; pruned: number; failed: number };

const DEFAULT_SUBJECT = 'mailto:webpush@localhost';
const PUSH_TTL_SECONDS = 300;

// Env names: CHAT_WEB_PUSH_VAPID_PUBLIC_KEY and CHAT_WEB_PUSH_VAPID_PRIVATE_KEY
// enable the alert; CHAT_WEB_PUSH_SUBJECT is the VAPID contact (mailto: or https:).
export function resolveWebPushConfig(env: NodeJS.ProcessEnv = process.env): WebPushConfig | null {
	const publicKey = env.CHAT_WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
	const privateKey = env.CHAT_WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
	if (!publicKey || !privateKey) return null;
	return {
		subject: env.CHAT_WEB_PUSH_SUBJECT?.trim() || DEFAULT_SUBJECT,
		publicKey,
		privateKey
	};
}

type SubscriptionRow = { endpoint: string; p256dh: string; auth: string };

export function savePushSubscription(
	db: DatabaseSync,
	participantId: string,
	subscription: PushSubscriptionInput
): void {
	const now = new Date().toISOString();
	db.prepare(
		`INSERT INTO push_subscriptions (endpoint, participant_id, p256dh, auth, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(endpoint) DO UPDATE SET
		   participant_id = excluded.participant_id,
		   p256dh = excluded.p256dh,
		   auth = excluded.auth,
		   updated_at = excluded.updated_at`
	).run(
		subscription.endpoint,
		participantId,
		subscription.keys.p256dh,
		subscription.keys.auth,
		now,
		now
	);
}

export function deletePushSubscription(
	db: DatabaseSync,
	participantId: string,
	endpoint: string
): void {
	db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND participant_id = ?').run(
		endpoint,
		participantId
	);
}

export function listPushSubscriptions(db: DatabaseSync): SubscriptionRow[] {
	return db
		.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions')
		.all() as unknown as SubscriptionRow[];
}

export async function sendAllIdlePush(
	db: DatabaseSync,
	config: WebPushConfig,
	payload: AllIdlePushPayload
): Promise<PushResult> {
	const result: PushResult = { sent: 0, pruned: 0, failed: 0 };
	const subscriptions = listPushSubscriptions(db);
	if (subscriptions.length === 0) return result;
	webPush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
	for (const row of subscriptions) {
		try {
			await webPush.sendNotification(
				{ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
				JSON.stringify(payload),
				{ TTL: PUSH_TTL_SECONDS, urgency: 'high', topic: ALL_IDLE_PUSH_TAG }
			);
			result.sent += 1;
		} catch (error) {
			const statusCode = error instanceof webPush.WebPushError ? error.statusCode : undefined;
			if (statusCode === 404 || statusCode === 410) {
				// The browser dropped this subscription; never send to it again.
				db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(row.endpoint);
				result.pruned += 1;
			} else {
				result.failed += 1;
			}
		}
	}
	return result;
}

export type AllIdleWatchDeps = {
	stateFile: string;
	getConfig: () => WebPushConfig | null;
	getDatabase: () => DatabaseSync;
	send?: (db: DatabaseSync, config: WebPushConfig, payload: AllIdlePushPayload) => Promise<PushResult>;
};

export type AllIdleWatcher = { stop: () => void };

// Own file watcher for push: it must run while no browser tab is open, so it
// does not share the SSE listener watcher in agent-state-watch.
export function startAllIdleWatcher(deps: AllIdleWatchDeps): AllIdleWatcher {
	let stopped = false;
	let debounce: ReturnType<typeof setTimeout> | null = null;
	let retry: ReturnType<typeof setTimeout> | null = null;
	let watcher: FSWatcher | null = null;
	let previous: AllIdleSnapshot | null = null;
	const send = deps.send ?? sendAllIdlePush;

	try {
		previous = allIdleSnapshot(deps.stateFile);
	} catch {
		previous = null;
	}

	const handleChange = (): void => {
		debounce = null;
		if (stopped) return;
		const config = deps.getConfig();
		if (!config) return;
		let next: AllIdleSnapshot;
		try {
			next = allIdleSnapshot(deps.stateFile);
		} catch {
			return;
		}
		const shouldSend = shouldSendAllIdlePush(previous, next);
		previous = next;
		if (!shouldSend) return;
		try {
			void send(deps.getDatabase(), config, allIdlePushPayload(next.count)).catch(() => {
				// A failed push must not break the server; the next transition tries again.
			});
		} catch {
			// Database unavailable: same as a failed push.
		}
	};

	const stopWatcher = (): void => {
		watcher?.close();
		watcher = null;
	};

	const scheduleRetry = (): void => {
		if (stopped || retry) return;
		retry = setTimeout(() => {
			retry = null;
			ensureWatcher();
		}, 2000);
		retry.unref?.();
	};

	const ensureWatcher = (): void => {
		if (stopped || watcher || retry) return;
		const dir = dirname(deps.stateFile);
		const name = basename(deps.stateFile);
		try {
			watcher = watch(dir, (_event, filename) => {
				if (filename && filename.toString() !== name) return;
				if (debounce) clearTimeout(debounce);
				debounce = setTimeout(handleChange, 50);
			});
			watcher.on('error', () => {
				stopWatcher();
				scheduleRetry();
			});
			watcher.unref?.();
		} catch {
			scheduleRetry();
		}
	};

	ensureWatcher();

	return {
		stop: () => {
			stopped = true;
			stopWatcher();
			if (debounce) clearTimeout(debounce);
			if (retry) clearTimeout(retry);
			debounce = null;
			retry = null;
		}
	};
}

let serverWatcher: AllIdleWatcher | null = null;

export function startAllIdlePushWatch(): void {
	if (serverWatcher || !resolveWebPushConfig()) return;
	serverWatcher = startAllIdleWatcher({
		stateFile: resolveAgentStateFile(process.env, homedir()),
		getConfig: () => resolveWebPushConfig(),
		getDatabase: () => getDb()
	});
}

export function stopAllIdlePushWatch(): void {
	serverWatcher?.stop();
	serverWatcher = null;
}
