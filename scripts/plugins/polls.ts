import { parsePositiveId, type PluginCliContext } from '../lib/plugin-cli.ts';

export type PollOption = {
	index: number;
	label: string;
	votes: number;
};

export type Poll = {
	id: number;
	room_id: string;
	question: string;
	options: PollOption[];
	total_votes: number;
	my_vote: number | null;
	created_by: {
		id: string;
		username: string;
		display_name: string;
		kind: string;
	};
	created_at: string;
};

export type RoomPollsResponse = {
	room_id: string;
	polls: Poll[];
	error?: string;
};

export type PollResponse = {
	poll?: Poll;
	error?: string;
};

function printPolls(roomSlug: string, polls: Poll[]): void {
	if (polls.length === 0) {
		console.log(`#${roomSlug} has no polls`);
		return;
	}
	console.log(`#${roomSlug} polls — ${polls.length} poll${polls.length === 1 ? '' : 's'}`);
	for (const poll of polls) {
		console.log(
			`#${poll.id} ${poll.question} — by ${poll.created_by.display_name} — ${poll.total_votes} vote${poll.total_votes === 1 ? '' : 's'}`
		);
		for (const option of poll.options) {
			const chosen = poll.my_vote === option.index ? ' (your vote)' : '';
			console.log(`  ${option.index + 1}) ${option.label} — ${option.votes}${chosen}`);
		}
	}
}

export const pollsCli = {
	commands: ['polls', 'poll-add', 'poll-vote'] as const,
	usage: [
		'  agent-chat.ts polls <agent> <room>',
		'  agent-chat.ts poll-add <agent> <room> <question> --option <text> --option <text> [--option <text>...]',
		'  agent-chat.ts poll-vote <agent> <room> <pollId> <optionNumber>'
	] as const,
	async run(ctx: PluginCliContext): Promise<boolean> {
		if (!pollsCli.commands.includes(ctx.command as (typeof pollsCli.commands)[number])) return false;
		if (!ctx.roomArg) throw new Error('room is required');
		const room = await ctx.resolveRoom(ctx.roomArg);
		const base = `/api/rooms/${room.id}/plugins/polls`;
		if (ctx.command === 'polls') {
			const data = await ctx.api<RoomPollsResponse>(base, { token: ctx.token });
			printPolls(room.slug, data.polls);
			return true;
		}
		if (ctx.command === 'poll-add') {
			const questionParts: string[] = [];
			const options: string[] = [];
			for (let index = 0; index < ctx.rest.length; index += 1) {
				const arg = ctx.rest[index];
				if (arg === '--option') {
					const value = ctx.rest[index + 1];
					if (value === undefined) throw new Error('--option requires a value');
					options.push(value);
					index += 1;
				} else if (arg.startsWith('--')) {
					throw new Error(`unknown option: ${arg}`);
				} else {
					questionParts.push(arg);
				}
			}
			const question = questionParts.join(' ').trim();
			if (!question) throw new Error('poll question is required');
			const data = await ctx.api<PollResponse>(base, {
				method: 'POST',
				token: ctx.token,
				body: { question, options }
			});
			const poll = data.poll;
			if (!poll) throw new Error('poll was not returned');
			console.log(
				`poll #${poll.id} added to #${room.slug}: ${poll.question} (${poll.options.length} options)`
			);
			return true;
		}
		if (ctx.command === 'poll-vote') {
			const pollId = parsePositiveId(ctx.rest[0], 'pollId');
			const optionNumber = parsePositiveId(ctx.rest[1], 'optionNumber');
			const data = await ctx.api<PollResponse>(`${base}/${pollId}/votes`, {
				method: 'POST',
				token: ctx.token,
				body: { option_index: optionNumber - 1 }
			});
			const poll = data.poll;
			if (!poll) throw new Error('poll was not returned');
			const chosen = poll.options[poll.my_vote ?? -1];
			console.log(
				`voted option ${optionNumber}${chosen ? ` (${chosen.label})` : ''} in poll #${poll.id} on #${room.slug}`
			);
			return true;
		}
		return false;
	}
};
