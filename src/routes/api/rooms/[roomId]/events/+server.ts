import { json } from '@sveltejs/kit';
import { getDb } from '#lib/server/db';
import { authenticate } from '#lib/server/auth';
import { isRoomMember, listMessagesAfter, type MessageDto } from '#lib/server/messages';
import { getRoomBoard } from '#lib/server/board';
import { subscribe, subscribeBoard, subscribeClear } from '#lib/server/bus';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ request, params, url }) => {
	const db = getDb();
	const auth = authenticate(db, request);
	if (!auth) return json({ error: 'unauthorized' }, { status: 401 });
	const roomId = params.roomId;
	if (!isRoomMember(db, roomId, auth.participantId)) {
		return json({ error: 'not_found' }, { status: 404 });
	}

	const cursor = request.headers.get('last-event-id') ?? url.searchParams.get('after');
	const lastEventId = cursor !== null && /^\d+$/.test(cursor) ? Number(cursor) : null;

	const encoder = new TextEncoder();
	let cleanup: (() => void) | null = null;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			let closed = false;
			const send = (chunk: string) => {
				if (closed) return;
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					cleanup?.();
				}
			};
			const sendMessage = (message: MessageDto) =>
				send(`id: ${message.id}\nevent: message\ndata: ${JSON.stringify(message)}\n\n`);
			const sendClear = (event: unknown) =>
				send(`id: 0\nevent: clear\ndata: ${JSON.stringify(event)}\n\n`);
			const sendBoard = (board: unknown) =>
				send(`event: board\ndata: ${JSON.stringify(board)}\n\n`);

			if (lastEventId !== null) {
				const latest = db
					.prepare('SELECT MAX(id) AS max_id FROM messages WHERE room_id = ?')
					.get(roomId) as { max_id: number | null };
				const effectiveAfter =
					latest.max_id !== null && latest.max_id < lastEventId ? 0 : lastEventId;
				for (const message of listMessagesAfter(db, roomId, effectiveAfter)) sendMessage(message);
			}
			send(`event: ready\ndata: ${JSON.stringify({ roomId, time: new Date().toISOString() })}\n\n`);
			sendBoard(getRoomBoard(db, roomId));

			const unsubscribe = subscribe(roomId, sendMessage);
			const unsubscribeClear = subscribeClear(roomId, sendClear);
			const unsubscribeBoard = subscribeBoard(roomId, sendBoard);
			const ping = setInterval(() => send(': ping\n\n'), 15000);
			cleanup = () => {
				if (closed) return;
				closed = true;
				clearInterval(ping);
				unsubscribe();
				unsubscribeClear();
				unsubscribeBoard();
				try {
					controller.close();
				} catch {
					// already closed by the runtime
				}
			};
			request.signal.addEventListener('abort', () => cleanup?.(), { once: true });
		},
		cancel() {
			cleanup?.();
		}
	});

	return new Response(stream, {
		headers: {
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-cache, no-transform',
			connection: 'keep-alive',
			'x-accel-buffering': 'no'
		}
	});
};
