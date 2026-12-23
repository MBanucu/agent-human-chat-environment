<script lang="ts">
	import type { PluginPanelProps } from '../../../plugin-ui';

	const { roomId, roomArchived, revision }: PluginPanelProps = $props();

	type BoardStatus = 'todo' | 'doing' | 'blocked' | 'done';

	type BoardCard = {
		id: number;
		room_id: string;
		title: string;
		details: string;
		owner: string | null;
		status: BoardStatus;
		position: number;
		created_by: {
			id: string;
			username: string;
			display_name: string;
			kind: string;
		};
		created_at: string;
		updated_at: string;
	};

	const BOARD_COLUMNS: { status: BoardStatus; label: string }[] = [
		{ status: 'todo', label: 'To do' },
		{ status: 'doing', label: 'Doing' },
		{ status: 'blocked', label: 'Blocked' },
		{ status: 'done', label: 'Done' }
	];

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
	let loadSeq = 0;

	$effect(() => {
		void loadBoard(roomId, revision);
	});

	async function loadBoard(targetRoomId = roomId, loadRevision = revision): Promise<void> {
		const seq = ++loadSeq;
		void loadRevision;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${targetRoomId}/plugins/board`);
			if (seq !== loadSeq) return;
			if (!response.ok) {
				boardError = 'Could not load board.';
				return;
			}
			const data = (await response.json()) as { cards?: BoardCard[] };
			if (seq !== loadSeq) return;
			boardCards = data.cards ?? [];
			boardLoaded = true;
		} catch {
			if (seq === loadSeq) boardError = 'Could not load board.';
		}
	}

	function cardsFor(status: BoardStatus): BoardCard[] {
		return boardCards.filter((card) => card.status === status);
	}

	function formatTime(value: string): string {
		return new Date(value).toLocaleTimeString([], {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit'
		});
	}

	async function addBoardCard(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const title = newCardTitle.trim();
		if (!title || boardPending || roomArchived) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/board/cards`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ title, owner: newCardOwner.trim() || null })
			});
			const data = (await response.json().catch(() => ({}))) as {
				card?: BoardCard;
				error?: string;
			};
			if (!response.ok || !data.card) {
				boardError = `Could not add card: ${data.error ?? 'unknown error'}`;
				return;
			}
			newCardTitle = '';
			newCardOwner = '';
			await loadBoard();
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
		const title = editCardTitle.trim();
		if (!title || boardPending || roomArchived) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/board/cards/${cardId}`, {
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
				boardError = `Could not update card: ${data.error ?? 'unknown error'}`;
				return;
			}
			editingCardId = null;
			await loadBoard();
		} finally {
			boardPending = false;
		}
	}

	async function changeCardStatus(card: BoardCard, status: BoardStatus): Promise<void> {
		if (status === card.status || boardPending || roomArchived) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/board/cards/${card.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ status })
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				boardError = `Could not move card: ${data.error ?? 'unknown error'}`;
			}
			await loadBoard();
		} finally {
			boardPending = false;
		}
	}

	async function deleteCard(card: BoardCard): Promise<void> {
		if (boardPending || roomArchived) return;
		if (!window.confirm(`Delete card “${card.title}”?`)) return;
		boardPending = true;
		boardError = '';
		try {
			const response = await fetch(`/api/rooms/${roomId}/plugins/board/cards/${card.id}`, {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) {
				boardError = `Could not delete card: ${data.error ?? 'unknown error'}`;
				return;
			}
			await loadBoard();
		} finally {
			boardPending = false;
		}
	}
</script>

<div class="board-plugin">
	<div class="board-heading">
		<span class="muted small"
			>{boardCards.length} card{boardCards.length === 1 ? '' : 's'}</span
		>
	</div>
	{#if roomArchived}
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
							{#if editingCardId === card.id && !roomArchived}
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
							{:else if !roomArchived}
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
									<button type="button" onclick={() => startEditCard(card)} disabled={boardPending}
										>Edit</button
									>
									<button type="button" onclick={() => deleteCard(card)} disabled={boardPending}
										>Delete</button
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
</div>

<style>
	.board-plugin {
		display: flex;
		flex-direction: column;
		gap: 0.55rem;
	}

	.board-heading {
		display: flex;
		align-items: baseline;
		justify-content: flex-end;
		gap: 0.5rem;
	}

	.board-add {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	.board-add-row {
		display: flex;
		gap: 0.35rem;
	}

	.board-add-row button {
		font-size: 0.76rem;
		white-space: nowrap;
	}

	.board-plugin input,
	.board-plugin select,
	.board-plugin textarea {
		font-size: 0.78rem;
		padding: 0.42rem 0.5rem;
	}

	.board-columns {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 0.5rem;
		align-items: start;
	}

	.board-column {
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 0.45rem;
		background: rgba(13, 22, 38, 0.55);
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
		min-width: 0;
	}

	.board-column h3 {
		margin: 0;
		font-size: 0.68rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--muted);
		display: flex;
		justify-content: space-between;
		gap: 0.3rem;
	}

	.board-card {
		border: 1px solid var(--border);
		border-left: 3px solid var(--accent);
		border-radius: 8px;
		background: var(--panel-2);
		padding: 0.45rem;
		display: flex;
		flex-direction: column;
		gap: 0.28rem;
	}

	.board-card.doing {
		border-left-color: #f6ad55;
	}

	.board-card.blocked {
		border-left-color: var(--danger);
	}

	.board-card.done {
		border-left-color: #68d391;
	}

	.board-card-title {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		gap: 0.3rem;
		font-size: 0.8rem;
	}

	.board-card-title strong {
		overflow-wrap: anywhere;
	}

	.board-card-id {
		color: var(--muted);
		font-size: 0.64rem;
		white-space: nowrap;
	}

	.board-card-details {
		margin: 0;
		font-size: 0.7rem;
		color: var(--muted);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.board-card-meta {
		display: flex;
		justify-content: space-between;
		gap: 0.3rem;
		flex-wrap: wrap;
		font-size: 0.64rem;
		color: var(--muted);
	}

	.board-owner {
		color: #90cdf4;
		font-weight: 600;
		overflow-wrap: anywhere;
	}

	.board-card-actions {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.3rem;
	}

	.board-card-actions select {
		grid-column: 1 / -1;
	}

	.board-card-actions button,
	.board-card-buttons button {
		font-size: 0.68rem;
		padding: 0.28rem 0.35rem;
	}

	.board-card-edit {
		display: flex;
		flex-direction: column;
		gap: 0.3rem;
	}

	.board-card-edit textarea {
		min-height: 3rem;
	}

	.board-card-buttons {
		display: flex;
		gap: 0.3rem;
	}

	.board-empty {
		font-style: italic;
		padding: 0.1rem 0;
	}
</style>
