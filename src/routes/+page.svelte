<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { resolve } from '$app/paths';
	import type { Component } from 'svelte';
	import type { PluginPanelProps } from '../lib/plugin-ui';
	import { renderMarkdown } from '../lib/markdown';

	type Participant = {
		id: string;
		username: string;
		display_name: string;
		kind: string;
	};

	type Room = {
		id: string;
		slug: string;
		name: string;
		last_message_id: number | null;
		cleared_at?: string | null;
		archived_at: string | null;
		forked_from_room_id?: string | null;
		forked_from_archive_id?: number | null;
		forked_message_count?: number;
	};

	type Message = {
		id: number;
		room_id: string;
		body: string;
		created_at: string;
		author: Participant;
	};

	type PluginManifest = {
		id: string;
		name: string;
		description: string;
		order: number;
		enabled: boolean;
	};

	type PluginComponent = Component<PluginPanelProps>;

	const pluginUiLoaders = import.meta.glob('/src/lib/plugins/*/ui/Panel.svelte') as Record<
		string,
		() => Promise<{ default: PluginComponent }>
	>;

	type RoomArchiveSummary = {
		id: number;
		room_id: string;
		cleared_at: string;
		cleared_by: Participant | null;
		message_count: number;
	};

	type RoomArchiveDetail = RoomArchiveSummary & {
		messages: Message[];
	};

	type AgentStateEntry = {
		name: string;
		state: 'idle' | 'working' | 'waiting' | 'blocked';
		task: string | null;
		updated_at: string;
		last_active_at: string | null;
		source: string;
	};

	let loading = $state(true);
	let me = $state<Participant | null>(null);
	let loginUsername = $state('michael');
	let loginPassword = $state('');
	let loginError = $state('');
	let rooms = $state<Room[]>([]);
	let activeRoomId = $state<string | null>(null);
	let messages = $state<Message[]>([]);
	let draft = $state('');
	let draftEl = $state<HTMLTextAreaElement | null>(null);
	let replyingTo = $state<Message | null>(null);
	let copyNotice = $state<{ id: number; text: string } | null>(null);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	let sending = $state(false);
	let uploadingImages = $state(false);
	let imageNotice = $state('');
	let clearing = $state(false);
	let roomArchiving = $state(false);
	let clearStatus = $state('');
	let archives = $state<RoomArchiveSummary[]>([]);
	let archivesLoading = $state(false);
	let archiveError = $state('');
	let activeArchive = $state<RoomArchiveDetail | null>(null);
	let openingArchiveId = $state<number | null>(null);
	let forkingArchive = $state(false);
	let newRoomName = $state('');
	let pluginManifests = $state<PluginManifest[]>([]);
	let pluginComponents = $state.raw<Record<string, PluginComponent>>({});
	let activePluginId = $state<string | null>(null);
	let pluginRevisions = $state<Record<string, number>>({});
	let pluginLoadError = $state('');
	let agentStates = $state<AgentStateEntry[]>([]);
	let notifyAllIdle = $state(false);
	let notifyPermission = $state<'unsupported' | 'default' | 'granted' | 'denied'>('unsupported');
	let streamState = $state<'idle' | 'connecting' | 'live' | 'reconnecting'>('idle');
	const NOTIFY_ALL_IDLE_KEY = 'chat.notifyAllIdle';
	let previousAgentStates: AgentStateEntry[] = [];
	let notifyWorkerPromise: Promise<ServiceWorkerRegistration | null> | null = null;
	let transcriptEl = $state<HTMLDivElement | undefined>(undefined);
	let eventSource: EventSource | null = null;
	let atBottom = true;
	const BOTTOM_THRESHOLD = 32;

	const activeRoom = $derived(rooms.find((room) => room.id === activeRoomId) ?? null);
	const activeRooms = $derived(rooms.filter((room) => !room.archived_at));
	const archivedRooms = $derived(rooms.filter((room) => room.archived_at));
	const displayedMessages = $derived(activeArchive ? activeArchive.messages : messages);
	const canAnswer = $derived(
		Boolean(activeRoomId && !activeArchive && !activeRoom?.archived_at)
	);
	const showPluginRail = $derived(
		Boolean(
			activeRoomId &&
				!activeArchive &&
				(pluginManifests.length > 0 || pluginLoadError)
		)
	);
	const PluginPanel = $derived(
		activePluginId ? pluginComponents[activePluginId] : undefined
	);

	$effect(() => {
		if (!activeArchive && messages.length > 0 && transcriptEl && atBottom) {
			transcriptEl.scrollTop = transcriptEl.scrollHeight;
		}
	});

	$effect(() => {
		if (activeArchive && transcriptEl) {
			transcriptEl.scrollTop = 0;
		}
	});

	$effect(() => {
		const roomId = activeRoomId;
		if (!roomId) return;
		previousAgentStates = [];
		void loadAgentStates(roomId);
		// The room event stream pushes agent-state changes at once; this slow
		// poll only covers a missed stream event.
		const timer = setInterval(() => void loadAgentStates(roomId), 30000);
		return () => clearInterval(timer);
	});

	$effect(() => {
		// Background tabs freeze timers and event streams. Refresh the state
		// strip as soon as the page becomes visible again instead of leaving a
		// stale "working" label until the next poll or stream event.
		const refreshIfVisible = () => {
			if (document.visibilityState === 'visible' && activeRoomId) {
				void loadAgentStates(activeRoomId);
			}
		};
		const onPageShow = () => refreshIfVisible();
		document.addEventListener('visibilitychange', refreshIfVisible);
		window.addEventListener('focus', refreshIfVisible);
		window.addEventListener('pageshow', onPageShow);
		return () => {
			document.removeEventListener('visibilitychange', refreshIfVisible);
			window.removeEventListener('focus', refreshIfVisible);
			window.removeEventListener('pageshow', onPageShow);
		};
	});

	onMount(async () => {
		notifyPermission = currentNotifyPermission();
		let stored = false;
		try {
			stored = localStorage.getItem(NOTIFY_ALL_IDLE_KEY) === '1';
		} catch {
			// Storage blocked: treat the alert as off.
		}
		notifyAllIdle = stored && notifyPermission === 'granted';
		if (stored) void prepareNotifyWorker();
		if (notifyAllIdle) void syncWebPushSubscription();
		await refreshSession();
		loading = false;
	});

	onDestroy(() => {
		closeStream();
		if (copyTimer) clearTimeout(copyTimer);
	});

	async function refreshSession(): Promise<void> {
		const response = await fetch('/api/me');
		if (!response.ok) {
			me = null;
			return;
		}
		const data = (await response.json()) as { participant: Participant };
		me = data.participant;
		await Promise.all([loadRooms(), loadPlugins()]);
	}

	async function loadAgentStates(roomId: string): Promise<void> {
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/agent-state`);
			if (!response.ok) return;
			const data = (await response.json()) as { agents?: AgentStateEntry[] };
			if (activeRoomId !== roomId) return;
			const next = data.agents ?? [];
			notifyIfAllJustIdle(previousAgentStates, next);
			previousAgentStates = next;
			agentStates = next;
		} catch {
			// Keep the last shown state; the next update retries.
		}
	}

	function currentNotifyPermission(): 'unsupported' | 'default' | 'granted' | 'denied' {
		if (typeof Notification === 'undefined') return 'unsupported';
		return Notification.permission;
	}

	function prepareNotifyWorker(): Promise<ServiceWorkerRegistration | null> {
		if (notifyWorkerPromise) return notifyWorkerPromise;
		if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
			return Promise.resolve(null);
		}
		notifyWorkerPromise = navigator.serviceWorker
			.register('/idle-notify-sw.js')
			.catch(() => {
				// Let a later idle episode try again.
				notifyWorkerPromise = null;
				return null;
			});
		return notifyWorkerPromise;
	}

	async function enableIdleNotifications(): Promise<void> {
		if (typeof Notification === 'undefined') return;
		let permission = Notification.permission;
		if (permission === 'default') permission = await Notification.requestPermission();
		notifyPermission = permission;
		notifyAllIdle = permission === 'granted';
		try {
			localStorage.setItem(NOTIFY_ALL_IDLE_KEY, notifyAllIdle ? '1' : '0');
		} catch {
			// Preference stays in memory if storage is blocked.
		}
		if (notifyAllIdle) {
			void prepareNotifyWorker();
			void syncWebPushSubscription();
		}
	}

	function disableIdleNotifications(): void {
		notifyAllIdle = false;
		try {
			localStorage.setItem(NOTIFY_ALL_IDLE_KEY, '0');
		} catch {
			// Preference stays in memory if storage is blocked.
		}
		void removeWebPushSubscription();
	}

	function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
		const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
		const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
		const raw = atob(base64);
		const bytes = new Uint8Array(new ArrayBuffer(raw.length));
		for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
		return bytes;
	}

	// Web Push delivers the all-idle alert while Chrome is fully closed. It is
	// best-effort: the in-page notification above still works without it.
	async function syncWebPushSubscription(): Promise<void> {
		if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
		try {
			const keyResponse = await fetch('/api/push/public-key');
			if (!keyResponse.ok) return;
			const keyData = (await keyResponse.json()) as { enabled?: boolean; public_key?: string };
			if (!keyData.enabled || !keyData.public_key) return;
			const registration = await prepareNotifyWorker();
			if (!registration || !('pushManager' in registration)) return;
			const existing = await registration.pushManager.getSubscription();
			const subscription =
				existing ??
				(await registration.pushManager.subscribe({
					userVisibleOnly: true,
					applicationServerKey: urlBase64ToUint8Array(keyData.public_key)
				}));
			const json = subscription.toJSON();
			if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return;
			await fetch('/api/push/subscriptions', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys })
			});
		} catch {
			// Web Push stays off for this browser; page notifications still work.
		}
	}

	async function removeWebPushSubscription(): Promise<void> {
		if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
		try {
			const registration = await navigator.serviceWorker.getRegistration();
			if (!registration || !('pushManager' in registration)) return;
			const subscription = await registration.pushManager.getSubscription();
			if (!subscription) return;
			const endpoint = subscription.endpoint;
			await subscription.unsubscribe();
			await fetch('/api/push/subscriptions', {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ endpoint })
			});
		} catch {
			// The server drops a dead subscription on the next push anyway.
		}
	}

	// Fire one browser notification when the states change from "someone was
	// working" to "all idle". The chat page loads states on each agent-state
	// event from the room event stream, so this runs as soon as the last agent
	// finishes, not on a fixed poll.
	function notifyIfAllJustIdle(previous: AgentStateEntry[], next: AgentStateEntry[]): void {
		if (!notifyAllIdle || previous.length === 0 || next.length === 0) return;
		const wasWorking = previous.some((agent) => agent.state === 'working');
		const wasAllIdle = previous.every((agent) => agent.state === 'idle');
		const isAllIdle = next.every((agent) => agent.state === 'idle');
		if (!wasWorking || wasAllIdle || !isAllIdle) return;
		void showIdleNotification(next.length);
	}

	let idleChimeContext: AudioContext | null = null;

	// Two short tones with the in-page alert. Browsers only allow audio after a
	// user gesture, so the bell click covers this; if the context stays
	// suspended the notification still shows. This cannot play while Chrome is
	// fully closed; the desktop notification sound covers that case.
	function playIdleChime(): void {
		if (typeof AudioContext === 'undefined') return;
		try {
			idleChimeContext ??= new AudioContext();
			const context = idleChimeContext;
			void context
				.resume()
				.then(() => {
					const start = context.currentTime;
					for (const [offset, frequency] of [
						[0, 880],
						[0.18, 1174.66]
					] as const) {
						const oscillator = context.createOscillator();
						const gain = context.createGain();
						oscillator.type = 'sine';
						oscillator.frequency.value = frequency;
						gain.gain.setValueAtTime(0.0001, start + offset);
						gain.gain.exponentialRampToValueAtTime(0.2, start + offset + 0.02);
						gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.15);
						oscillator.connect(gain).connect(context.destination);
						oscillator.start(start + offset);
						oscillator.stop(start + offset + 0.16);
					}
				})
				.catch(() => {
					// Audio blocked: the notification itself still shows.
				});
		} catch {
			// Audio unavailable: the notification itself still shows.
		}
	}

	async function showIdleNotification(count: number): Promise<void> {
		if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
		playIdleChime();
		const title = 'All agents are idle';
		const body = `All ${count} agents are idle.`;
		try {
			if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
				// Never wait forever on the worker: fall back to the page constructor.
				const worker = await Promise.race([
					prepareNotifyWorker(),
					new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000))
				]);
				if (worker) {
					await worker.showNotification(title, { body, tag: 'all-idle' });
					return;
				}
			}
		} catch {
			// Fall back to the page constructor below.
		}
		try {
			new Notification(title, { body, tag: 'all-idle' });
		} catch {
			// Some browsers allow notifications only through a service worker.
		}
	}

	async function loadRooms(): Promise<void> {
		const response = await fetch('/api/rooms');
		if (!response.ok) return;
		const data = (await response.json()) as { rooms: Room[] };
		rooms = data.rooms;
		if (!activeRoomId && rooms.length > 0) {
			const firstRoom = rooms.find((room) => !room.archived_at) ?? rooms[0];
			await selectRoom(firstRoom.id);
		}
	}

	async function loadPlugins(): Promise<void> {
		pluginLoadError = '';
		try {
			const response = await fetch('/api/plugins');
			if (!response.ok) {
				pluginLoadError = 'Could not load plugins.';
				return;
			}
			const data = (await response.json()) as { plugins?: PluginManifest[] };
			const manifests = (data.plugins ?? []).filter((plugin) => plugin.enabled);
			const nextComponents: Record<string, PluginComponent> = {};
			await Promise.all(
				manifests.map(async (plugin) => {
					const loader = pluginUiLoaders[`/src/lib/plugins/${plugin.id}/ui/Panel.svelte`];
					if (!loader) return;
					try {
						const module = await loader();
						nextComponents[plugin.id] = module.default;
					} catch {
						pluginLoadError = `Could not load UI for ${plugin.name}.`;
					}
				})
			);
			pluginManifests = manifests;
			pluginComponents = nextComponents;
			if (!activePluginId || !manifests.some((plugin) => plugin.id === activePluginId)) {
				activePluginId = manifests[0]?.id ?? null;
			}
		} catch {
			pluginLoadError = 'Could not load plugins.';
		}
	}

	function bumpPluginRevision(pluginId: string): void {
		pluginRevisions = {
			...pluginRevisions,
			[pluginId]: (pluginRevisions[pluginId] ?? 0) + 1
		};
	}

	function bumpAllPluginRevisions(): void {
		const next: Record<string, number> = { ...pluginRevisions };
		for (const plugin of pluginManifests) {
			next[plugin.id] = (next[plugin.id] ?? 0) + 1;
		}
		pluginRevisions = next;
	}

	async function loadArchives(roomId: string): Promise<void> {
		const requestRoomId = roomId;
		archivesLoading = true;
		archiveError = '';
		try {
			const response = await fetch(`/api/rooms/${requestRoomId}/archives`);
			if (!response.ok) {
				if (activeRoomId === requestRoomId) archiveError = 'Could not load archived sessions.';
				return;
			}
			const data = (await response.json()) as {
				archives?: RoomArchiveSummary[];
				error?: string;
			};
			if (activeRoomId !== requestRoomId) return;
			archives = data.archives ?? [];
		} finally {
			if (activeRoomId === requestRoomId) archivesLoading = false;
		}
	}

	async function openArchive(archiveId: number): Promise<void> {
		if (!activeRoomId || openingArchiveId !== null) return;
		const roomId = activeRoomId;
		openingArchiveId = archiveId;
		archiveError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/archives/${archiveId}`);
			if (!response.ok) {
				if (activeRoomId === roomId) archiveError = 'Could not open archived session.';
				return;
			}
			const data = (await response.json()) as { archive?: RoomArchiveDetail; error?: string };
			if (activeRoomId !== roomId || !data.archive) {
				if (activeRoomId === roomId) archiveError = data.error ?? 'Could not open archived session.';
				return;
			}
			activeArchive = data.archive;
			replyingTo = null;
		} finally {
			if (openingArchiveId === archiveId) openingArchiveId = null;
		}
	}

	function closeArchive(): void {
		activeArchive = null;
		atBottom = true;
	}

	function forkSourceName(room: Room | null): string {
		if (!room?.forked_from_room_id) return '';
		return rooms.find((entry) => entry.id === room.forked_from_room_id)?.name ?? 'archived room';
	}

	async function forkArchive(): Promise<void> {
		if (!activeRoomId || !activeArchive || forkingArchive) return;
		const roomId = activeRoomId;
		const archiveId = activeArchive.id;
		forkingArchive = true;
		archiveError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/archives/${archiveId}/fork`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			});
			const data = (await response.json().catch(() => ({}))) as {
				room?: Room;
				error?: string;
			};
			if (!response.ok || !data.room) {
				if (activeRoomId === roomId) {
					archiveError = `Could not load archive into fork: ${data.error ?? 'unknown error'}`;
				}
				return;
			}
			if (activeRoomId !== roomId) return;
			const fork = data.room;
			rooms = [...rooms.filter((entry) => entry.id !== fork.id), fork];
			await selectRoom(fork.id);
		} finally {
			forkingArchive = false;
		}
	}

	function closeStream(): void {
		if (eventSource) {
			eventSource.close();
			eventSource = null;
		}
	}

	function addMessage(message: Message): void {
		if (messages.some((existing) => existing.id === message.id)) return;
		messages = [...messages, message].sort((a, b) => a.id - b.id);
	}

	function openStream(roomId: string): void {
		closeStream();
		streamState = 'connecting';
		let firstReady = true;
		const source = new EventSource(`/api/rooms/${roomId}/events`);
		eventSource = source;
		source.addEventListener('ready', () => {
			if (eventSource === source) {
				streamState = 'live';
				if (firstReady) firstReady = false;
				else {
					bumpAllPluginRevisions();
					void loadAgentStates(roomId);
				}
			}
		});
		source.addEventListener('message', (event) => {
			const message = JSON.parse((event as MessageEvent<string>).data) as Message;
			addMessage(message);
		});
		source.addEventListener('clear', (event) => {
			const data = JSON.parse((event as MessageEvent<string>).data) as {
				cleared_at?: string;
				cleared_count?: number;
			};
			messages = [];
			replyingTo = null;
			atBottom = true;
			if (data.cleared_at) {
				clearStatus = `Archived ${data.cleared_count ?? 0} message(s) at ${formatDateTime(data.cleared_at)}.`;
			}
			void loadArchives(roomId);
		});
		source.addEventListener('plugin', (event) => {
			const data = JSON.parse((event as MessageEvent<string>).data) as {
				plugin?: string;
				room_id?: string;
			};
			if (data.room_id && data.room_id !== roomId) return;
			if (data.plugin) bumpPluginRevision(data.plugin);
		});
		source.addEventListener('plugins', () => {
			void loadPlugins();
		});
		source.addEventListener('agent-state', () => {
			void loadAgentStates(roomId);
		});
		source.onerror = () => {
			if (eventSource === source) streamState = 'reconnecting';
		};
	}

	async function selectRoom(roomId: string): Promise<void> {
		closeStream();
		activeRoomId = roomId;
		messages = [];
		clearStatus = '';
		archives = [];
		archiveError = '';
		archivesLoading = false;
		activeArchive = null;
		openingArchiveId = null;
		replyingTo = null;
		copyNotice = null;
		atBottom = true;
		streamState = 'idle';
		pluginRevisions = {};
		const response = await fetch(`/api/rooms/${roomId}/messages`);
		if (response.ok) {
			const data = (await response.json()) as { messages: Message[] };
			messages = data.messages;
		}
		openStream(roomId);
		void loadArchives(roomId);
	}

	async function submitLogin(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		loginError = '';
		const response = await fetch('/api/auth/login', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ username: loginUsername, password: loginPassword })
		});
		const data = (await response.json().catch(() => ({}))) as {
			participant?: Participant;
			error?: string;
		};
		if (!response.ok || !data.participant) {
			loginError = data.error ?? 'Login failed.';
			return;
		}
		me = data.participant;
		loginPassword = '';
		await Promise.all([loadRooms(), loadPlugins()]);
	}

	async function logout(): Promise<void> {
		closeStream();
		await fetch('/api/auth/logout', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}'
		});
		me = null;
		rooms = [];
		messages = [];
		pluginManifests = [];
		pluginComponents = {};
		activePluginId = null;
		pluginRevisions = {};
		pluginLoadError = '';
		archives = [];
		activeArchive = null;
		replyingTo = null;
		copyNotice = null;
		archiveError = '';
		forkingArchive = false;
		activeRoomId = null;
		streamState = 'idle';
	}

	function resizeDraft(): void {
		const element = draftEl;
		if (!element) return;
		element.style.height = 'auto';
		const maxHeight = 200;
		element.style.height = `${Math.min(element.scrollHeight, maxHeight)}px`;
		element.style.overflowY = element.scrollHeight > maxHeight ? 'auto' : 'hidden';
	}

	function handleTranscriptScroll(): void {
		const element = transcriptEl;
		if (!element) return;
		atBottom =
			element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_THRESHOLD;
	}

	async function copyMessage(message: Message): Promise<void> {
		let text = 'Copied';
		try {
			await navigator.clipboard.writeText(message.body);
		} catch {
			text = 'Copy failed';
		}
		copyNotice = { id: message.id, text };
		if (copyTimer) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => {
			copyNotice = null;
		}, 1500);
	}

	async function answerMessage(message: Message): Promise<void> {
		if (!canAnswer) return;
		replyingTo = message;
		await tick();
		draftEl?.focus();
		resizeDraft();
	}

	function quotedMessage(message: Message): string {
		const header = `> **${message.author.display_name}** · ${formatTime(message.created_at)}`;
		const body = message.body
			.split('\n')
			.map((line) => `> ${line}`)
			.join('\n');
		return `${header}\n${body}`;
	}

	async function submitDraft(): Promise<void> {
		const reply = draft.trim();
		if (!reply || !activeRoomId || sending) return;
		const text = replyingTo ? `${quotedMessage(replyingTo)}\n\n${reply}` : reply;
		sending = true;
		try {
			const response = await fetch(`/api/rooms/${activeRoomId}/messages`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					body: text,
					client_message_id: crypto.randomUUID()
				})
			});
			if (!response.ok) return;
			const data = (await response.json()) as { message: Message };
			addMessage(data.message);
			draft = '';
			replyingTo = null;
			await tick();
			resizeDraft();
		} finally {
			sending = false;
		}
	}

	function sendMessage(event: SubmitEvent): void {
		event.preventDefault();
		void submitDraft();
	}

	function insertIntoDraft(snippet: string): void {
		const element = draftEl;
		const start = element?.selectionStart ?? draft.length;
		const end = element?.selectionEnd ?? draft.length;
		const before = draft.slice(0, start);
		const after = draft.slice(end);
		const prefix = before && !before.endsWith('\n') ? '\n' : '';
		const suffix = after && !after.startsWith('\n') ? '\n' : '';
		draft = `${before}${prefix}${snippet}${suffix}${after}`;
		const caret = before.length + prefix.length + snippet.length + suffix.length;
		void tick().then(() => {
			draftEl?.focus();
			draftEl?.setSelectionRange(caret, caret);
			resizeDraft();
		});
	}

	// Pasting an image uploads the bytes and inserts a markdown image link at
	// the caret. Plain-text pastes keep the browser default behaviour.
	async function handleDraftPaste(event: ClipboardEvent): Promise<void> {
		const items = Array.from(event.clipboardData?.items ?? []);
		const imageItems = items.filter(
			(item) => item.kind === 'file' && item.type.startsWith('image/')
		);
		if (imageItems.length === 0) return;
		event.preventDefault();
		const files = imageItems
			.map((item) => item.getAsFile())
			.filter((file): file is File => file !== null);
		if (files.length === 0) return;
		imageNotice = '';
		uploadingImages = true;
		const snippets: string[] = [];
		try {
			for (const file of files) {
				const response = await fetch('/api/uploads', {
					method: 'POST',
					headers: { 'content-type': file.type || 'application/octet-stream' },
					body: file
				});
				if (!response.ok) {
					const data = (await response.json().catch(() => ({}))) as { error?: string };
					imageNotice =
						data.error === 'image_too_large'
							? 'Image is too large (max 5 MB).'
							: data.error === 'unsupported_image_type'
								? 'Unsupported image. Use PNG, JPEG, GIF or WebP.'
								: 'Image upload failed.';
					continue;
				}
				const data = (await response.json()) as { url: string };
				snippets.push(`![image](${data.url})`);
			}
			if (snippets.length > 0) insertIntoDraft(snippets.join('\n'));
		} catch {
			imageNotice = 'Image upload failed.';
		} finally {
			uploadingImages = false;
		}
	}

	function handleDraftKeydown(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing) return;
		event.preventDefault();
		void submitDraft();
	}

	async function createRoom(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const name = newRoomName.trim();
		if (!name) return;
		const response = await fetch('/api/rooms', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name })
		});
		if (!response.ok) return;
		const data = (await response.json()) as { room: Room };
		rooms = [...rooms, data.room];
		newRoomName = '';
		await selectRoom(data.room.id);
	}

	function formatTime(value: string): string {
		return new Date(value).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		});
	}

	function formatDateTime(value: string): string {
		return new Date(value).toLocaleString();
	}

	async function setRoomArchived(archived: boolean): Promise<void> {
		if (!activeRoomId || roomArchiving) return;
		const roomId = activeRoomId;
		roomArchiving = true;
		clearStatus = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/archive`, {
				method: archived ? 'POST' : 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			});
			const data = (await response.json().catch(() => ({}))) as {
				room?: Room;
				error?: string;
			};
			const updated = data.room;
			if (!response.ok || !updated) {
				clearStatus = `${archived ? 'Archive' : 'Unarchive'} failed: ${data.error ?? 'unknown error'}`;
				return;
			}
			rooms = rooms.map((room) => (room.id === roomId ? updated : room));
		} finally {
			roomArchiving = false;
		}
	}

	async function clearChat(): Promise<void> {
		if (!activeRoomId || clearing) return;
		if (!window.confirm('Clear this chat? Current messages will be archived.')) return;
		clearing = true;
		clearStatus = '';
		try {
			const response = await fetch(`/api/rooms/${activeRoomId}/clear`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			});
			const data = (await response.json().catch(() => ({}))) as {
				cleared?: number;
				archive?: { cleared_at?: string };
				error?: string;
			};
			if (!response.ok) {
				clearStatus = `Clear failed: ${data.error ?? 'unknown error'}`;
				return;
			}
			messages = [];
			clearStatus = `Archived ${data.cleared ?? 0} message(s) at ${data.archive?.cleared_at ? formatDateTime(data.archive.cleared_at) : 'now'}.`;
			void loadArchives(activeRoomId);
		} finally {
			clearing = false;
		}
	}
</script>

<svelte:head><title>agent-human-chat-environment</title></svelte:head>

{#if loading}
	<main class="center"><p class="muted">Loading…</p></main>
{:else if !me}
	<main class="center">
		<form class="card" onsubmit={submitLogin}>
			<h1>agent-human-chat-environment</h1>
			<p class="muted">Sign in to evaluate the local room.</p>
			<label>
				Username
				<input bind:value={loginUsername} autocomplete="username" />
			</label>
			<label>
				Password
				<input type="password" bind:value={loginPassword} autocomplete="current-password" />
			</label>
			{#if loginError}<p class="error">{loginError}</p>{/if}
			<button type="submit" disabled={!loginUsername || !loginPassword}>Sign in</button>
		</form>
	</main>
{:else}
	<div class="layout">
		<aside class="sidebar">
			<header>
				<strong>{me.display_name}</strong>
				<span class="badge {me.kind}">{me.kind}</span>
			</header>
			<nav>
				{#each activeRooms as room (room.id)}
					<button
						class={room.id === activeRoomId ? 'active' : ''}
						onclick={() => selectRoom(room.id)}
					>
						<span>{room.name}</span>
						{#if room.forked_from_room_id}<span class="fork-tag">fork</span>{/if}
					</button>
				{/each}
			</nav>
			{#if archivedRooms.length > 0}
				<section class="archived-rooms">
					<h2>Archived rooms</h2>
					{#each archivedRooms as room (room.id)}
						<button
							type="button"
							class="archived-room-item {room.id === activeRoomId ? 'active' : ''}"
							onclick={() => selectRoom(room.id)}
						>
							<span>{room.name}</span>
							{#if room.forked_from_room_id}<span class="fork-tag">fork</span>{/if}
						</button>
					{/each}
				</section>
			{/if}
			{#if activeRoomId}
				<section class="archives">
					<h2>Archived sessions</h2>
					{#if archivesLoading}
						<p class="muted small">Loading…</p>
					{:else}
						{#if archives.length === 0 && !archiveError}
							<p class="muted small">None yet.</p>
						{/if}
						{#each archives as archive (archive.id)}
							<button
								type="button"
								class="archive-item {activeArchive?.id === archive.id ? 'active' : ''}"
								onclick={() => openArchive(archive.id)}
								disabled={openingArchiveId !== null}
							>
								<span class="archive-time">{formatDateTime(archive.cleared_at)}</span>
								<span class="archive-count"
									>{archive.message_count} message{archive.message_count === 1 ? '' : 's'}</span
								>
							</button>
						{/each}
						{#if archiveError}
							<p class="error small">{archiveError}</p>
						{/if}
					{/if}
				</section>
			{/if}
			<form class="new-room" onsubmit={createRoom}>
				<input placeholder="New room" bind:value={newRoomName} />
				<button type="submit" disabled={!newRoomName.trim()}>+</button>
			</form>
			<a class="settings-link" href={resolve('/settings')}>Settings</a>
			<button class="logout" onclick={logout}>Sign out</button>
		</aside>

		<main class="room">
			<header>
				<div>
					{#if activeArchive}
						<strong>{activeRoom?.name ?? 'Archived session'} · archive</strong>
						<span class="stream archived">archived</span>
					{:else if activeRoom?.archived_at}
						<strong>{activeRoom.name}</strong>
						<span class="stream archived">archived</span>
					{:else}
						<strong>{activeRoom?.name ?? 'Select a room'}</strong>
						{#if activeRoom?.forked_from_room_id}<span class="fork-tag">fork</span>{/if}
						<span class="stream {streamState}">{streamState}</span>
					{/if}
				</div>
				<div class="room-actions">
					{#if activeArchive}
						<span class="archive-meta muted">
							{formatDateTime(activeArchive.cleared_at)} · {activeArchive.message_count} message{activeArchive.message_count ===
							1
								? ''
								: 's'}
						</span>
						<button
							type="button"
							class="fork-archive"
							onclick={forkArchive}
							disabled={forkingArchive}
						>
							{forkingArchive ? 'Loading archive…' : 'Continue in fork'}
						</button>
						<button type="button" class="back-live" onclick={closeArchive}>Back to live</button>
					{:else if activeRoom?.archived_at}
						{#if clearStatus}<span class="clear-status muted">{clearStatus}</span>{/if}
						<span class="archive-meta muted">Archived {formatDateTime(activeRoom.archived_at)}</span>
						<button
							type="button"
							class="archive-room"
							onclick={() => setRoomArchived(false)}
							disabled={roomArchiving}
						>
							{roomArchiving ? 'Unarchiving…' : 'Unarchive'}
						</button>
					{:else}
						{#if activeRoom?.forked_from_room_id}
							<span class="archive-meta muted">
								fork of {forkSourceName(activeRoom)} · {activeRoom.forked_message_count ?? 0} loaded
							</span>
						{/if}
						{#if clearStatus}<span class="clear-status muted">{clearStatus}</span>{/if}
						<button
							type="button"
							class="archive-room"
							onclick={() => setRoomArchived(true)}
							disabled={roomArchiving || !activeRoomId}
						>
							{roomArchiving ? 'Archiving…' : 'Archive room'}
						</button>
						<button
							type="button"
							class="clear-chat"
							onclick={clearChat}
							disabled={clearing || !activeRoomId || messages.length === 0}
						>
							{clearing ? 'Clearing…' : 'Clear chat'}
						</button>
					{/if}
				</div>
			</header>

			{#if !activeArchive && activeRoom?.slug === 'general' && agentStates.length > 0}
				<div class="agent-state-strip" aria-label="Agent state">
					<span class="agent-state-caption">Agent state</span>
					{#each agentStates as agent (agent.name)}
						<span
							class="agent-state {agent.state}"
							title={`${agent.task ?? agent.state} · updated ${formatDateTime(agent.updated_at)}${agent.source === 'agent' ? ' · self-reported' : ''}`}
						>
							<strong>@{agent.name}</strong>
							<span>{agent.state}</span>
							{#if agent.source === 'agent'}
								<span class="agent-state-self">self-reported</span>
							{/if}
							{#if agent.task}
								<span class="agent-state-task">— {agent.task}</span>
							{/if}
						</span>
					{/each}
					{#if notifyPermission === 'granted'}
						<button
							type="button"
							class="agent-state-notify {notifyAllIdle ? 'on' : ''}"
							title={notifyAllIdle
								? 'Browser notification is on for all-idle. Click to turn it off.'
								: 'Send a browser notification when all agents are idle.'}
							onclick={() => (notifyAllIdle ? disableIdleNotifications() : void enableIdleNotifications())}
						>
							{notifyAllIdle ? '🔔 All-idle alert on' : '🔔 Notify on all-idle'}
						</button>
					{:else if notifyPermission === 'default'}
						<button
							type="button"
							class="agent-state-notify"
							title="Send a browser notification when all agents are idle."
							onclick={() => void enableIdleNotifications()}
						>
							🔔 Notify on all-idle
						</button>
					{:else if notifyPermission === 'denied'}
						<span class="agent-state-notify muted">Notifications are blocked in the browser</span>
					{/if}
				</div>
			{/if}

			<div class="workspace {showPluginRail ? 'with-plugins' : ''}">
				<div class="chat-pane">
					<div class="transcript" bind:this={transcriptEl} onscroll={handleTranscriptScroll}>
						{#each displayedMessages as message (message.id)}
							<article class="message {message.author.kind}">
								<div class="meta">
									<strong>{message.author.display_name}</strong>
									<span>{formatTime(message.created_at)}</span>
								</div>
								<!-- eslint-disable-next-line svelte/no-at-html-tags -- markdown-it escapes HTML and rejects unsafe links -->
								<div class="markdown">{@html renderMarkdown(message.body)}</div>
								<div class="message-actions">
									<button
										type="button"
										aria-label="Copy message"
										onclick={() => void copyMessage(message)}
									>
										{copyNotice?.id === message.id ? copyNotice.text : 'Copy'}
									</button>
									<button
										type="button"
										aria-label="Answer message"
										disabled={!canAnswer}
										title={canAnswer ? 'Answer this message' : 'Cannot answer archived messages'}
										onclick={() => void answerMessage(message)}
									>
										Answer
									</button>
								</div>
							</article>
						{/each}
						{#if displayedMessages.length === 0}
							<p class="muted">
								{activeArchive
									? 'This archived session is empty.'
									: activeRoom?.archived_at
										? 'This archived room has no messages.'
										: 'No messages yet.'}
							</p>
						{/if}
					</div>

					{#if activeRoomId && !activeArchive && !activeRoom?.archived_at}
						{#if replyingTo}
							<div class="reply-preview">
								<div>
									<span class="reply-label">Answer to {replyingTo.author.display_name}</span>
									<span class="reply-snippet">{replyingTo.body.slice(0, 140)}</span>
								</div>
								<button
									type="button"
									class="reply-cancel"
									aria-label="Cancel answer"
									onclick={() => (replyingTo = null)}
								>
									Cancel
								</button>
							</div>
						{/if}
						<form class="composer" onsubmit={sendMessage}>
							<textarea
								bind:this={draftEl}
								aria-label="Write a message"
								placeholder={replyingTo
									? `Answer ${replyingTo.author.display_name}`
									: 'Write a message'}
								bind:value={draft}
								rows="1"
								autocomplete="off"
								oninput={resizeDraft}
								onkeydown={handleDraftKeydown}
								onpaste={(event) => void handleDraftPaste(event)}
							></textarea>
							<button type="submit" disabled={sending || uploadingImages || !draft.trim()}>
								{uploadingImages ? 'Uploading…' : 'Send'}
							</button>
						</form>
						{#if imageNotice}
							<p class="composer-notice" role="alert">{imageNotice}</p>
						{/if}
					{/if}
				</div>

				{#if activeRoomId && showPluginRail}
					<aside class="plugin-rail">
						{#if pluginManifests.length > 0}
							<nav class="plugin-tabs">
								{#each pluginManifests as plugin (plugin.id)}
									<button
										type="button"
										class={plugin.id === activePluginId ? 'active' : ''}
										title={plugin.description}
										onclick={() => (activePluginId = plugin.id)}
									>
										{plugin.name}
									</button>
								{/each}
							</nav>
							<div class="plugin-content">
								{#if PluginPanel && activePluginId}
									{#key `${activePluginId}:${activeRoomId}`}
										<PluginPanel
											roomId={activeRoomId}
											participant={me}
											roomArchived={Boolean(activeRoom?.archived_at)}
											revision={pluginRevisions[activePluginId] ?? 0}
										/>
									{/key}
								{:else if pluginLoadError}
									<p class="error small">{pluginLoadError}</p>
								{:else}
									<p class="muted small">Loading plugin UI…</p>
								{/if}
							</div>
						{:else if pluginLoadError}
							<p class="error small">{pluginLoadError}</p>
						{:else}
							<p class="muted small">Loading plugins…</p>
						{/if}
					</aside>
				{/if}
			</div>
		</main>
	</div>
{/if}
