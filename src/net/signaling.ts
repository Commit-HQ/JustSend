// The browser's side of the Room (docs/signaling.md): one WebSocket at a time, opened with `claim` or
// `join`, kept alive with `ping`, and reopened with the same token when the network drops it. What the Room
// says is passed on as typed events; deciding what they mean is the app's job.
//
// Everything the browser provides (the socket, timers, the health check) comes in through the options, so
// the reconnection rules are tested in Node with fakes.

import {
	type ClaimedFrame,
	type JoinedFrame,
	type RoomErrorCode,
	type ServerFrame,
	parseServerFrame
} from './frames';
import type { Health } from './health';

/** Browsers send `ping` this often; the runtime answers `pong` without waking the Room. */
export const PING_INTERVAL_MS = 50_000;

/**
 * Once in the room, how long to wait between tries while /api/health says busy: the day's quota comes back
 * at midnight UTC, and each try costs requests from it.
 */
export const BUSY_RETRY_MS = 60_000;

/** The Room's limit of frames per socket per minute (docs/signaling.md#limits). */
export const ROOM_FRAMES_PER_MINUTE = 120;

const MINUTE_MS = 60_000;

/** A `rate-limited` more than this long after the last one starts the backoff afresh. */
const RATE_LIMIT_MEMORY_MS = 10 * MINUTE_MS;

/** Close codes after which the browser must not reconnect by itself. */
const FINAL_CLOSE_MIN = 4000;
const FINAL_CLOSE_MAX = 4004;

const CONNECTING = 0;
const OPEN = 1;

/** The part of WebSocket the client uses. */
export interface SocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: 'open' | 'error', listener: () => void): void;
	addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
	addEventListener(type: 'close', listener: (event: { code: number }) => void): void;
}

export interface Clock {
	now(): number;
	setTimeout(run: () => void, ms: number): unknown;
	clearTimeout(id: unknown): void;
}

export const realClock: Clock = {
	now: () => Date.now(),
	setTimeout: (run, ms) => setTimeout(run, ms),
	clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>)
};

/** Why the client stopped for good. It never reconnects after one of these. */
export type SignalingEnd =
	/** The Room sent a fatal `error` (it closes the socket right after). */
	| { kind: 'error'; code: RoomErrorCode }
	/** Closed with 4000–4004 without an error frame first: closed, replaced, kicked, expired. */
	| { kind: 'closed'; code: number }
	/** The socket couldn't be opened, and /api/health says why. */
	| { kind: 'unavailable'; health: 'busy' | 'offline' | 'failed' };

export type SignalingEvent =
	/** `claimed` or `joined`. `again` is true on every one after the first: a reconnection. */
	| { type: 'ready'; frame: ClaimedFrame | JoinedFrame; again: boolean }
	/** Any other frame. */
	| { type: 'frame'; frame: Exclude<ServerFrame, ClaimedFrame | JoinedFrame | { type: 'error' }> }
	/** The socket dropped after it was ready (or the Room rate-limited it); the client is reconnecting. */
	| { type: 'down' }
	/** A try to (re)connect failed before the Room answered; the client will try again. */
	| { type: 'retrying'; health: Health }
	| { type: 'ended'; end: SignalingEnd };

export interface SignalingOptions {
	/** `ws(s)://<host>/api/rooms/<roomId>?role=…&v=1`. */
	url: string;
	role: 'host' | 'sender';
	/** 43 base64url characters, the same for every reconnection. */
	token: string;
	createSocket(url: string): SocketLike;
	checkHealth(): Promise<Health>;
	/** The wait before reconnection try number `attempt`, from 0. */
	retryDelay(attempt: number): number;
	clock?: Clock;
	pingIntervalMs?: number;
	/**
	 * Before the first `claimed` or `joined`, how many times to try again while /api/health says the
	 * service is up, before giving up with `failed`.
	 */
	firstAttempts?: number;
	/** The wait between tries while busy, once in the room. */
	busyRetryMs?: number;
}

export class SignalingClient {
	readonly #options: SignalingOptions;
	readonly #listener: (event: SignalingEvent) => void;
	readonly #clock: Clock;
	readonly #pingMs: number;
	#socket: SocketLike | null = null;
	/** The current socket has had its `claimed` or `joined`. */
	#ready = false;
	/** Any socket ever had: later failures are reconnections, not a first connection. */
	#everReady = false;
	/** Failed tries in a row, for the backoff. */
	#failures = 0;
	#lastHeard = 0;
	/** When each frame went out on the current socket in the last minute, oldest first. */
	#sentAt: number[] = [];
	/** `rate-limited` errors in a row, for their own backoff, and when the last one came. */
	#rateLimits = 0;
	#lastRateLimit = -Infinity;
	#pingTimer: unknown = null;
	#retryTimer: unknown = null;
	#done = false;

	constructor(options: SignalingOptions, listener: (event: SignalingEvent) => void) {
		this.#options = options;
		this.#listener = listener;
		this.#clock = options.clock ?? realClock;
		this.#pingMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
	}

	/** Whether the Room has answered on the current socket, so frames sent now reach it. */
	get ready(): boolean {
		return this.#ready && !this.#done;
	}

	/** Whether the client has stopped for good. */
	get done(): boolean {
		return this.#done;
	}

	start(): void {
		if (this.#done || this.#socket) return;
		this.#open();
	}

	/** Sends a frame if the socket is ready. Frames sent while it is down are lost, which is safe: handshakes restart. */
	send(frame: object): boolean {
		const socket = this.#socket;
		if (!this.ready || !socket || socket.readyState !== OPEN) return false;
		try {
			socket.send(JSON.stringify(frame));
			this.#sentAt.push(this.#clock.now());
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * How long until `frames` more frames can go out on this socket while keeping to `limit` in any minute,
	 * 0 if at once. The Room counts in fixed windows, which never hold more than a sliding minute does, so
	 * this errs on the safe side.
	 */
	waitToSend(frames: number, limit: number): number {
		const now = this.#clock.now();
		this.#forgetOld(now);
		const over = this.#sentAt.length + frames - limit;
		if (over <= 0) return 0;
		const oldest = this.#sentAt[over - 1];
		return oldest === undefined ? MINUTE_MS : oldest + MINUTE_MS - now;
	}

	/**
	 * Drops the current socket and joins again at once with the same token. The Room tells the other side
	 * this connection left and a new one came, which restarts the WebRTC negotiation.
	 */
	rejoin(): void {
		if (this.#done) return;
		this.#clearRetry();
		this.#retire();
		this.#failures = 0;
		this.#open();
	}

	/** Leaves the room for good. No more events. */
	close(): void {
		if (this.#done) return;
		this.#done = true;
		this.#clearRetry();
		this.#retire();
	}

	#open(): void {
		const socket = this.#options.createSocket(this.#options.url);
		this.#socket = socket;
		this.#ready = false;
		// The Room counts frames per socket, so a new one starts at zero.
		this.#sentAt = [];
		socket.addEventListener('open', () => {
			if (this.#socket !== socket) return;
			this.#lastHeard = this.#clock.now();
			const first = this.#options.role === 'host' ? 'claim' : 'join';
			try {
				socket.send(JSON.stringify({ type: first, token: this.#options.token }));
				this.#sentAt.push(this.#clock.now());
			} catch {
				// Closed already: its close event decides what happens.
			}
			this.#schedulePing(socket);
		});
		socket.addEventListener('message', (event) => {
			if (this.#socket !== socket || typeof event.data !== 'string') return;
			this.#lastHeard = this.#clock.now();
			if (event.data === 'pong') return;
			const frame = parseServerFrame(event.data);
			if (!frame) return;
			if (frame.type === 'claimed' || frame.type === 'joined') {
				const again = this.#everReady;
				this.#ready = true;
				this.#everReady = true;
				this.#failures = 0;
				this.#emit({ type: 'ready', frame, again });
			} else if (frame.type === 'error') {
				// The Room closes the socket right after any error. Only `rate-limited` leaves the room as it
				// was: it is about this socket's frames, so a new socket carries on where it left off.
				if (frame.code === 'rate-limited') this.#rateLimited();
				else this.#end({ kind: 'error', code: frame.code });
			} else {
				this.#emit({ type: 'frame', frame });
			}
		});
		socket.addEventListener('close', (event) => {
			if (this.#socket !== socket) return;
			this.#lost(event.code);
		});
	}

	/** The current socket is gone, closed by the Room, the network, or the keepalive. */
	#lost(code: number, wasReady = this.#ready): void {
		this.#socket = null;
		this.#ready = false;
		this.#clearPing();
		if (this.#done) return;
		if (code >= FINAL_CLOSE_MIN && code <= FINAL_CLOSE_MAX) {
			this.#end({ kind: 'closed', code });
			return;
		}
		if (wasReady) {
			// Usually 1006 or 1001: a network change or sleep. Straight back, with the same token.
			this.#emit({ type: 'down' });
			this.#scheduleOpen(this.#options.retryDelay(this.#failures++));
			return;
		}
		void this.#failedBeforeReady();
	}

	/** The Room refused this socket's next frame. A pause, then a new socket with the same token. */
	#rateLimited(): void {
		const wasReady = this.#ready;
		this.#retire();
		const now = this.#clock.now();
		if (now - this.#lastRateLimit > RATE_LIMIT_MEMORY_MS) this.#rateLimits = 0;
		this.#lastRateLimit = now;
		// Its own count, which a successful reconnection doesn't reset: a page that keeps sending too much
		// backs off further each time instead of reconnecting every second.
		const delay = this.#options.retryDelay(this.#rateLimits++);
		if (wasReady) this.#emit({ type: 'down' });
		this.#scheduleOpen(delay);
	}

	async #failedBeforeReady(): Promise<void> {
		const health = await this.#options.checkHealth();
		if (this.#done || this.#socket) return;
		const attempt = this.#failures++;
		if (!this.#everReady) {
			if (health === 'busy') return this.#end({ kind: 'unavailable', health: 'busy' });
			if (health === 'offline') return this.#end({ kind: 'unavailable', health: 'offline' });
			if (attempt >= (this.#options.firstAttempts ?? 4)) {
				return this.#end({ kind: 'unavailable', health: 'failed' });
			}
		}
		// A reconnection keeps trying for as long as the page is open, even on a busy day: a direct
		// connection may still be carrying files, and the app decides when to give up.
		this.#emit({ type: 'retrying', health });
		const delay = this.#options.retryDelay(attempt);
		this.#scheduleOpen(
			health === 'busy' ? Math.max(delay, this.#options.busyRetryMs ?? BUSY_RETRY_MS) : delay
		);
	}

	#scheduleOpen(delay: number): void {
		this.#clearRetry();
		this.#retryTimer = this.#clock.setTimeout(() => {
			this.#retryTimer = null;
			if (!this.#done && !this.#socket) this.#open();
		}, delay);
	}

	#forgetOld(now: number): void {
		let stale = 0;
		while (stale < this.#sentAt.length && this.#sentAt[stale]! <= now - MINUTE_MS) stale++;
		if (stale > 0) this.#sentAt.splice(0, stale);
	}

	#schedulePing(socket: SocketLike): void {
		this.#clearPing();
		this.#pingTimer = this.#clock.setTimeout(() => {
			this.#pingTimer = null;
			if (this.#socket !== socket) return;
			// No pong (or anything else) for two intervals: the socket is dead even if it doesn't know yet.
			if (this.#clock.now() - this.#lastHeard > 2 * this.#pingMs) {
				const wasReady = this.#ready;
				this.#retire();
				this.#lost(1006, wasReady);
				return;
			}
			try {
				socket.send('ping');
			} catch {
				// Its close event follows.
			}
			this.#schedulePing(socket);
		}, this.#pingMs);
	}

	#end(end: SignalingEnd): void {
		if (this.#done) return;
		this.#done = true;
		this.#clearRetry();
		this.#retire();
		this.#emit({ type: 'ended', end });
	}

	/** Lets go of the current socket without hearing from it again. */
	#retire(): void {
		const socket = this.#socket;
		this.#socket = null;
		this.#ready = false;
		this.#clearPing();
		if (!socket) return;
		// Closing a socket that is still connecting makes Chrome log a warning, so it's closed once open.
		if (socket.readyState === CONNECTING) socket.addEventListener('open', () => socket.close(1000));
		else if (socket.readyState === OPEN) socket.close(1000);
	}

	#clearPing(): void {
		if (this.#pingTimer !== null) this.#clock.clearTimeout(this.#pingTimer);
		this.#pingTimer = null;
	}

	#clearRetry(): void {
		if (this.#retryTimer !== null) this.#clock.clearTimeout(this.#retryTimer);
		this.#retryTimer = null;
	}

	#emit(event: SignalingEvent): void {
		this.#listener(event);
	}
}

/** The Room's address for this page's origin. */
export function roomUrl(
	location: { protocol: string; host: string },
	roomId: string,
	role: 'host' | 'sender'
): string {
	const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
	return `${scheme}//${location.host}/api/rooms/${roomId}?role=${role}&v=1`;
}

/** A fresh 32-byte token as 43 base64url characters. */
export function newToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
