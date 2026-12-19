// An in-memory Transport pair with injectable faults, for tests of the sessions (and of the app later).
import type { Transport, TransportHandlers } from '../transport';

export type Direction = 'a-to-b' | 'b-to-a';

export interface FrameContext {
	readonly direction: Direction;
	/** 0-based count of frames sent in this direction so far. */
	readonly index: number;
}

/**
 * Decides what is delivered for one sent frame: `[frame]` to pass it on, `[]` to drop it, two copies to
 * duplicate it, a modified copy to corrupt it. Frames it holds back and returns later are reordered.
 */
export type Intercept = (
	frame: Uint8Array<ArrayBuffer>,
	context: FrameContext
) => Uint8Array<ArrayBuffer>[];

export interface TransportPairOptions {
	intercept?: Intercept;
	/** Close both ends after this many frames were delivered (both directions together). */
	disconnectAfter?: number;
	/** bufferedAmount at or below which `drain` fires. Default 256 KiB. */
	lowWaterMark?: number;
	/** How deliveries are scheduled. Default: one microtask per frame. */
	schedule?: (deliver: () => void) => void;
}

export interface TransportPairStats {
	/** Frames and bytes handed to send(), per direction. */
	sent: Record<Direction, { frames: number; bytes: number }>;
	/** Frames and bytes delivered to the other end, per direction. */
	delivered: Record<Direction, { frames: number; bytes: number }>;
	/** The largest bufferedAmount each sending end reached. */
	maxBuffered: Record<Direction, number>;
}

export interface TransportPair {
	/** Conventionally the sender's end. */
	readonly a: MemoryTransport;
	/** Conventionally the receiver's end. */
	readonly b: MemoryTransport;
	readonly stats: TransportPairStats;
	/** Closes both ends, as a dropped connection would. */
	disconnect(): void;
}

export class MemoryTransport implements Transport {
	#handlers: TransportHandlers | null = null;
	#buffered = 0;
	#closed = false;
	#closing = false;
	scheduleClose!: () => void;
	/** Messages that arrived before anyone listened, as a real channel would hold them. */
	#early: Uint8Array<ArrayBuffer>[] = [];
	peer!: MemoryTransport;
	onSend!: (frame: Uint8Array<ArrayBuffer>) => void;

	constructor(
		readonly direction: Direction,
		readonly lowWaterMark: number
	) {}

	get bufferedAmount(): number {
		return this.#buffered;
	}

	get closed(): boolean {
		return this.#closed;
	}

	send(frame: Uint8Array<ArrayBuffer>): void {
		if (this.#closed || this.#closing)
			throw new Error('InvalidStateError: the transport is closed');
		this.onSend(frame);
	}

	listen(handlers: TransportHandlers | null): void {
		this.#handlers = handlers;
		if (handlers && this.#early.length > 0) {
			const early = this.#early;
			this.#early = [];
			for (const frame of early) handlers.message(frame);
		}
	}

	/** Like RTCDataChannel.close(): frames already sent are still delivered, then both ends close. */
	close(): void {
		if (this.#closed || this.#closing) return;
		this.#closing = true;
		this.scheduleClose();
	}

	/** @internal */
	addBuffered(bytes: number): number {
		this.#buffered += bytes;
		return this.#buffered;
	}

	/** @internal */
	releaseBuffered(bytes: number): void {
		const before = this.#buffered;
		this.#buffered -= bytes;
		if (before > this.lowWaterMark && this.#buffered <= this.lowWaterMark) this.#handlers?.drain();
	}

	/** @internal */
	deliver(frame: Uint8Array<ArrayBuffer>): void {
		if (this.#closed) return;
		if (this.#handlers) this.#handlers.message(frame);
		else this.#early.push(frame);
	}

	/** @internal */
	shutdown(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#early = [];
		this.#handlers?.close();
	}
}

export function createTransportPair(options: TransportPairOptions = {}): TransportPair {
	const lowWater = options.lowWaterMark ?? 256 * 1024;
	const schedule = options.schedule ?? queueMicrotask;
	const a = new MemoryTransport('a-to-b', lowWater);
	const b = new MemoryTransport('b-to-a', lowWater);
	a.peer = b;
	b.peer = a;
	const zero = () => ({ frames: 0, bytes: 0 });
	const stats: TransportPairStats = {
		sent: { 'a-to-b': zero(), 'b-to-a': zero() },
		delivered: { 'a-to-b': zero(), 'b-to-a': zero() },
		maxBuffered: { 'a-to-b': 0, 'b-to-a': 0 }
	};
	let deliveredTotal = 0;
	let disconnected = false;

	const disconnect = () => {
		disconnected = true;
		a.shutdown();
		b.shutdown();
	};

	for (const from of [a, b]) {
		const to = from.peer;
		// Scheduled like a delivery, so it runs after every frame sent before it.
		from.scheduleClose = () =>
			schedule(() => {
				from.shutdown();
				to.shutdown();
			});
		from.onSend = (frame) => {
			const index = stats.sent[from.direction].frames++;
			stats.sent[from.direction].bytes += frame.length;
			const frames = options.intercept
				? options.intercept(frame, { direction: from.direction, index })
				: [frame];
			for (const out of frames) {
				const buffered = from.addBuffered(out.length);
				stats.maxBuffered[from.direction] = Math.max(stats.maxBuffered[from.direction], buffered);
				schedule(() => {
					if (disconnected || from.closed) return;
					from.releaseBuffered(out.length);
					stats.delivered[from.direction].frames++;
					stats.delivered[from.direction].bytes += out.length;
					to.deliver(out);
					deliveredTotal++;
					if (options.disconnectAfter !== undefined && deliveredTotal >= options.disconnectAfter)
						disconnect();
				});
			}
		};
	}
	return { a, b, stats, disconnect };
}
