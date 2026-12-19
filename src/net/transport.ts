// core's Transport over an RTCDataChannel: binary frames in order, with bufferedamountlow as `drain`.
import type { Transport, TransportHandlers } from '../core';

/**
 * When bufferedAmount falls to this, the channel says so and the sender continues. Below the sending
 * session's 1 MiB high-water mark, so it refills the buffer before it runs dry.
 */
export const BUFFERED_LOW_THRESHOLD = 256 * 1024;

export class DataChannelTransport implements Transport {
	readonly #channel: RTCDataChannel;
	#handlers: TransportHandlers | null = null;
	/** Frames that arrived before the session listened. A channel holds them for us the same way. */
	#early: Uint8Array[] = [];
	#closed = false;

	constructor(channel: RTCDataChannel) {
		this.#channel = channel;
		channel.binaryType = 'arraybuffer';
		channel.bufferedAmountLowThreshold = BUFFERED_LOW_THRESHOLD;
		channel.addEventListener('message', (event: MessageEvent<unknown>) => {
			if (this.#closed) return;
			// The protocol has only binary frames. Anything else is passed on empty, so the session fails
			// closed on it as a bad frame instead of it being quietly dropped.
			const frame =
				event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : new Uint8Array(0);
			if (this.#handlers) this.#handlers.message(frame);
			else this.#early.push(frame);
		});
		channel.addEventListener('bufferedamountlow', () => this.#handlers?.drain());
		channel.addEventListener('close', () => this.shutdown());
	}

	get bufferedAmount(): number {
		return this.#channel.bufferedAmount;
	}

	send(frame: Uint8Array<ArrayBuffer>): void {
		// Throws InvalidStateError once the channel isn't open; the session takes that as a disconnect.
		this.#channel.send(frame);
	}

	listen(handlers: TransportHandlers | null): void {
		this.#handlers = handlers;
		if (handlers && this.#early.length > 0) {
			const early = this.#early;
			this.#early = [];
			for (const frame of early) handlers.message(frame);
		}
	}

	close(): void {
		this.#channel.close();
	}

	/**
	 * The channel is gone, whether or not it said so. Closing an RTCPeerConnection locally closes its
	 * channels without a close event, so the link calls this itself.
	 */
	shutdown(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#early = [];
		this.#handlers?.close();
	}
}
