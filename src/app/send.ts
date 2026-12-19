// The send page's controller: nothing touches the network until Send is pressed (link scanners open these
// pages). Then it joins the Room, answers the host's handshake, opens the direct connection as the offerer,
// and hands the data channel to one SenderSession.
//
// The sender is passive: a new hello from the host always wins, once the handshake it starts has proved
// itself with the host's accept. When its connection dies while files are moving, it waits briefly for the
// host's fresh hello and otherwise rejoins the room, which makes the host start over. A direct connection
// that is open never depends on the Room: losing the Room only matters once that connection is gone
// (docs/architecture.md).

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
	newToken,
	type Health,
	type LinkEnd,
	type SignalingEnd,
	type SignalingEvent
} from '../net';
import type { Transport } from '../core';
import type { Mounted, Problem, SendActions, SendView } from '../ui/view';
import { backoffDelay, LINK_BACKOFF } from './backoff';
import { browserPageDeps, type Link, type PageDeps, type Signaling } from './deps';
import {
	CONNECTION_LOST,
	isConnectionNotice,
	noticeForView,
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
	ANSWER_TIMEOUT_MS,
	CANT_CONNECT_STAY_MS,
	CONNECT_TIMEOUT_MS,
	DISCONNECTED_GRACE_MS,
	RECOVERY_LIMIT_MS,
	REJOIN_GRACE_MS,
	ROOM_UNREACHABLE_LIMIT_MS,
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
	const controller = new SendController(ui, browserPageDeps());
	Object.assign(actions, controller.actions);
	void controller.init();
}

export class SendController {
	readonly #ui: Mounted<SendView>;
	readonly #deps: PageDeps;
	/** One per page, not per connection: it lets this page take its own seat back (docs/signaling.md). */
	readonly #token = newToken();

	#screen: 'pick' | 'transfer' | 'problem' = 'pick';
	#problem: Problem = { kind: 'failed' };
	#canRetry = false;
	#link: LinkParts | null = null;
	#roomId: Promise<string> | null = null;
	#handshake: SenderHandshake | null = null;

	#picked: PickedFile[] = [];
	/** Files of the last pick that didn't fit in the transfer, for the hint. */
	#notAdded = 0;
	#nextId = 0;
	/** The current batch's files, in manifest order. */
	#batch: PickedFile[] = [];
	#session: SenderSession | null = null;
	#sessionFailed = false;

	#signaling: Signaling | null = null;
	#iceServers: RTCIceServer[] = [];
	#hostPresent = true;
	#peerLink: Link | null = null;
	#connection: Connection = 'idle';
	/** Offline, or the Room can't be reached: shown while the transfer goes on. */
	#notice: Problem | null = null;
	/**
	 * The Room ended for this page while a direct connection was carrying files. The transfer goes on over
	 * it; this is shown if the connection goes too, since there is then no way back in.
	 */
	#roomGone: Problem | null = null;
	/** The host's answer is overdue (ANSWER_TIMEOUT_MS), and how often that led to a rejoin. */
	#answerTimer: ReturnType<typeof setTimeout> | null = null;
	#answerRejoins = 0;
	/**
	 * The socket to the Room dropped after this page was in it, and isn't back yet; what /api/health said
	 * last; and how long a send with no direct connection waits for it (ROOM_UNREACHABLE_LIMIT_MS).
	 */
	#roomDown = false;
	#lastHealth: Health = 'ok';
	#unreachableTimer: ReturnType<typeof setTimeout> | null = null;
	/** Lets go of the room a while after "can't connect", which stays in it (CANT_CONNECT_STAY_MS). */
	#stayTimer: ReturnType<typeof setTimeout> | null = null;
	/** This send has had a working connection; failures after it are drops, not "can't connect". */
	#everConnected = false;
	#reported = new Set<'ice-ok' | 'ice-failed'>();
	#recovery: { attempt: number } | null = null;
	#rejoinTimer: ReturnType<typeof setTimeout> | null = null;
	#attemptTimer: ReturnType<typeof setTimeout> | null = null;
	#deadline: ReturnType<typeof setTimeout> | null = null;
	#speed = new SpeedMeter();
	#ticker: ReturnType<typeof setInterval> | null = null;

	constructor(ui: Mounted<SendView>, deps: PageDeps) {
		this.#ui = ui;
		this.#deps = deps;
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
		const parsed = parseLinkFragment(this.#deps.location.hash);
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
		this.#notAdded = 0;
		for (const file of files) {
			// Past the protocol's limit, files are counted rather than silently dropped.
			if (this.#picked.length >= MAX_FILES) this.#notAdded++;
			else this.#picked.push({ id: `f${this.#nextId++}`, name: file.name, size: file.size, file });
		}
		this.#render();
	}

	#removeFile(id: string): void {
		if (this.#screen !== 'pick') return;
		this.#picked = this.#picked.filter((file) => file.id !== id);
		this.#notAdded = 0;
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
		this.#notAdded = 0;
		this.#screen = 'transfer';
		this.#answerRejoins = 0;
		this.#speed.reset();
		this.#startTicker();
		this.#connect();
		this.#syncAnswerTimer();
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
		if (!roomId || this.#screen !== 'transfer' || (this.#signaling && !this.#signaling.done)) {
			return;
		}
		this.#hostPresent = true;
		// A new seat in the room: whatever ended the last one is behind us.
		this.#roomGone = null;
		this.#roomDown = false;
		this.#lastHealth = 'ok';
		const signaling: Signaling = this.#deps.signaling(
			{ roomId, role: 'sender', token: this.#token },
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
				this.#roomDown = false;
				this.#lastHealth = 'ok';
				if (isConnectionNotice(this.#notice)) this.#notice = null;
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
				// Reconnecting already; the hello can't come meanwhile, so the wait for it pauses.
				this.#roomDown = true;
				break;
			case 'retrying':
				this.#roomDown = true;
				this.#lastHealth = event.health;
				// A direct connection that is open carries on without the Room; without one, being offline is
				// the likelier cause, and the person can do something about it.
				this.#notice =
					event.health === 'offline' && !this.#peerLink?.open
						? { kind: 'offline' }
						: { kind: 'server-unreachable' };
				break;
			case 'ended':
				return this.#signalingEnded(event.end);
		}
		this.#syncAnswerTimer();
		this.#syncUnreachable();
		this.#render();
	}

	#signalingEnded(end: SignalingEnd): void {
		this.#signaling = null;
		this.#clearTimer('answer');
		this.#clearTimer('stay');
		if (this.#screen !== 'transfer') return;
		const snapshot = this.#session?.snapshot() ?? null;
		// After "Delivered", a room that ends isn't a problem yet: the next Send finds out.
		if (snapshot?.phase === 'done') return this.#render();
		const problem = senderProblemForEnd(end);
		if (this.#peerLink?.open) {
			// The files go over the direct connection, which doesn't need the Room. The problem waits until
			// that connection goes too. A host that stopped or a link that ended is heard over the channel
			// or shown then; only an unreachable Room is worth a word now.
			this.#roomGone = problem;
			if (['busy-today', 'server-unreachable', 'offline', 'failed'].includes(problem.kind)) {
				this.#notice = { kind: 'server-unreachable' };
			}
			return this.#render();
		}
		this.#showProblem(problem);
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
		this.#clearTimer('rejoin');
		this.#clearTimer('attempt');
		// A new hello wins over a handshake still under way, and over a connection that never opened. An
		// open one stays until the new handshake's accept proves the hello was the host's own and fresh: a
		// replayed hello passes the pin check, and must not be able to interrupt a transfer.
		if (!this.#peerLink?.open) {
			this.#retireLink();
			this.#connection = this.#recovery ? 'reconnecting' : 'connecting';
			this.#render();
		}
		let init: string;
		try {
			init = await handshake.receiveHello(data);
		} catch (error) {
			// The key in the room isn't the link's: someone else holds the room. A connection already open was
			// made with the link's own key, so it carries on; without one, there is no way to reach the host.
			// A stale hello (a newer one came) is just ignored.
			if (isCoreError(error) && error.code === 'pin-mismatch' && !this.#peerLink?.open) {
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
		// The accept proved the handshake: now the old connection, if any, gives way.
		this.#retireLink();
		this.#clearTimer('answer');
		this.#answerRejoins = 0;
		// Replacing a connection that was open pauses the files as a drop does.
		this.#connection =
			this.#recovery || this.#connection === 'open' || this.#connection === 'reconnecting'
				? 'reconnecting'
				: 'connecting';
		const link: Link = this.#deps.peerLink({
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
		this.#render();
	}

	#linkOpened(link: Link, transport: Transport, established: EstablishedSession): void {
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
		if (isConnectionNotice(this.#notice) && !this.#roomDown) this.#notice = null;
		this.#endRecovery();
		this.#syncUnreachable();
		this.#render();
	}

	#linkEnded(link: Link, reason: LinkEnd, _wasOpen: boolean): void {
		if (this.#peerLink !== link) return;
		this.#peerLink = null;
		this.#session?.detach();
		if (this.#screen === 'problem' || this.#sessionFailed) return;
		if (reason === 'too-small') return this.#showProblem({ kind: 'unsupported', what: 'webrtc' });
		// The Room had already ended for this page: with the connection gone too, there is no way back.
		if (this.#roomGone && isSending(this.#session?.snapshot() ?? null)) {
			return this.#showProblem(this.#roomGone);
		}
		if (!this.#everConnected && this.#screen === 'transfer') {
			// The first connection of this send never came up: the networks can't reach each other. The page
			// stays in the room, so the host's own timer ends its side with this sender still there and it
			// says so too; leaving would look like a sender who closed the tab, about which it says nothing.
			this.#report('ice-failed');
			return this.#showProblem({ kind: 'cant-connect' }, { stay: true });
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
		this.#syncAnswerTimer();
		this.#syncUnreachable();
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
			if (!this.#recovery) return;
			// Without the Room no reconnection could be set up: that is the more useful thing to say.
			this.#showProblem(
				this.#roomDown ? this.#unreachable() : { kind: 'failed', detail: CONNECTION_LOST }
			);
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

	// --- Waiting for the host's answer ---

	/**
	 * Runs the answer timer exactly while a first connection waits on the host: in the room, the host's
	 * socket there too, files to send, and no handshake accepted yet. Recovery has timers of its own, and a
	 * socket that is down or a host that is away pause the wait, since no answer could come meanwhile.
	 */
	#syncAnswerTimer(): void {
		const waiting =
			this.#screen === 'transfer' &&
			!this.#peerLink &&
			!this.#recovery &&
			this.#hostPresent &&
			this.#signaling?.ready === true &&
			isSending(this.#session?.snapshot() ?? null);
		if (!waiting) return this.#clearTimer('answer');
		if (this.#answerTimer !== null) return;
		this.#answerTimer = setTimeout(() => {
			this.#answerTimer = null;
			this.#noAnswer();
		}, ANSWER_TIMEOUT_MS);
	}

	// --- Waiting for the Room ---

	/**
	 * Bounds the wait for the Room while there is no direct connection: nothing can move without one, and
	 * none can be set up without the Room. A busy day won't pass before midnight, so it is said at once;
	 * anything else gets ROOM_UNREACHABLE_LIMIT_MS to come back. An open connection doesn't need the Room,
	 * so the transfer just goes on.
	 */
	#syncUnreachable(): void {
		const stuck =
			this.#screen === 'transfer' &&
			this.#roomDown &&
			!this.#peerLink?.open &&
			this.#signaling !== null &&
			!this.#signaling.done &&
			isSending(this.#session?.snapshot() ?? null);
		if (!stuck) return this.#clearTimer('unreachable');
		if (this.#lastHealth === 'busy') return this.#showProblem(this.#unreachable());
		if (this.#unreachableTimer !== null) return;
		this.#unreachableTimer = setTimeout(() => {
			this.#unreachableTimer = null;
			this.#showProblem(this.#unreachable());
		}, ROOM_UNREACHABLE_LIMIT_MS);
	}

	/** Why the Room can't be reached, by what /api/health said last. */
	#unreachable(): Problem {
		switch (this.#lastHealth) {
			case 'busy':
				return senderProblemForEnd({ kind: 'unavailable', health: 'busy' });
			case 'offline':
				return { kind: 'offline' };
			case 'ok':
				return { kind: 'server-unreachable' };
		}
	}

	/** The host's page is in the room but silent. Rejoining makes it start over, once; then say so. */
	#noAnswer(): void {
		const signaling = this.#signaling;
		if (this.#answerRejoins < 1 && signaling && !signaling.done) {
			this.#answerRejoins++;
			signaling.rejoin();
			return this.#syncAnswerTimer();
		}
		this.#showProblem({ kind: 'not-answering' });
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
		this.#notAdded = 0;
		if (this.#screen === 'transfer' && this.#session?.snapshot().phase === 'done') {
			// The connection stays: the next batch goes over it.
			this.#picked = [];
		} else if (this.#screen === 'problem') {
			// What wasn't delivered, ready to send again or change. A room still held after "can't connect"
			// is let go: the next Send joins afresh.
			this.#leaveRoom();
			this.#picked = this.#undelivered();
		} else {
			return;
		}
		this.#screen = 'pick';
		this.#render();
	}

	#retry(): void {
		if (this.#screen !== 'problem' || !this.#canRetry) return;
		this.#clearTimer('stay');
		const session = this.#session;
		this.#everConnected = false;
		this.#answerRejoins = 0;
		// A room kept after "can't connect" may be reconnecting, and its notice still holds.
		if (!this.#roomDown) this.#notice = null;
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
		// Still in the room after "can't connect": rejoining makes the host start a new handshake.
		this.#connect();
		this.#syncAnswerTimer();
		// A socket that dropped meanwhile is still reconnecting: from now, that wait counts again.
		this.#syncUnreachable();
		this.#render();
	}

	#undelivered(): PickedFile[] {
		const files = this.#session?.snapshot().files;
		return this.#batch.filter((_, index) => files?.[index]?.state !== 'done');
	}

	/**
	 * Shows a problem and leaves: the connection and the room are let go. With `stay`, the page keeps its
	 * seat in the room for CANT_CONNECT_STAY_MS, or until Try again uses it or Choose files again lets it go.
	 */
	#showProblem(problem: Problem, { stay = false }: { stay?: boolean } = {}): void {
		this.#problem = problem;
		this.#canRetry = senderCanRetry(problem);
		this.#screen = 'problem';
		this.#endRecovery();
		this.#clearTimer('answer');
		this.#clearTimer('unreachable');
		this.#retireLink();
		this.#connection = 'idle';
		this.#notice = null;
		this.#roomGone = null;
		if (stay && this.#signaling && !this.#signaling.done) {
			// The socket's own state (down, health) is still tracked, for Try again.
			this.#clearTimer('stay');
			this.#stayTimer = setTimeout(() => {
				this.#stayTimer = null;
				if (this.#screen === 'problem') this.#leaveRoom();
			}, CANT_CONNECT_STAY_MS);
		} else {
			this.#leaveRoom();
		}
		this.#render();
	}

	/** Lets go of the room, if the page is still in it. */
	#leaveRoom(): void {
		this.#clearTimer('stay');
		const signaling = this.#signaling;
		this.#signaling = null;
		signaling?.close();
		this.#roomDown = false;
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
		this.#deps.guard.setOpen(transferring);
		this.#deps.guard.setBusy(transferring);
		switch (this.#screen) {
			case 'pick':
				this.#ui.update(pickView(this.#picked, this.#notAdded));
				return;
			case 'transfer':
				this.#ui.update(
					transferView({
						batch: this.#batch,
						snapshot,
						connection: this.#connection,
						hostPresent: this.#hostPresent,
						bytesPerSecond: this.#speed.bytesPerSecond(),
						notice: noticeForView(this.#notice, this.#peerLink?.open === true)
					})
				);
				return;
			case 'problem':
				this.#ui.update(problemView(this.#problem, this.#canRetry, this.#batch, snapshot));
				return;
		}
	}

	#clearTimer(which: 'rejoin' | 'attempt' | 'deadline' | 'answer' | 'unreachable' | 'stay'): void {
		const timers = {
			rejoin: this.#rejoinTimer,
			attempt: this.#attemptTimer,
			deadline: this.#deadline,
			answer: this.#answerTimer,
			unreachable: this.#unreachableTimer,
			stay: this.#stayTimer
		};
		const timer = timers[which];
		if (timer !== null) clearTimeout(timer);
		if (which === 'rejoin') this.#rejoinTimer = null;
		else if (which === 'attempt') this.#attemptTimer = null;
		else if (which === 'deadline') this.#deadline = null;
		else if (which === 'answer') this.#answerTimer = null;
		else if (which === 'unreachable') this.#unreachableTimer = null;
		else this.#stayTimer = null;
	}
}
