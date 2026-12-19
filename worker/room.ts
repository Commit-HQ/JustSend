import { DurableObject } from 'cloudflare:workers';
import {
	CLOSE,
	LIMITS,
	countFrame,
	frameBytes,
	graceEndsAt,
	iceServers,
	isRole,
	newPeerId,
	nextAlarm,
	parseHostFrame,
	parseSenderFrame,
	sha256,
	type ErrorCode,
	type FrameCount,
	type Role,
	type RoomRow
} from './protocol';

// One Room per link: the matchmaker between the host's browser and one sender's (docs/signaling.md).
//
// The Room can be evicted from memory at any moment while its sockets stay open (the Hibernation API), so
// it keeps nothing in fields. Who is who lives in each socket's attachment, and the room itself in one
// storage row; every event reads them afresh. Storage is written only when the room's state changes
// (created, host away, host back, ended), never per message, because the Free plan allows 100,000 rows
// written a day for the whole account.

interface Attachment {
	role: Role;
	/**
	 * `pending` until the socket's `claim` or `join` succeeds. `closed` once the Room has closed it, since
	 * its close event can still arrive afterwards and must not be taken for the peer leaving.
	 */
	state: 'pending' | 'active' | 'closed';
	connectedAt: number;
	count: FrameCount;
	/** A sender's peer id and the hash of its token, once joined. */
	peer: string | null;
	tokenHash: string | null;
	/** Whether this sender connection has sent its one `report`. */
	reported: boolean;
	/**
	 * A host's: the token hash of the last sender that joined while this socket held the room, so a sender
	 * coming back on a new connection can be told apart from a new one (`returning` in `peer-joined` and
	 * `claimed`). It goes with the socket; only while the host is away does the room's row hold it, so it
	 * outlives a host socket that dropped.
	 */
	lastSender?: string | null;
}

interface Socket {
	ws: WebSocket;
	att: Attachment;
}

const ROW = 'room';
const OPEN = 1;

function attachment(ws: WebSocket): Attachment | null {
	return ws.deserializeAttachment() as Attachment | null;
}

function save(socket: Socket): void {
	try {
		socket.ws.serializeAttachment(socket.att);
	} catch {
		// The socket has closed meanwhile; there is nothing left to remember about it.
	}
}

function send(ws: WebSocket, frame: object): void {
	try {
		ws.send(JSON.stringify(frame));
	} catch {
		// Closed between looking it up and sending; its close event tells the other side.
	}
}

export class Room extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// Answered by the runtime without waking the Room or counting as a frame.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
	}

	/** The WebSocket upgrade, which the Worker has already checked (docs/signaling.md#connecting). */
	override async fetch(request: Request): Promise<Response> {
		const role = new URL(request.url).searchParams.get('role');
		if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' || !isRole(role)) {
			return Response.json({ error: 'bad-request' }, { status: 400 });
		}
		const now = Date.now();
		this.closeLate(now);
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server, [role]);
		const att: Attachment = {
			role,
			state: 'pending',
			connectedAt: now,
			count: { windowStart: now, inWindow: 0 },
			peer: null,
			tokenHash: null,
			reported: false
		};
		server.serializeAttachment(att);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const att = attachment(ws);
		if (!att || att.state === 'closed') return;
		const socket: Socket = { ws, att };
		const seated = att.state === 'active';
		await this.onMessage(socket, message);
		// A seat the Room took away itself, for too many frames or a bad one, is left just as by a socket
		// that dropped: its close event, if it ever comes, finds the socket closed and does nothing. Without
		// this, a host closed so would leave no grace period, and the room would linger to its hard end.
		if (seated && socket.att.state === 'closed') {
			try {
				await this.left(ws, socket.att);
			} catch {
				// Storage refusing on a used-up day: the alarm stays where it was, at the latest the hard end.
			}
		}
	}

	private async onMessage(socket: Socket, message: string | ArrayBuffer): Promise<void> {
		const { att } = socket;
		if (typeof message !== 'string') return this.close(socket, CLOSE.binary, 'binary frame');
		if (frameBytes(message) > LIMITS.frameBytes)
			return this.close(socket, CLOSE.tooLarge, 'frame too large');

		const now = Date.now();
		const count = countFrame(att.count, now);
		if (!count) return this.fail(socket, 'rate-limited', 'too many frames');
		att.count = count;
		if (att.state === 'pending' && now - att.connectedAt > LIMITS.firstFrameMs) {
			return this.fail(socket, 'bad-message', 'no first frame within 10 seconds');
		}
		save(socket);
		this.closeLate(now);

		try {
			if (att.role === 'host') await this.onHostFrame(socket, message, now);
			else await this.onSenderFrame(socket, message, now);
		} catch {
			// Storage refusing a write is what a used-up daily limit looks like from in here (a bug would look
			// the same, but there are no logs to tell them apart, by design).
			if (socket.att.state !== 'closed') this.fail(socket, 'capacity', 'try again later');
		}
	}

	override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
		await this.onGone(ws);
		// Completes the closing handshake, so the browser sees its socket closed rather than waiting.
		try {
			ws.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, 'closed');
		} catch {
			// The runtime already answered, or the connection is gone (1006 has no Close frame to answer).
		}
	}

	override async webSocketError(ws: WebSocket): Promise<void> {
		await this.onGone(ws);
	}

	/** The room's hard end, or the end of an away host's grace period (protocol.ts, nextAlarm). */
	override async alarm(): Promise<void> {
		const now = Date.now();
		this.closeLate(now);
		const row = this.ctx.storage.kv.get<RoomRow>(ROW);
		if (!row) return;
		if ((await this.endIfOver(row, now)) === null) return;
		await this.syncAlarm(row);
	}

	// --- Host ---------------------------------------------------------------------------------------

	private async onHostFrame(socket: Socket, message: string, now: number): Promise<void> {
		const parsed = parseHostFrame(message, socket.att.state === 'active');
		if (!parsed.ok) return this.fail(socket, 'bad-message', parsed.reason);
		const frame = parsed.frame;
		switch (frame.type) {
			case 'claim':
				return this.claim(socket, frame.token, now);
			case 'signal': {
				const sender = this.sender();
				// Addressed to a sender that has just left or been replaced: dropped, not an error.
				if (sender?.att.peer === frame.to) {
					send(sender.ws, { type: 'signal', from: 'host', data: frame.data });
				}
				return;
			}
			case 'kick': {
				const sender = this.sender();
				if (sender?.att.peer === frame.peer) {
					this.close(sender, CLOSE.kicked, 'kicked by the host');
					send(socket.ws, { type: 'peer-left', peer: frame.peer });
				}
				return;
			}
			case 'close':
				return this.end(CLOSE.hostClosed, null);
		}
	}

	private async claim(socket: Socket, token: string, now: number): Promise<void> {
		const hash = await sha256(token);
		let row = await this.liveRow(now, socket.ws);
		let reclaim = false;
		if (!row) {
			row = {
				tokenHash: hash,
				createdAt: now,
				expiresAt: now + LIMITS.roomLifetimeMs,
				hostAwaySince: null
			};
			// The alarm before the row: if storage refuses the second write, an alarm with no row rings once
			// and finds nothing, where a row with no alarm would stay until someone happened to connect.
			await this.syncAlarm(row);
			this.ctx.storage.kv.put(ROW, row);
		} else if (row.tokenHash !== hash) {
			return this.fail(socket, 'room-taken', 'the room belongs to another host');
		} else {
			reclaim = true;
			const older = this.active('host').filter((other) => other.ws !== socket.ws);
			// Whoever knew who sent last hands it on: the socket being replaced, or, after a host socket that
			// dropped, the row. Without this, a sender whose socket dropped at the same moment (one shared
			// network, or a deploy closing every socket) would look new, and the host would drop the direct
			// connection it still has with that sender.
			socket.att.lastSender =
				older.find((other) => other.att.lastSender)?.att.lastSender ?? row.lastSender ?? null;
			for (const other of older)
				this.close(other, CLOSE.replaced, 'replaced by a newer connection');
			if (row.hostAwaySince !== null) {
				// The write that was needed anyway: the host is back. The sender's hash leaves storage with it.
				const { lastSender: _, ...back } = row;
				row = { ...back, hostAwaySince: null };
				this.ctx.storage.kv.put(ROW, row);
			}
		}
		socket.att.state = 'active';
		const sender = this.sender();
		// The sender in the room is the one the host had before, back on a new connection while the host's
		// own socket was away: its direct connection may still be open. Only when true, like in peer-joined.
		const returning = sender !== undefined && sender.att.tokenHash === socket.att.lastSender;
		// From here on the host deals with whoever holds the seat, even a sender that joined while the host
		// was away: that sender's next connection is then known as the same page, and an older page's isn't.
		if (sender) socket.att.lastSender = sender.att.tokenHash;
		save(socket);
		send(socket.ws, {
			type: 'claimed',
			iceServers: iceServers(this.env.ICE_SERVERS),
			expiresAt: row.expiresAt,
			peer: sender?.att.peer ?? null,
			...(returning ? { returning: true } : {})
		});
		// Sent on every reclaim, even if the sender never saw host-left: either way the host has a new
		// connection and the WebRTC negotiation starts over.
		if (reclaim && sender) send(sender.ws, { type: 'host-back' });
		await this.syncAlarm(row);
	}

	// --- Sender -------------------------------------------------------------------------------------

	private async onSenderFrame(socket: Socket, message: string, now: number): Promise<void> {
		const parsed = parseSenderFrame(message, socket.att.state === 'active');
		if (!parsed.ok) return this.fail(socket, 'bad-message', parsed.reason);
		const frame = parsed.frame;
		switch (frame.type) {
			case 'join':
				return this.join(socket, frame.token, now);
			case 'signal': {
				// While the host is away there is no one to forward to; the sender restarts on host-back.
				const host = this.host();
				if (host) send(host.ws, { type: 'signal', from: socket.att.peer, data: frame.data });
				return;
			}
			case 'report': {
				// Once per connection; a repeat is ignored rather than fatal, since it costs the transfer nothing.
				if (socket.att.reported) return;
				socket.att.reported = true;
				save(socket);
				try {
					await this.env.STATS.getByName('global').record(frame.event);
				} catch {
					// The counters are best effort: a full day's quota mustn't cost the sender its connection.
				}
				return;
			}
		}
	}

	private async join(socket: Socket, token: string, now: number): Promise<void> {
		const hash = await sha256(token);
		const row = await this.liveRow(now, socket.ws);
		if (!row) return this.fail(socket, 'no-host', 'no such room, or it has ended');
		const host = this.host();
		const current = this.sender();
		if (current && current.ws !== socket.ws) {
			if (current.att.tokenHash !== hash)
				return this.fail(socket, 'busy', 'another sender is in the room');
			// The same sender on a new connection (its network changed): the new socket takes the seat.
			this.close(current, CLOSE.replaced, 'replaced by a newer connection');
			if (host) send(host.ws, { type: 'peer-left', peer: current.att.peer });
		}
		// The same page as the sender before it, whether that one's socket is still here (a takeover) or
		// already gone (a reconnection after a clean close). Its direct connection may well still be open.
		const returning = (current?.att.tokenHash ?? host?.att.lastSender) === hash;
		const peer = newPeerId();
		socket.att = { ...socket.att, state: 'active', peer, tokenHash: hash };
		save(socket);
		send(socket.ws, {
			type: 'joined',
			peerId: peer,
			iceServers: iceServers(this.env.ICE_SERVERS),
			hostPresent: host !== undefined
		});
		if (host) {
			host.att.lastSender = hash;
			save(host);
			// `returning` only when true, so the frame is unchanged for every other join.
			send(host.ws, { type: 'peer-joined', peer, ...(returning ? { returning: true } : {}) });
		}
		// The alarm needs no change: a sender's coming doesn't move any deadline (see nextAlarm).
	}

	// --- Comings and goings -------------------------------------------------------------------------

	private async onGone(ws: WebSocket): Promise<void> {
		const att = attachment(ws);
		if (!att || att.state !== 'active') return;
		save({ ws, att: { ...att, state: 'closed' } });
		await this.left(ws, att);
	}

	/** A socket that held a seat is gone, dropped or closed by the Room: the other side is told. */
	private async left(ws: WebSocket, att: Attachment): Promise<void> {
		if (att.role === 'sender') {
			const host = this.host(ws);
			if (host) send(host.ws, { type: 'peer-left', peer: att.peer });
			// Nor does its going.
			return;
		}
		// A host socket that was already replaced closes without the host having left.
		if (this.host(ws)) return;
		const row = this.ctx.storage.kv.get<RoomRow>(ROW);
		if (!row) return;
		// The last sender goes into the row with the host's absence, in the same write, for the host's next
		// socket (see claim).
		const lastSender = att.lastSender ?? row.lastSender;
		const away: RoomRow = {
			...row,
			hostAwaySince: row.hostAwaySince ?? Date.now(),
			...(lastSender ? { lastSender } : {})
		};
		const sender = this.sender(ws);
		if (sender) send(sender.ws, { type: 'host-left' });
		// Both writes can fail on a day the rows written are used up. Either way an alarm stays set (the
		// hard end, if moving it failed), so the row is never left without one.
		this.ctx.storage.kv.put(ROW, away);
		await this.syncAlarm(away);
	}

	/**
	 * The room's row, or null if there is no room. A room past its end or its host's grace period is ended
	 * here, at the next event, if the alarm hasn't done it yet (it isn't set for every deadline).
	 */
	private async liveRow(now: number, except: WebSocket): Promise<RoomRow | null> {
		const row = this.ctx.storage.kv.get<RoomRow>(ROW);
		if (!row) return null;
		return this.endIfOver(row, now, except);
	}

	private async endIfOver(row: RoomRow, now: number, except?: WebSocket): Promise<RoomRow | null> {
		if (now >= row.expiresAt) {
			await this.end(CLOSE.expired, 'expired', except);
			return null;
		}
		const grace = graceEndsAt(row);
		if (grace !== null && now >= grace) {
			await this.end(CLOSE.fatal, 'host-gone', except);
			return null;
		}
		return row;
	}

	/** Ends the room: every socket is closed and the row and alarm are deleted. */
	private async end(code: number, error: ErrorCode | null, except?: WebSocket): Promise<void> {
		for (const socket of this.live()) {
			if (socket.ws === except) continue;
			if (error) send(socket.ws, { type: 'error', code: error, message: 'the room has ended' });
			this.close(socket, code, error ?? 'the host closed the room');
		}
		// The row first: if deleting it fails, the alarm is still there to try again. The other way round,
		// a failure would leave a row with no alarm to ever delete it.
		await this.ctx.storage.deleteAll();
		await this.ctx.storage.deleteAlarm();
	}

	/** Points the one alarm at the next deadline, writing only if that moved. */
	private async syncAlarm(row: RoomRow): Promise<void> {
		const current = await this.ctx.storage.getAlarm();
		const next = nextAlarm(row);
		if (current !== next) await this.ctx.storage.setAlarm(next);
	}

	/**
	 * Closes sockets that never sent their first frame in time. Checked at every event rather than with an
	 * alarm of their own: such a socket holds no seat, so it can wait for the next event at no cost.
	 */
	private closeLate(now: number): void {
		for (const socket of this.live()) {
			if (socket.att.state === 'pending' && now - socket.att.connectedAt > LIMITS.firstFrameMs) {
				this.fail(socket, 'bad-message', 'no first frame within 10 seconds');
			}
		}
	}

	// --- Sockets ------------------------------------------------------------------------------------

	/** Open sockets the Room hasn't closed, optionally of one role. */
	private live(role?: Role): Socket[] {
		const sockets: Socket[] = [];
		for (const ws of this.ctx.getWebSockets(role)) {
			const att = attachment(ws);
			if (att && att.state !== 'closed' && ws.readyState === OPEN) sockets.push({ ws, att });
		}
		return sockets;
	}

	private active(role: Role, except?: WebSocket): Socket[] {
		return this.live(role).filter(
			(socket) => socket.att.state === 'active' && socket.ws !== except
		);
	}

	private host(except?: WebSocket): Socket | undefined {
		return this.active('host', except)[0];
	}

	private sender(except?: WebSocket): Socket | undefined {
		return this.active('sender', except)[0];
	}

	private fail(socket: Socket, code: ErrorCode, message: string): void {
		send(socket.ws, { type: 'error', code, message });
		this.close(socket, code === 'expired' ? CLOSE.expired : CLOSE.fatal, code);
	}

	private close(socket: Socket, code: number, reason: string): void {
		socket.att.state = 'closed';
		save(socket);
		try {
			socket.ws.close(code, reason);
		} catch {
			// Already closing.
		}
	}
}
