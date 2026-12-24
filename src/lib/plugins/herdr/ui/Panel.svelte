<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type { PluginPanelProps } from '../../../plugin-ui';
	import type { Terminal as XTermTerminal } from '@xterm/xterm';
	import '@xterm/xterm/css/xterm.css';

	const { roomId, participant, roomArchived, revision }: PluginPanelProps = $props();

	type AgentSummary = {
		name: string;
		agent: string | null;
		status: string;
		phase: string | null;
		outcome: string | null;
		cwd: string | null;
		title: string | null;
		tab_id: string | null;
		pane_id: string | null;
		workspace_id: string | null;
		focused: boolean | null;
	};

	const isHuman = $derived(participant.kind === 'human');

	let agents = $state<AgentSummary[]>([]);
	let agentsLoaded = $state(false);
	let agentsError = $state('');
	let selectedName = $state<string | null>(null);
	let goneHint = $state('');
	let outputError = $state('');
	let outputStale = $state(false);
	let snapshot = $state<{ ansi: string; lines: number; source: string } | null>(null);
	let termHost = $state<HTMLDivElement | undefined>(undefined);
	let expanded = $state(false);

	const selectedAgent = $derived(agents.find((agent) => agent.name === selectedName) ?? null);

	let term: XTermTerminal | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	let destroyed = false;
	let agentsInFlight = false;
	let outputInFlight = false;
	let lastAgentsFetch = 0;
	let lastOutputFetch = 0;
	let agentsSeq = 0;
	let outputSeq = 0;
	let lastRenderedKey = '';
	let lastRevision: number | null = null;

	const ANSI_PATTERN = new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[ -/]*[@-~]', 'g');

	$effect(() => {
		const nextRevision = revision;
		if (lastRevision === null) {
			lastRevision = nextRevision;
			return;
		}
		if (nextRevision !== lastRevision) {
			lastRevision = nextRevision;
			if (isHuman && !destroyed) {
				lastAgentsFetch = 0;
				void loadAgents();
			}
		}
	});

	$effect(() => {
		if (isHuman && termHost && !term && !destroyed) void initTerminal();
	});

	onMount(() => {
		if (!isHuman) return;
		document.addEventListener('visibilitychange', handleVisibility);
		void initTerminal();
		void loadAgents();
		timer = setInterval(tick, 1000);
	});

	onDestroy(() => {
		destroyed = true;
		agentsSeq++;
		outputSeq++;
		if (timer !== null) clearInterval(timer);
		timer = null;
		if (typeof document !== 'undefined') {
			document.removeEventListener('visibilitychange', handleVisibility);
		}
		if (term) {
			term.dispose();
			term = null;
		}
	});

	function handleKeydown(event: KeyboardEvent): void {
		if (expanded && event.key === 'Escape') expanded = false;
	}

	function handleVisibility(): void {
		if (document.hidden || destroyed) return;
		lastAgentsFetch = 0;
		lastOutputFetch = 0;
		tick();
	}

	function tick(): void {
		if (destroyed || document.hidden) return;
		const now = Date.now();
		if (!agentsInFlight && now - lastAgentsFetch >= 3000) void loadAgents();
		if (!outputInFlight && selectedName && now - lastOutputFetch >= 1000) {
			void loadOutput(selectedName);
		}
	}

	async function initTerminal(): Promise<void> {
		if (destroyed || !termHost || term) return;
		const { Terminal } = await import('@xterm/xterm');
		if (destroyed || !termHost || term) return;
		term = new Terminal({
			disableStdin: true,
			convertEol: true,
			cursorBlink: false,
			scrollback: 500,
			fontSize: 9,
			fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
			theme: {
				background: '#0b1220',
				foreground: '#dbe6f5',
				cursor: '#0b1220',
				selectionBackground: '#2b405f'
			}
		});
		term.open(termHost);
		if (snapshot) applySnapshot(snapshot.ansi, snapshot.lines, snapshot.source);
	}

	function statusLabel(status: string): string {
		if (status === 'working' || status === 'running') return 'working';
		if (status === 'idle') return 'idle';
		if (status === 'blocked') return 'blocked';
		return 'unknown';
	}

	function statusClass(status: string): string {
		return statusLabel(status);
	}

	function expandTabs(line: string): string {
		let output = '';
		for (const character of line) {
			if (character === '\t') {
				const spaces = 8 - (output.length % 8);
				output += ' '.repeat(spaces);
			} else {
				output += character;
			}
		}
		return output;
	}

	function computeGrid(ansi: string, requestedLines: number): { cols: number; rows: number } {
		const plain = ansi.replace(ANSI_PATTERN, '');
		const lines = plain.split('\n');
		let maxWidth = 0;
		for (const rawLine of lines) {
			const line = expandTabs(rawLine.replace(/\r/g, ''));
			if (line.length > maxWidth) maxWidth = line.length;
		}
		const cols = Math.min(240, Math.max(40, maxWidth));
		const upper = Math.max(10, Math.min(requestedLines, 200));
		const rows = Math.min(upper, Math.max(10, lines.length));
		return { cols, rows };
	}

	function applySnapshot(ansi: string, lines: number, source: string): void {
		if (!term) return;
		const key = `${source}\u0000${ansi}`;
		if (key === lastRenderedKey) return;
		lastRenderedKey = key;
		const { cols, rows } = computeGrid(ansi, lines);
		term.resize(cols, rows);
		term.reset();
		term.write(ansi);
	}

	function reconcileSelection(list: AgentSummary[]): void {
		const previous = selectedName;
		if (previous && list.some((agent) => agent.name === previous)) {
			goneHint = '';
			return;
		}
		const preferred =
			list.find((agent) => agent.status === 'working' || agent.status === 'running') ??
			list[0] ??
			null;
		if (previous && previous !== preferred?.name) {
			goneHint = `Selected agent “${previous}” is no longer listed.`;
		} else if (!previous) {
			goneHint = '';
		}
		if (preferred?.name !== selectedName) {
			selectedName = preferred?.name ?? null;
			snapshot = null;
			outputError = '';
			outputStale = false;
			lastRenderedKey = '';
			if (term) term.reset();
			lastOutputFetch = 0;
		}
	}

	async function loadAgents(): Promise<void> {
		if (agentsInFlight || destroyed) return;
		agentsInFlight = true;
		lastAgentsFetch = Date.now();
		const seq = ++agentsSeq;
		const targetRoom = roomId;
		try {
			const response = await fetch(
				`/api/rooms/${encodeURIComponent(targetRoom)}/plugins/herdr/agents`
			);
			if (seq !== agentsSeq || destroyed) return;
			const data = (await response.json().catch(() => ({}))) as {
				agents?: AgentSummary[];
				error?: string;
			};
			if (!response.ok) {
				agentsError =
					data.error === 'herdr_unavailable'
						? 'Herdr is not available right now.'
						: 'Could not load herdr agents.';
				return;
			}
			const list = Array.isArray(data.agents) ? data.agents : [];
			agents = list;
			agentsLoaded = true;
			agentsError = '';
			reconcileSelection(list);
		} catch {
			if (seq === agentsSeq && !destroyed) agentsError = 'Could not load herdr agents.';
		} finally {
			agentsInFlight = false;
		}
	}

	function selectAgent(name: string): void {
		if (name === selectedName) return;
		selectedName = name;
		goneHint = '';
		snapshot = null;
		outputError = '';
		outputStale = false;
		lastRenderedKey = '';
		outputSeq++;
		lastOutputFetch = 0;
		if (term) term.reset();
		void loadOutput(name);
	}

	async function loadOutput(name: string): Promise<void> {
		if (outputInFlight || destroyed || !name) return;
		outputInFlight = true;
		lastOutputFetch = Date.now();
		const seq = ++outputSeq;
		const targetRoom = roomId;
		try {
			const response = await fetch(
				`/api/rooms/${encodeURIComponent(targetRoom)}/plugins/herdr/agents/${encodeURIComponent(name)}/output?lines=80&source=visible`
			);
			if (seq !== outputSeq || destroyed || selectedName !== name) return;
			const data = (await response.json().catch(() => ({}))) as {
				ansi?: string;
				lines?: number;
				source?: string;
				error?: string;
			};
			if (!response.ok) {
				if (data.error === 'agent_not_found') {
					outputError = 'Selected agent is no longer listed.';
					lastAgentsFetch = 0;
				} else {
					outputError = 'Could not read agent output.';
				}
				outputStale = snapshot !== null;
				return;
			}
			if (typeof data.ansi !== 'string') {
				outputError = 'Could not read agent output.';
				outputStale = snapshot !== null;
				return;
			}
			snapshot = {
				ansi: data.ansi,
				lines: typeof data.lines === 'number' ? data.lines : 80,
				source: typeof data.source === 'string' ? data.source : 'visible'
			};
			outputError = '';
			outputStale = false;
			applySnapshot(snapshot.ansi, snapshot.lines, snapshot.source);
		} catch {
			if (seq === outputSeq && !destroyed && selectedName === name) {
				outputError = 'Could not read agent output.';
				outputStale = snapshot !== null;
			}
		} finally {
			outputInFlight = false;
		}
	}
</script>

<svelte:window onkeydown={handleKeydown} />

{#if !isHuman}
	<div class="herdr-plugin">
		<p class="muted small herdr-human-only">Herdr monitor is available to human viewers only.</p>
	</div>
{:else}
	<div class="herdr-plugin {expanded ? 'expanded' : ''}">
		<div class="herdr-head">
			<div class="herdr-head-copy">
				<span class="readonly-badge">Read-only live view</span>
				<span class="muted small">Monitoring only; input is disabled.</span>
			</div>
			<button
				type="button"
				class="expand-toggle"
				aria-label={expanded ? 'Collapse monitor' : 'Expand monitor'}
				aria-expanded={expanded}
				onclick={() => (expanded = !expanded)}
			>
				{expanded ? 'Collapse' : 'Expand'}
			</button>
		</div>
		{#if roomArchived}
			<p class="muted small herdr-archived">
				This room is archived. The monitor stays read-only.
			</p>
		{/if}
		{#if agentsError}<p class="error small">{agentsError}</p>{/if}
		<div class="herdr-layout">
			<div class="herdr-list" role="list" aria-label="Herdr agents">
				{#if !agentsLoaded && !agentsError}
					<p class="muted small">Loading herdr agents…</p>
				{:else if agentsLoaded && agents.length === 0}
					<p class="muted small">No herdr agents found</p>
				{:else}
					{#each agents as agent (agent.name)}
						<button
							type="button"
							class="herdr-agent {agent.name === selectedName ? 'selected' : ''}"
							aria-pressed={agent.name === selectedName}
							aria-label={`View ${agent.name}, ${statusLabel(agent.status)}`}
							onclick={() => selectAgent(agent.name)}
						>
							<span class="agent-line">
								<strong>{agent.name}</strong>
								<span class="status-badge {statusClass(agent.status)}">
									{statusLabel(agent.status)}
								</span>
							</span>
							<span class="agent-meta">
								{agent.agent ?? 'agent'}{#if agent.phase} · {agent.phase}{/if}{#if agent.outcome}
									· {agent.outcome}{/if}
							</span>
							{#if agent.title}<span class="agent-title">{agent.title}</span>{/if}
						</button>
					{/each}
				{/if}
			</div>
			<div class="herdr-viewer">
				{#if goneHint}<p class="muted small herdr-gone">{goneHint}</p>{/if}
				{#if selectedName}
					<div class="herdr-viewer-head">
						<div class="viewer-main">
							<strong class="viewer-name">{selectedName}</strong>
							{#if selectedAgent}
								<span class="status-badge {statusClass(selectedAgent.status)}">
									{statusLabel(selectedAgent.status)}
								</span>
							{/if}
							{#if outputStale}<span class="stale-badge">stale</span>{/if}
							{#if selectedAgent}
								<span class="viewer-meta">
									{selectedAgent.agent ?? 'agent'}{#if selectedAgent.phase} · {selectedAgent.phase}{/if}
									{#if selectedAgent.outcome} · {selectedAgent.outcome}{/if}
								</span>
							{/if}
						</div>
						{#if selectedAgent?.title}
							<span class="viewer-detail viewer-title">{selectedAgent.title}</span>
						{/if}
						{#if selectedAgent?.cwd}
							<span class="viewer-detail viewer-cwd">{selectedAgent.cwd}</span>
						{/if}
					</div>
				{:else}
					<p class="muted small">Select an agent to view its terminal.</p>
				{/if}
				{#if outputError}
					<p class="error small herdr-output-error">
						{outputError}{outputStale ? ' Showing the last frame.' : ''}
					</p>
				{/if}
				<div class="herdr-scroll" aria-label="Read-only terminal output">
					<div class="herdr-term-host" bind:this={termHost}></div>
				</div>
			</div>
		</div>
	</div>
{/if}

<style>
	.herdr-plugin {
		height: 100%;
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}

	.herdr-plugin.expanded {
		position: fixed;
		inset: 0.5rem;
		z-index: 1000;
		height: auto;
		max-height: none;
		background: var(--panel);
		border: 1px solid var(--border);
		border-radius: 10px;
		padding: 0.65rem;
		box-shadow: 0 18px 50px rgba(0, 0, 0, 0.5);
		overflow: hidden;
	}

	.herdr-head {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.4rem;
		flex: 0 0 auto;
	}

	.herdr-head-copy {
		display: flex;
		flex-direction: row;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.35rem;
		min-width: 0;
	}

	.expand-toggle {
		flex-shrink: 0;
		font-size: 0.68rem;
		padding: 0.2rem 0.45rem;
		border-radius: 6px;
	}

	.readonly-badge {
		align-self: center;
		font-size: 0.62rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		padding: 0.12rem 0.35rem;
		border-radius: 999px;
		border: 1px solid var(--border);
		background: rgba(99, 179, 237, 0.14);
		color: #90cdf4;
	}

	.herdr-layout {
		flex: 1;
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 0.4rem;
	}

	.herdr-list {
		display: flex;
		flex-direction: row;
		flex-wrap: nowrap;
		gap: 0.35rem;
		overflow-x: auto;
		overflow-y: hidden;
		max-height: none;
		flex: 0 0 auto;
		padding-bottom: 2px;
	}

	.herdr-agent {
		display: flex;
		flex-direction: column;
		gap: 0.18rem;
		flex: 0 0 auto;
		width: min(170px, 60vw);
		max-width: 200px;
		min-width: 0;
		text-align: left;
		padding: 0.32rem 0.45rem;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: var(--panel-2);
		color: inherit;
		cursor: pointer;
		transition: border-color 120ms ease, background 120ms ease;
	}

	.herdr-agent:hover,
	.herdr-agent:focus-visible {
		border-color: var(--accent);
	}

	.herdr-agent.selected {
		border-color: var(--accent);
		background: rgba(99, 179, 237, 0.12);
	}

	.agent-line {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 0.35rem;
		font-size: 0.78rem;
		min-width: 0;
	}

	.agent-line strong {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.status-badge {
		flex-shrink: 0;
		font-size: 0.6rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		padding: 0.08rem 0.32rem;
		border-radius: 999px;
		border: 1px solid var(--border);
		color: var(--muted);
	}

	.status-badge.working {
		color: #68d391;
		border-color: rgba(104, 211, 145, 0.5);
	}

	.status-badge.idle {
		color: #90cdf4;
		border-color: rgba(144, 205, 244, 0.4);
	}

	.status-badge.blocked {
		color: var(--danger);
		border-color: rgba(252, 129, 129, 0.5);
	}

	.agent-meta,
	.agent-title {
		font-size: 0.65rem;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.agent-title {
		color: #cbd5e1;
	}

	.herdr-viewer {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		min-width: 0;
	}

	.herdr-viewer-head {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
		font-size: 0.78rem;
		min-width: 0;
		flex: 0 0 auto;
	}

	.viewer-main {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.35rem;
		min-width: 0;
	}

	.viewer-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		min-width: 0;
	}

	.viewer-meta {
		font-size: 0.65rem;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		min-width: 0;
	}

	.viewer-detail {
		font-size: 0.65rem;
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		min-width: 0;
	}

	.viewer-title {
		color: #cbd5e1;
	}

	.stale-badge {
		font-size: 0.6rem;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		padding: 0.08rem 0.3rem;
		border-radius: 999px;
		border: 1px solid rgba(246, 173, 85, 0.5);
		color: #f6ad55;
	}

	.herdr-scroll {
		flex: 1;
		width: 100%;
		max-width: 100%;
		min-width: 0;
		min-height: 72px;
		max-height: none;
		overflow: auto;
		border: 1px solid var(--border);
		border-radius: 8px;
		background: #0b1220;
	}

	.herdr-term-host {
		display: block;
		width: max-content;
	}

	.herdr-term-host :global(.xterm) {
		height: auto;
	}

	@media (max-height: 640px) {
		.herdr-plugin:not(.expanded) {
			gap: 0.25rem;
		}

		.herdr-plugin:not(.expanded) .herdr-head-copy .muted,
		.herdr-plugin:not(.expanded) .agent-meta,
		.herdr-plugin:not(.expanded) .agent-title,
		.herdr-plugin:not(.expanded) .viewer-meta,
		.herdr-plugin:not(.expanded) .viewer-cwd {
			display: none;
		}

		.herdr-plugin:not(.expanded) .herdr-layout {
			gap: 0.25rem;
		}

		.herdr-plugin:not(.expanded) .herdr-list {
			gap: 0.25rem;
		}

		.herdr-plugin:not(.expanded) .herdr-agent {
			padding: 0.12rem 0.35rem;
			gap: 0.1rem;
		}

		.herdr-plugin:not(.expanded) .herdr-viewer-head {
			flex-direction: row;
			align-items: center;
			flex-wrap: nowrap;
			gap: 0.3rem;
		}

		.herdr-plugin:not(.expanded) .viewer-main {
			flex-wrap: nowrap;
			min-width: 0;
		}

		.herdr-plugin:not(.expanded) .viewer-title {
			flex: 1 1 auto;
			min-width: 0;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}

		.herdr-plugin:not(.expanded) .herdr-scroll {
			min-height: 48px;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.herdr-agent {
			transition: none;
		}
	}
</style>
