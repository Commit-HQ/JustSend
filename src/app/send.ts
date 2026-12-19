// The send page's controller: nothing touches the network until Send is pressed (link scanners open these
// pages). Then it joins the Room, answers the host's handshake, opens the direct connection as the offerer,
// and hands the data channel to one SenderSession.
//
// The sender is passive: a new hello from the host always wins. When its connection dies while files are
// moving, it waits briefly for the host's fresh hello and otherwise rejoins the room, which makes the host
// start over (docs/architecture.md).

import {
	isCoreError,
	MAX_FILES,
	parseLinkFragment,
	roomIdFor,
	roomMessageType,
	SenderHandshake,
	SenderSession,
	type EstablishedSession,
	type LinkParts,
	type SessionEvent
} from '../core';
import {
	checkHealth,
	newToken,
	PeerLink,
	roomUrl,
	SignalingClient,
	type DataChannelTransport,
	type LinkEnd,
	type SignalingEnd,
	type SignalingEvent
} from '../net';
import type { Mounted, Problem, SendActions, SendView } from '../ui/view';
import { backoffDelay, LINK_BACKOFF, SOCKET_BACKOFF } from './backoff';
import { createPageGuard, type PageGuard } from './guard';
import {
	CONNECTION_LOST,
	problemForFailure,
	senderCanRetry,
	senderProblemForEnd
} from './problems';
import type { Connection } from './receive-view';
import {
	isSending,
	pickView,
	problemView,
	sendPhase,
	transferView,
	type Picked
} from './send-view';
import { fileSource } from './source';
import { SpeedMeter } from './speed';
import {
	CONNECT_TIMEOUT_MS,
	DISCONNECTED_GRACE_MS,
	RECOVERY_LIMIT_MS,
	REJOIN_GRACE_MS,
	TICK_MS
} from './timing';

interface PickedFile extends Picked {
	readonly file: File;
}

/** Lets the cancel be sealed and queued on the channel before the channel is closed behind it. */
const CLOSE_DELAY_MS = 500;

/** The longest a stopped send's channel may take to drain before the connection is closed anyway. */
const DRAIN_LIMIT_MS = 15_000;

/** Wires the send page to the real thing. Fills in `actions`, which the page already calls. */
export function startSend(ui: Mounted<SendView>, actions: SendActions): void {
	const controller = new SendController(ui, createPageGuard());
	Object.assign(actions, controller.actions);
	void controller.init();
}

class SendController {
	readonly #ui: Mounted<SendView>;
	readonly #guard: PageGuard;
	/** One per page, not per connection: it lets this page take its own seat back (docs/signaling.md). */
	readonly #token = newToken();

	#screen: 'pick' | 'transfer' | 'problem' = 'pick';
	#problem: Problem = { kind: 'failed' };
	#canRetry = false;
	#link: LinkParts | null = null;
	#roomId: Promise<string> | null = null;
	#handshake: SenderHandshake | null = null;

	#picked: PickedFile[] = [];
	#nextId = 0;
	/** The current batch's files, in manifest order. */
	#batch: PickedFile[] = [];
	#session: SenderSession | null = null;
	#sessionFailed = false;

	#signaling: SignalingClient | null = null;
	#iceServers: RTCIceServer[] = [];
	#hostPresent = true;
	#peerLink: PeerLink | null = null;
	#connection: Connection = 'idle';
	/** This send has had a working connection; failures after it are drops, not "can't connect". */
	#everConnected = false;
	#reported = new Set<'ice-ok' | 'ice-failed'>();
	#recovery: { attempt: number } | null = null;
	#rejoinTimer: ReturnType<typeof setTimeout> | null = null;
	#attemptTimer: ReturnType<typeof setTimeout> | null = null;
	#deadline: ReturnType<typeof setTimeout> | null = null;
	#speed = new SpeedMeter();
	#ticker: ReturnType<typeof setInterval> | null = null;

	constructor(ui: Mounted<SendView>, guard: PageGuard) {
		this.#ui = ui;
		this.#guard = guard;
	}

	readonly actions: SendActions = {
		addFiles: (files) => this.#addFiles(files),
		removeFile: (id) => this.#removeFile(id),
		send: () => this.#send(),
		stop: () => this.#stop(),
		sendMore: () => this.#sendMore(),
		retry: () => this.#retry()
	};

	async init(): Promise<void> {
		const parsed = parseLinkFragment(location.hash);
		if (!parsed.ok) return this.#showProblem({ kind: 'link-invalid' });
		if (typeof RTCPeerConnection !== 'function') {
			return this.#showProblem({ kind: 'unsupported', what: 'webrtc' });
		}
		this.#link = parsed.link;
		this.#handshake = new SenderHandshake(parsed.link);
		// Derived locally; nothing is sent until Send.
		this.#roomId = roomIdFor(parsed.link);
		this.#render();
	}

	// --- Picking ---

	#addFiles(files: File[]): void {
		if (this.#screen !== 'pick') return;
		for (const file of files) {
			if (this.#picked.length >= MAX_FILES) break;
			this.#picked.push({ id: `f${this.#nextId++}`, name: file.name, size: file.size, file });
		}
		this.#render();
	}

	#removeFile(id: string): void {
		if (this.#screen !== 'pick') return;
		this.#picked = this.#picked.filter((file) => file.id !== id);
		this.#render();
	}

	// --- Sending ---

	#send(): void {
		if (this.#screen !== 'pick' || this.#picked.length === 0 || !this.#link) return;
		const batch = this.#picked;
		if (!this.#session || this.#sessionFailed || isSending(this.#session.snapshot())) {
			// A new session can't use the old one's connection: its keys were attached once already.
			this.#retireLink();
			this.#newSession();
		}
		try {
			this.#session!.start(fileSource(batch.map((picked) => picked.file)));
		} catch (error) {
			return this.#showProblem({
				kind: 'failed',
				detail: isCoreError(error) ? `${error.code}: ${error.message}` : String(error)
			});
		}
		this.#batch = batch;
		this.#picked = [];
		this.#screen = 'transfer';
		this.#speed.reset();
		this.#startTicker();
		this.#connect();
		this.#render();
	}

	#newSession(): void {
		const session = new SenderSession();
		session.on((event) => {
			if (this.#session === session) this.#onSession(event);
		});
		this.#session = session;
		this.#sessionFailed = false;
	}

	/** Makes sure a connection is coming. A live one carries the new batch as it is. */
	#connect(): void {
		if (this.#peerLink) return;
		const signaling = this.#signaling;
		if (signaling && !signaling.done) {
			// In the room with no connection: rejoining makes the host start a fresh handshake.
			if (signaling.ready) signaling.rejoin();
			return;
		}
		void this.#join();
	}

	async #join(): Promise<void> {
		const roomId = await this.#roomId;
		if (!roomId || this.#screen !== 'transfer') return;
		this.#hostPresent = true;
		const signaling: SignalingClient = new SignalingClient(
			{
				url: roomUrl(location, roomId, 'sender'),
				role: 'sender',
				token: this.#token,
				createSocket: (url) => new WebSocket(url),
				checkHealth: () => checkHealth(),
				retryDelay: (attempt) => backoffDelay(attempt, SOCKET_BACKOFF)
			},
			(event) => {
				if (this.#signaling === signaling) this.#onSignaling(event);
			}
		);
		this.#signaling = signaling;
		signaling.start();
	}

	#onSignaling(event: SignalingEvent): void {
		switch (event.type) {
			case 'ready':
				if (event.frame.type !== 'joined') return;
				this.#iceServers = event.frame.iceServers;
				this.#hostPresent = event.frame.hostPresent;
				break;
			case 'frame': {
				const frame = event.frame;
				if (frame.type === 'signal') {
					this.#onHostSignal(frame.data);
					return;
				}
				// Only for the page: the host's next hello is what restarts the connection.
				if (frame.type === 'host-left') this.#hostPresent = false;
				else if (frame.type === 'host-back') this.#hostPresent = true;
				break;
			}
			case 'down':
			case 'retrying':
				return;
			case 'ended':
				return this.#signalingEnded(event.end);
		}
		this.#render();
	}

	#signalingEnded(end: SignalingEnd): void {
		this.#signaling = null;
		if (this.#screen !== 'transfer') return;
		const snapshot = this.#session?.snapshot() ?? null;
		// After "Delivered", a room that ends isn't a problem yet: the next Send finds out.
		if (snapshot?.phase === 'done') return this.#render();
		this.#showProblem(senderProblemForEnd(end));
	}

	#onHostSignal(data: string): void {
		switch (roomMessageType(data)) {
			case 'hello':
				void this.#onHello(data);
				return;
			case 'accept':
				void this.#onAccept(data);
				return;
			case 'signal':
				this.#peerLink?.receive(data);
				return;
			default:
				return;
		}
	}

	async #onHello(data: string): Promise<void> {
		const handshake = this.#handshake;
		if (!handshake || this.#screen === 'problem' || !this.#session) return;
		// A new hello always wins: whatever connection or handshake there was is abandoned.
		this.#clearTimer('rejoin');
		this.#clearTimer('attempt');
		this.#retireLink();
		this.#connection = this.#recovery ? 'reconnecting' : 'connecting';
		this.#render();
		let init: string;
		try {
			init = await handshake.receiveHello(data);
		} catch (error) {
			// The key in the room isn't the link's. A stale hello (a newer one came) is just ignored.
			if (isCoreError(error) && error.code === 'pin-mismatch') {
				this.#showProblem(problemForFailure('pin-mismatch'));
			}
			return;
		}
		// The page may have moved on while the hello was being answered.
		if (this.#stopped()) return;
		this.#signaling?.send({ type: 'signal', data: init });
	}

	async #onAccept(data: string): Promise<void> {
		const handshake = this.#handshake;
		if (!handshake) return;
		let established: EstablishedSession;
		try {
			established = await handshake.receiveAccept(data);
		} catch {
			// A wrong or stale accept: the host starts over if it needs to.
			return;
		}
		if (this.#stopped() || !this.#session) return;
		this.#createLink(established);
	}

	#createLink(established: EstablishedSession): void {
		this.#retireLink();
		const link: PeerLink = new PeerLink({
			role: 'offerer',
			iceServers: this.#iceServers,
			signal: established.signal,
			send: (data) => this.#signaling?.send({ type: 'signal', data }),
			connectTimeoutMs: CONNECT_TIMEOUT_MS,
			disconnectedGraceMs: DISCONNECTED_GRACE_MS,
			onOpen: (transport) => this.#linkOpened(link, transport, established),
			onEnd: (reason, wasOpen) => this.#linkEnded(link, reason, wasOpen)
		});
		this.#peerLink = link;
	}

	#linkOpened(
		link: PeerLink,
		transport: DataChannelTransport,
		established: EstablishedSession
	): void {
		const session = this.#session;
		if (this.#peerLink !== link || !session) return;
		// Every attachment uses this handshake's fresh keys; core refuses reused ones. Attaching resumes an
		// unfinished batch.
		session.detach();
		try {
			session.attach(transport, established.keys);
		} catch (error) {
			return this.#showProblem({
				kind: 'failed',
				detail: isCoreError(error) ? error.code : String(error)
			});
		}
		this.#connection = 'open';
		if (!this.#everConnected) {
			this.#everConnected = true;
			this.#report('ice-ok');
		}
		this.#endRecovery();
		this.#render();
	}

	#linkEnded(link: PeerLink, reason: LinkEnd, _wasOpen: boolean): void {
		if (this.#peerLink !== link) return;
		this.#peerLink = null;
		this.#session?.detach();
		if (this.#screen === 'problem' || this.#sessionFailed) return;
		if (reason === 'too-small') return this.#showProblem({ kind: 'unsupported', what: 'webrtc' });
		if (!this.#everConnected && this.#screen === 'transfer') {
			// The first connection of this send never came up: the networks can't reach each other.
			this.#report('ice-failed');
			return this.#showProblem({ kind: 'cant-connect' });
		}
		if (this.#recovery || isSending(this.#session?.snapshot() ?? null)) {
			this.#beginRecovery();
			this.#connection = 'reconnecting';
			// First give the host a moment to send its fresh hello; it usually notices too.
			this.#scheduleRejoin(this.#recovery!.attempt === 0 ? REJOIN_GRACE_MS : this.#nextBackoff());
		} else {
			// Nothing moving: the next Send reconnects.
			this.#connection = 'idle';
		}
		this.#render();
	}

	#report(event: 'ice-ok' | 'ice-failed'): void {
		if (this.#reported.has(event)) return;
		if (this.#signaling?.send({ type: 'report', event })) this.#reported.add(event);
	}

	// --- Recovering a dropped connection ---

	#beginRecovery(): void {
		if (this.#recovery) return;
		this.#recovery = { attempt: 0 };
		this.#deadline = setTimeout(() => {
			this.#deadline = null;
			if (this.#recovery) this.#showProblem({ kind: 'failed', detail: CONNECTION_LOST });
		}, RECOVERY_LIMIT_MS);
	}

	#endRecovery(): void {
		this.#recovery = null;
		this.#clearTimer('rejoin');
		this.#clearTimer('attempt');
		this.#clearTimer('deadline');
	}

	#nextBackoff(): number {
		const recovery = this.#recovery!;
		return backoffDelay(Math.max(0, recovery.attempt - 1), LINK_BACKOFF);
	}

	#scheduleRejoin(delay: number): void {
		this.#clearTimer('rejoin');
		this.#clearTimer('attempt');
		this.#rejoinTimer = setTimeout(() => {
			this.#rejoinTimer = null;
			if (!this.#recovery || this.#peerLink) return;
			this.#recovery.attempt++;
			const signaling = this.#signaling;
			if (signaling && !signaling.done) signaling.rejoin();
			else void this.#join();
			// No hello at all within the time allowed: rejoin again, later.
			this.#attemptTimer = setTimeout(() => {
				this.#attemptTimer = null;
				if (this.#recovery && !this.#peerLink) this.#scheduleRejoin(this.#nextBackoff());
			}, CONNECT_TIMEOUT_MS);
		}, delay);
	}

	#retireLink(): void {
		const link = this.#peerLink;
		this.#peerLink = null;
		if (!link) return;
		link.close();
		this.#session?.detach();
	}

	// --- The transfer ---

	#onSession(event: SessionEvent): void {
		switch (event.type) {
			case 'refused':
				return this.#showProblem({ kind: 'storage-full' });
			case 'cancelled':
				if (event.by === 'peer') return this.#showProblem({ kind: 'stopped', by: 'them' });
				break;
			case 'failed':
				if (event.fatal) this.#sessionFailed = true;
				return this.#showProblem(problemForFailure(event.code));
			default:
				break;
		}
		this.#render();
	}

	#startTicker(): void {
		if (this.#ticker !== null) return;
		this.#ticker = setInterval(() => {
			const snapshot = this.#session?.snapshot() ?? null;
			if (this.#screen !== 'transfer' || !isSending(snapshot)) {
				if (this.#ticker !== null) clearInterval(this.#ticker);
				this.#ticker = null;
			} else if (snapshot) {
				this.#speed.sample(Date.now(), snapshot.confirmedBytes);
			}
			this.#render();
		}, TICK_MS);
	}

	// --- The person's other choices ---

	#stop(): void {
		if (this.#screen !== 'transfer') return;
		this.#session?.cancel();
		const link = this.#peerLink;
		this.#peerLink = null;
		// The cancel waits behind whatever the channel still buffers, up to a mebibyte of chunks; closing
		// the connection outright would drop it, and the host would wait for a reconnection instead.
		if (link) setTimeout(() => link.closeWhenSent(DRAIN_LIMIT_MS), CLOSE_DELAY_MS);
		this.#showProblem({ kind: 'stopped', by: 'you' });
	}

	#sendMore(): void {
		if (this.#screen === 'transfer' && this.#session?.snapshot().phase === 'done') {
			// The connection stays: the next batch goes over it.
			this.#picked = [];
		} else if (this.#screen === 'problem') {
			// What wasn't delivered, ready to send again or change.
			this.#picked = this.#undelivered();
		} else {
			return;
		}
		this.#screen = 'pick';
		this.#render();
	}

	#retry(): void {
		if (this.#screen !== 'problem' || !this.#canRetry) return;
		const session = this.#session;
		this.#everConnected = false;
		this.#screen = 'transfer';
		if (session && !this.#sessionFailed && isSending(session.snapshot())) {
			// The batch never got going (can't connect, busy): it continues on the next connection.
		} else {
			const remaining = this.#undelivered();
			if (remaining.length === 0) {
				this.#picked = [];
				this.#screen = 'pick';
				return this.#render();
			}
			this.#newSession();
			try {
				this.#session!.start(fileSource(remaining.map((picked) => picked.file)));
			} catch (error) {
				return this.#showProblem({ kind: 'failed', detail: String(error) });
			}
			this.#batch = remaining;
		}
		this.#speed.reset();
		this.#startTicker();
		this.#connect();
		this.#render();
	}

	#undelivered(): PickedFile[] {
		const files = this.#session?.snapshot().files;
		return this.#batch.filter((_, index) => files?.[index]?.state !== 'done');
	}

	/** Shows a problem and leaves: the connection and the room are let go. */
	#showProblem(problem: Problem): void {
		this.#problem = problem;
		this.#canRetry = senderCanRetry(problem);
		this.#screen = 'problem';
		this.#endRecovery();
		this.#retireLink();
		const signaling = this.#signaling;
		this.#signaling = null;
		signaling?.close();
		this.#connection = 'idle';
		this.#render();
	}

	#stopped(): boolean {
		return this.#screen === 'problem';
	}

	// --- Drawing ---

	#render(): void {
		const snapshot = this.#session?.snapshot() ?? null;
		const transferring =
			this.#screen === 'transfer' &&
			sendPhase({ snapshot, connection: this.#connection, hostPresent: this.#hostPresent }) !==
				'delivered';
		this.#guard.setOpen(transferring);
		this.#guard.setBusy(transferring);
		switch (this.#screen) {
			case 'pick':
				this.#ui.update(pickView(this.#picked));
				return;
			case 'transfer':
				this.#ui.update(
					transferView({
						batch: this.#batch,
						snapshot,
						connection: this.#connection,
						hostPresent: this.#hostPresent,
						bytesPerSecond: this.#speed.bytesPerSecond()
					})
				);
				return;
			case 'problem':
				this.#ui.update(problemView(this.#problem, this.#canRetry, this.#batch, snapshot));
				return;
		}
	}

	#clearTimer(which: 'rejoin' | 'attempt' | 'deadline'): void {
		const timer =
			which === 'rejoin'
				? this.#rejoinTimer
				: which === 'attempt'
					? this.#attemptTimer
					: this.#deadline;
		if (timer !== null) clearTimeout(timer);
		if (which === 'rejoin') this.#rejoinTimer = null;
		else if (which === 'attempt') this.#attemptTimer = null;
		else this.#deadline = null;
	}
}
