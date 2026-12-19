// One direct WebRTC connection, made from one handshake: a fresh RTCPeerConnection with one negotiated,
// ordered data channel. The SDP and ICE candidates travel only as sealed signals under that handshake's
// keys, so the Room can't put itself in the middle (docs/protocol.md §6).
//
// It reports exactly one end. Core has no timers, so noticing a dead connection is done here: a failed or
// long-disconnected connection, a closed channel, or a first connection that never opens in time.

import { MAX_FRAME_BYTES, type SignalChannel, type Transport } from '../core';
import { decodeSignal, encodeSignal, type SignalPayload } from './signal-payload';
import { DataChannelTransport } from './transport';

/** Labels the channel locally. It is negotiated (id 0), so the label never crosses the wire. */
const CHANNEL_LABEL = 'justsend/1';

/** How often the link checks for a peer connection closed under it, which fires no event. */
const WATCHDOG_MS = 1_000;

/**
 * - ice-failed: ICE found no working path between the two networks.
 * - timeout: the channel didn't open within the time allowed.
 * - failed: the connection failed after it was up.
 * - disconnected: the connection stayed disconnected past its grace period.
 * - closed: the channel or the connection closed.
 * - too-small: the channel can't carry a whole protocol frame.
 */
export type LinkEnd = 'ice-failed' | 'timeout' | 'failed' | 'disconnected' | 'closed' | 'too-small';

export interface PeerLinkOptions {
	/** The sender makes the offer; the host answers. */
	role: 'offerer' | 'answerer';
	iceServers: RTCIceServer[];
	/** This handshake's sealed signal channel. */
	signal: SignalChannel;
	/** Sends one sealed signal through the Room. */
	send(data: string): void;
	/** From now: the channel must open within this, or the link ends with `timeout`. */
	connectTimeoutMs: number;
	/** A connection disconnected for longer than this is dead. */
	disconnectedGraceMs: number;
	/** The data channel, as core's Transport (a DataChannelTransport). */
	onOpen(transport: Transport): void;
	/** Called once, unless the link was closed by close(). `wasOpen`: the channel had opened. */
	onEnd(reason: LinkEnd, wasOpen: boolean): void;
}

export class PeerLink {
	readonly #options: PeerLinkOptions;
	readonly #pc: RTCPeerConnection;
	readonly #channel: RTCDataChannel;
	readonly #transport: DataChannelTransport;
	#opened = false;
	#ended = false;
	#retired = false;
	#outbox: Promise<void> = Promise.resolve();
	#inbox: Promise<void> = Promise.resolve();
	#connectTimer: ReturnType<typeof setTimeout> | null = null;
	#graceTimer: ReturnType<typeof setTimeout> | null = null;
	readonly #watchdog: ReturnType<typeof setInterval>;

	constructor(options: PeerLinkOptions) {
		this.#options = options;
		const pc = new RTCPeerConnection({ iceServers: options.iceServers });
		this.#pc = pc;
		this.#channel = pc.createDataChannel(CHANNEL_LABEL, { negotiated: true, id: 0, ordered: true });
		this.#transport = new DataChannelTransport(this.#channel);

		pc.addEventListener('icecandidate', (event) => {
			const candidate = event.candidate;
			// A null candidate, or an empty one in older browsers, means gathering is complete.
			if (!candidate || candidate.candidate === '') {
				this.#sendPayload({ kind: 'end-of-candidates' });
				return;
			}
			const init = candidate.toJSON();
			this.#sendPayload({
				kind: 'candidate',
				candidate: init.candidate ?? '',
				sdpMid: init.sdpMid ?? null,
				sdpMLineIndex: init.sdpMLineIndex ?? null,
				usernameFragment: init.usernameFragment ?? null
			});
		});
		pc.addEventListener('iceconnectionstatechange', () => {
			if (pc.iceConnectionState === 'failed') this.#end(this.#opened ? 'failed' : 'ice-failed');
		});
		pc.addEventListener('connectionstatechange', () => this.#onConnectionState());
		this.#channel.addEventListener('open', () => this.#onOpen());
		this.#channel.addEventListener('close', () => this.#end('closed'));

		this.#connectTimer = setTimeout(() => {
			if (!this.#opened) this.#end('timeout');
		}, options.connectTimeoutMs);
		this.#watchdog = setInterval(() => {
			if (pc.signalingState === 'closed' || this.#channel.readyState === 'closed')
				this.#end('closed');
		}, WATCHDOG_MS);

		if (options.role === 'offerer') void this.#offer();
	}

	/** Whether the data channel is open and handed over. */
	get open(): boolean {
		return this.#opened && !this.#ended;
	}

	/**
	 * A sealed signal from the other side. One that doesn't open (an older handshake's, after a newer
	 * hello) or doesn't apply is ignored: stale signals are harmless.
	 */
	receive(data: string): void {
		this.#inbox = this.#inbox.then(async () => {
			if (this.#ended) return;
			let payload: SignalPayload | null;
			try {
				payload = decodeSignal(await this.#options.signal.open(data));
			} catch {
				return;
			}
			if (!payload || this.#ended) return;
			try {
				await this.#apply(payload);
			} catch {
				// A description that doesn't apply leaves no way to connect; a bad candidate only loses that path.
				if (payload.kind === 'description') this.#end('failed');
			}
		});
	}

	/** Ends the link without reporting it: the app is replacing it. */
	close(): void {
		this.#retired = true;
		this.#end('closed');
	}

	/**
	 * Ends the link without reporting it, but only after everything already queued on the channel has
	 * gone out, such as a cancel behind a full send buffer: closing the connection outright drops what is
	 * still buffered, and a slow uplink can take seconds to drain a mebibyte. Closing the channel first
	 * lets the browser finish sending, and the other side gets every message before the channel's close.
	 * The connection is closed anyway after `maxMs`, in case the channel can't drain at all.
	 */
	closeWhenSent(maxMs: number): void {
		if (this.#ended) return;
		this.#retired = true;
		if (this.#channel.readyState !== 'open') return this.#end('closed');
		this.#channel.close();
		const force = setTimeout(() => this.#end('closed'), maxMs);
		this.#channel.addEventListener('close', () => clearTimeout(force));
	}

	async #offer(): Promise<void> {
		try {
			const offer = await this.#pc.createOffer();
			if (this.#ended) return;
			await this.#pc.setLocalDescription(offer);
			if (this.#ended) return;
			this.#sendPayload({ kind: 'description', type: 'offer', sdp: offer.sdp ?? '' });
		} catch {
			this.#end('failed');
		}
	}

	async #apply(payload: SignalPayload): Promise<void> {
		const pc = this.#pc;
		switch (payload.kind) {
			case 'description': {
				// Each side accepts only what the other role sends, so a replayed own message can't confuse it.
				const expected = this.#options.role === 'offerer' ? 'answer' : 'offer';
				if (payload.type !== expected) return;
				await pc.setRemoteDescription({ type: payload.type, sdp: payload.sdp });
				if (payload.type === 'offer') {
					const answer = await pc.createAnswer();
					if (this.#ended) return;
					await pc.setLocalDescription(answer);
					if (this.#ended) return;
					this.#sendPayload({ kind: 'description', type: 'answer', sdp: answer.sdp ?? '' });
				}
				return;
			}
			case 'candidate':
				await pc.addIceCandidate({
					candidate: payload.candidate,
					sdpMid: payload.sdpMid,
					sdpMLineIndex: payload.sdpMLineIndex,
					usernameFragment: payload.usernameFragment
				});
				return;
			case 'end-of-candidates':
				await pc.addIceCandidate();
				return;
		}
	}

	/** Seals and sends in call order: the receiver accepts only the exact next counter. */
	#sendPayload(payload: SignalPayload): void {
		const bytes = encodeSignal(payload);
		this.#outbox = this.#outbox
			.then(async () => {
				if (this.#ended) return;
				const data = await this.#options.signal.seal(bytes);
				if (!this.#ended) this.#options.send(data);
			})
			.catch(() => undefined);
	}

	#onConnectionState(): void {
		switch (this.#pc.connectionState) {
			case 'connected':
				this.#clearGrace();
				return;
			case 'disconnected':
				// Often recovers by itself (a Wi-Fi hiccup), so it gets a grace period before it counts as dead.
				if (this.#graceTimer === null) {
					this.#graceTimer = setTimeout(() => {
						this.#graceTimer = null;
						if (this.#pc.connectionState === 'disconnected') this.#end('disconnected');
					}, this.#options.disconnectedGraceMs);
				}
				return;
			case 'failed':
				this.#end(this.#opened ? 'failed' : 'ice-failed');
				return;
			case 'closed':
				this.#end('closed');
				return;
			default:
				return;
		}
	}

	#onOpen(): void {
		if (this.#ended || this.#opened) return;
		// Every protocol frame must fit one message. Chrome allows 256 KiB and Firefox far more; a browser
		// that doesn't report it is assumed to allow the 64 KiB every engine has supported for years.
		const max = this.#pc.sctp?.maxMessageSize;
		if (typeof max === 'number' && max > 0 && max < MAX_FRAME_BYTES) {
			this.#end('too-small');
			return;
		}
		this.#opened = true;
		if (this.#connectTimer !== null) clearTimeout(this.#connectTimer);
		this.#connectTimer = null;
		this.#options.onOpen(this.#transport);
	}

	#end(reason: LinkEnd): void {
		if (this.#ended) return;
		this.#ended = true;
		if (this.#connectTimer !== null) clearTimeout(this.#connectTimer);
		this.#connectTimer = null;
		this.#clearGrace();
		clearInterval(this.#watchdog);
		// The session hears the channel is gone even when the browser didn't say so.
		this.#transport.shutdown();
		try {
			this.#pc.close();
		} catch {
			// Already closed.
		}
		if (!this.#retired) this.#options.onEnd(reason, this.#opened);
	}

	#clearGrace(): void {
		if (this.#graceTimer !== null) clearTimeout(this.#graceTimer);
		this.#graceTimer = null;
	}
}
