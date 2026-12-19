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
	/** The socket dropped after it was ready; the client is reconnecting. */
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
			return true;
		} catch {
			return false;
		}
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
		socket.addEventListener('open', () => {
			if (this.#socket !== socket) return;
			this.#lastHeard = this.#clock.now();
			const first = this.#options.role === 'host' ? 'claim' : 'join';
			try {
				socket.send(JSON.stringify({ type: first, token: this.#options.token }));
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
				// Every error code is fatal, and the Room closes the socket right after it.
				this.#end({ kind: 'error', code: frame.code });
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
			this.#scheduleOpen(this.#failures++);
			return;
		}
		void this.#failedBeforeReady();
	}

	async #failedBeforeReady(): Promise<void> {
		const health = await this.#options.checkHealth();
		if (this.#done || this.#socket) return;
		if (health === 'busy') return this.#end({ kind: 'unavailable', health: 'busy' });
		const attempt = this.#failures++;
		if (!this.#everReady) {
			if (health === 'offline') return this.#end({ kind: 'unavailable', health: 'offline' });
			if (attempt >= (this.#options.firstAttempts ?? 4)) {
				return this.#end({ kind: 'unavailable', health: 'failed' });
			}
		}
		// A reconnection keeps trying for as long as the page is open: the app decides when to give up.
		this.#emit({ type: 'retrying', health });
		this.#scheduleOpen(attempt);
	}

	#scheduleOpen(attempt: number): void {
		this.#clearRetry();
		this.#retryTimer = this.#clock.setTimeout(() => {
			this.#retryTimer = null;
			if (!this.#done && !this.#socket) this.#open();
		}, this.#options.retryDelay(attempt));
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
