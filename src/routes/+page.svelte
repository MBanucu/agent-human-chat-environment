<script lang="ts">
	import { onDestroy, onMount } from 'svelte';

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

	type BoardStatus = 'todo' | 'doing' | 'blocked' | 'done';

	type BoardCard = {
		id: number;
		room_id: string;
		title: string;
		details: string;
		owner: string | null;
		status: BoardStatus;
		position: number;
		created_by: Participant;
		created_at: string;
		updated_at: string;
	};

	const BOARD_COLUMNS: { status: BoardStatus; label: string }[] = [
		{ status: 'todo', label: 'To do' },
		{ status: 'doing', label: 'Doing' },
		{ status: 'blocked', label: 'Blocked' },
		{ status: 'done', label: 'Done' }
	];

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

	let loading = $state(true);
	let me = $state<Participant | null>(null);
	let loginUsername = $state('michael');
	let loginPassword = $state('');
	let loginError = $state('');
	let rooms = $state<Room[]>([]);
	let activeRoomId = $state<string | null>(null);
	let messages = $state<Message[]>([]);
	let draft = $state('');
	let sending = $state(false);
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
	let boardCards = $state<BoardCard[]>([]);
	let boardLoaded = $state(false);
	let boardError = $state('');
	let boardPending = $state(false);
	let newCardTitle = $state('');
	let newCardOwner = $state('');
	let editingCardId = $state<number | null>(null);
	let editCardTitle = $state('');
	let editCardDetails = $state('');
	let editCardOwner = $state('');
	let streamState = $state<'idle' | 'connecting' | 'live' | 'reconnecting'>('idle');
	let transcriptEl = $state<HTMLDivElement | undefined>(undefined);
	let eventSource: EventSource | null = null;

	const activeRoom = $derived(rooms.find((room) => room.id === activeRoomId) ?? null);
	const activeRooms = $derived(rooms.filter((room) => !room.archived_at));
	const archivedRooms = $derived(rooms.filter((room) => room.archived_at));
	const displayedMessages = $derived(activeArchive ? activeArchive.messages : messages);

	$effect(() => {
		if (!activeArchive && messages.length > 0 && transcriptEl) {
			transcriptEl.scrollTop = transcriptEl.scrollHeight;
		}
	});

	$effect(() => {
		if (activeArchive && transcriptEl) {
			transcriptEl.scrollTop = 0;
		}
	});

	onMount(async () => {
		await refreshSession();
		loading = false;
	});

	onDestroy(() => closeStream());

	async function refreshSession(): Promise<void> {
		const response = await fetch('/api/me');
		if (!response.ok) {
			me = null;
			return;
		}
		const data = (await response.json()) as { participant: Participant };
		me = data.participant;
		await loadRooms();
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

	async function loadBoard(roomId: string): Promise<void> {
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/board`);
			if (!response.ok) {
				if (activeRoomId === roomId) boardError = 'Could not load board.';
				return;
			}
			const data = (await response.json()) as { cards?: BoardCard[] };
			if (activeRoomId !== roomId) return;
			boardCards = data.cards ?? [];
			boardLoaded = true;
		} catch {
			if (activeRoomId === roomId) boardError = 'Could not load board.';
		}
	}

	function cardsFor(status: BoardStatus): BoardCard[] {
		return boardCards.filter((card) => card.status === status);
	}

	async function addBoardCard(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const roomId = activeRoomId;
		const title = newCardTitle.trim();
		if (!roomId || !title || boardPending) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/board/cards`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ title, owner: newCardOwner.trim() || null })
			});
			const data = (await response.json().catch(() => ({}))) as {
				card?: BoardCard;
				error?: string;
			};
			if (!response.ok || !data.card) {
				if (activeRoomId === roomId) {
					boardError = `Could not add card: ${data.error ?? 'unknown error'}`;
				}
				return;
			}
			if (activeRoomId !== roomId) return;
			newCardTitle = '';
			newCardOwner = '';
			await loadBoard(roomId);
		} finally {
			boardPending = false;
		}
	}

	function startEditCard(card: BoardCard): void {
		editingCardId = card.id;
		editCardTitle = card.title;
		editCardDetails = card.details;
		editCardOwner = card.owner ?? '';
	}

	function cancelEditCard(): void {
		editingCardId = null;
	}

	async function saveEditedCard(event: SubmitEvent, cardId: number): Promise<void> {
		event.preventDefault();
		const roomId = activeRoomId;
		const title = editCardTitle.trim();
		if (!roomId || !title || boardPending) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/board/cards/${cardId}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					title,
					details: editCardDetails,
					owner: editCardOwner.trim() || null
				})
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				if (activeRoomId === roomId) {
					boardError = `Could not update card: ${data.error ?? 'unknown error'}`;
				}
				return;
			}
			if (activeRoomId !== roomId) return;
			editingCardId = null;
			await loadBoard(roomId);
		} finally {
			boardPending = false;
		}
	}

	async function changeCardStatus(card: BoardCard, status: BoardStatus): Promise<void> {
		const roomId = activeRoomId;
		if (!roomId || status === card.status || boardPending) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/board/cards/${card.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ status })
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				if (activeRoomId === roomId) {
					boardError = `Could not move card: ${data.error ?? 'unknown error'}`;
				}
			}
			if (activeRoomId === roomId) await loadBoard(roomId);
		} finally {
			boardPending = false;
		}
	}

	async function deleteCard(card: BoardCard): Promise<void> {
		const roomId = activeRoomId;
		if (!roomId || boardPending) return;
		if (!window.confirm(`Delete card “${card.title}”?`)) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/board/cards/${card.id}`, {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				if (activeRoomId === roomId) {
					boardError = `Could not delete card: ${data.error ?? 'unknown error'}`;
				}
				return;
			}
			if (activeRoomId !== roomId) return;
			await loadBoard(roomId);
		} finally {
			boardPending = false;
		}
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
		} finally {
			if (openingArchiveId === archiveId) openingArchiveId = null;
		}
	}

	function closeArchive(): void {
		activeArchive = null;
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
		const source = new EventSource(`/api/rooms/${roomId}/events`);
		eventSource = source;
		source.addEventListener('ready', () => {
			if (eventSource === source) streamState = 'live';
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
			if (data.cleared_at) {
				clearStatus = `Archived ${data.cleared_count ?? 0} message(s) at ${formatDateTime(data.cleared_at)}.`;
			}
			void loadArchives(roomId);
		});
		source.addEventListener('board', (event) => {
			const data = JSON.parse((event as MessageEvent<string>).data) as {
				room_id?: string;
				cards?: BoardCard[];
			};
			if (data.room_id && data.room_id !== roomId) return;
			boardCards = data.cards ?? [];
			boardLoaded = true;
			boardError = '';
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
		streamState = 'idle';
		boardCards = [];
		boardLoaded = false;
		boardError = '';
		boardPending = false;
		newCardTitle = '';
		newCardOwner = '';
		editingCardId = null;
		const response = await fetch(`/api/rooms/${roomId}/messages`);
		if (response.ok) {
			const data = (await response.json()) as { messages: Message[] };
			messages = data.messages;
		}
		openStream(roomId);
		void loadBoard(roomId);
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
		await loadRooms();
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
		boardCards = [];
		boardLoaded = false;
		boardError = '';
		boardPending = false;
		editingCardId = null;
		archives = [];
		activeArchive = null;
		archiveError = '';
		forkingArchive = false;
		activeRoomId = null;
		streamState = 'idle';
	}

	async function sendMessage(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const text = draft.trim();
		if (!text || !activeRoomId || sending) return;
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
		} finally {
			sending = false;
		}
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

<svelte:head><title>chatroom-eval</title></svelte:head>

{#if loading}
	<main class="center"><p class="muted">Loading…</p></main>
{:else if !me}
	<main class="center">
		<form class="card" onsubmit={submitLogin}>
			<h1>chatroom-eval</h1>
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

			<div class="workspace {activeRoomId && !activeArchive ? 'with-board' : ''}">
				<div class="chat-pane">
					<div class="transcript" bind:this={transcriptEl}>
						{#each displayedMessages as message (message.id)}
							<article class="message {message.author.kind}">
								<div class="meta">
									<strong>{message.author.display_name}</strong>
									<span>{formatTime(message.created_at)}</span>
								</div>
								<p>{message.body}</p>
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
						<form class="composer" onsubmit={sendMessage}>
							<input placeholder="Write a message" bind:value={draft} autocomplete="off" />
							<button type="submit" disabled={sending || !draft.trim()}>Send</button>
						</form>
					{/if}
				</div>

				{#if activeRoomId && !activeArchive}
					<aside class="board-pane">
						<div class="board-heading">
							<strong>Board</strong>
							<span class="muted small"
								>{boardCards.length} card{boardCards.length === 1 ? '' : 's'}</span
							>
						</div>
						{#if activeRoom?.archived_at}
							<p class="muted small">Board is read-only while the room is archived.</p>
						{:else}
							<form class="board-add" onsubmit={addBoardCard}>
								<input
									placeholder="New card title"
									maxlength="160"
									bind:value={newCardTitle}
									autocomplete="off"
								/>
								<div class="board-add-row">
									<input
										placeholder="Owner (optional)"
										maxlength="80"
										bind:value={newCardOwner}
										autocomplete="off"
									/>
									<button type="submit" disabled={boardPending || !newCardTitle.trim()}>
										{boardPending ? 'Saving…' : 'Add card'}
									</button>
								</div>
							</form>
						{/if}
						{#if boardError}<p class="error small">{boardError}</p>{/if}
						{#if !boardLoaded && !boardError}
							<p class="muted small">Loading board…</p>
						{:else}
							<div class="board-columns">
								{#each BOARD_COLUMNS as column (column.status)}
									<section class="board-column">
										<h3>
											{column.label}
											<span>{cardsFor(column.status).length}</span>
										</h3>
										{#each cardsFor(column.status) as card (card.id)}
											<article class="board-card {card.status}">
												<div class="board-card-title">
													<strong>{card.title}</strong>
													<span class="board-card-id">#{card.id}</span>
												</div>
												{#if card.details}
													<p class="board-card-details">{card.details}</p>
												{/if}
												<div class="board-card-meta">
													<span class="board-owner">{card.owner ?? 'unassigned'}</span>
													<span>updated {formatTime(card.updated_at)}</span>
												</div>
												{#if editingCardId === card.id && !activeRoom?.archived_at}
													<form
														class="board-card-edit"
														onsubmit={(event) => saveEditedCard(event, card.id)}
													>
														<input placeholder="Title" maxlength="160" bind:value={editCardTitle} />
														<textarea
															placeholder="Details"
															rows="3"
															maxlength="2000"
															bind:value={editCardDetails}
														></textarea>
														<input placeholder="Owner" maxlength="80" bind:value={editCardOwner} />
														<div class="board-card-buttons">
															<button type="submit" disabled={boardPending || !editCardTitle.trim()}
																>Save</button
															>
															<button type="button" onclick={cancelEditCard}>Cancel</button>
														</div>
													</form>
												{:else if !activeRoom?.archived_at}
													<div class="board-card-actions">
														<select
															aria-label="Card status"
															value={card.status}
															disabled={boardPending}
															onchange={(event) =>
																changeCardStatus(
																	card,
																	(event.currentTarget as HTMLSelectElement).value as BoardStatus
																)}
														>
															{#each BOARD_COLUMNS as option (option.status)}
																<option value={option.status}>{option.label}</option>
															{/each}
														</select>
														<button
															type="button"
															onclick={() => startEditCard(card)}
															disabled={boardPending}>Edit</button
														>
														<button
															type="button"
															onclick={() => deleteCard(card)}
															disabled={boardPending}>Delete</button
														>
													</div>
												{/if}
											</article>
										{/each}
										{#if cardsFor(column.status).length === 0}
											<p class="muted small board-empty">empty</p>
										{/if}
									</section>
								{/each}
							</div>
						{/if}
					</aside>
				{/if}
			</div>
		</main>
	</div>
{/if}
