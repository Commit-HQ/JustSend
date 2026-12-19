// What a transfer session needs from the data channel. The app adapts an RTCDataChannel to this;
// src/core/testing has an in-memory pair with injectable faults.

export interface TransportHandlers {
	/** One binary frame, in order. */
	message(frame: Uint8Array): void;
	/** bufferedAmount has fallen to the low-water mark (RTCDataChannel's bufferedamountlow). */
	drain(): void;
	/** The channel closed or failed. No more messages will arrive. */
	close(): void;
}

/**
 * One ordered, reliable message channel of binary frames of at most MAX_FRAME_BYTES.
 *
 * For an RTCDataChannel: `binaryType = 'arraybuffer'`, set `bufferedAmountLowThreshold` below the session's
 * high-water mark (for example 256 KiB), and forward `message`, `bufferedamountlow` and `close`.
 */
export interface Transport {
	/** Queues one frame. May throw once the channel is closed; the session treats that as a disconnect. */
	send(frame: Uint8Array<ArrayBuffer>): void;
	/** Bytes queued and not yet sent, as RTCDataChannel.bufferedAmount. */
	readonly bufferedAmount: number;
	/** Sets the handlers, replacing earlier ones. `null` stops delivery to the session. */
	listen(handlers: TransportHandlers | null): void;
	close(): void;
}
