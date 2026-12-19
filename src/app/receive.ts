// The receive page's controller: makes the link, waits in the Room, runs a handshake and a direct
// connection for each sender connection, and feeds the data channel to one ReceiverSession per link.
//
// The host always starts handshakes (docs/architecture.md): on `peer-joined` from a new sender, on a
// `claimed` naming a sender it has no live channel with, and when its connection dies while that sender is
// still in the room. A sender coming back on a new socket (`returning`) keeps an open channel. Handshakes
// go through a small budget, so joins can't run the host's socket into the Room's frame limit. A channel
// that is open never depends on the Room: losing the Room ends the link only once no channel is open.
// The decisions are pure functions next to this file; this class only holds the state and moves events.

import {
	createHostIdentity,
	formatLink,
	HostHandshake,
	isCoreError,
	ReceiverSession,
	roomMessageType,
	SinkError,
	type EstablishedSession,
	type SessionEvent,
	type Sink,
	type Transport
} from '../core';
import {
	BrowserSink,
	canPickFolder,
	detectStorage,
	FolderPickError,
	FolderSink,
	openBrowserSink,
	pickFolderSink,
	purgeLeftovers,
	type StorageMode
} from '../files';
import {
	newToken,
	ROOM_FRAMES_PER_MINUTE,
	type Health,
	type LinkEnd,
	type SignalingEvent
} from '../net';
import type {
	FileRow,
	Mounted,
	Problem,
	ReceiveActions,
	ReceiveView,
	StorageKind
} from '../ui/view';
import { backoffDelay, LINK_BACKOFF } from './backoff';
import { browserPageDeps, type Link, type PageDeps, type Signaling } from './deps';
import {
	CONNECTION_LOST,
	hostProblemForEnd,
	isConnectionNotice,
	noticeForView,
	problemForFailure
} from './problems';
import {
	hostBatchRows,
	hostPhase,
	hostSessionView,
	isReceiving,
	type Connection,
	type HostBatch,
	type HostSessionState
} from './receive-view';
import { SpeedMeter } from './speed';
import {
	CONNECT_TIMEOUT_MS,
	DISCONNECTED_GRACE_MS,
	RECOVERY_LIMIT_MS,
	ROOM_HOST_GRACE_MS,
	TICK_MS
} from './timing';

/** Where files go: a FolderSink or a BrowserSink, which add saving, clearing and permissions. */
type AppSink = Sink;

/** Lets the receiver's cancel reach the sender over the channel before the connection is closed. */
const CLOSE_DELAY_MS = 500;

/**
 * Handshakes the host starts in a burst, and then one every HANDSHAKE_REFILL_MS. Honest reconnections need
 * one to three; a page joining and leaving over and over gets no more than this.
 */
export const HANDSHAKE_BURST = 4;
export const HANDSHAKE_REFILL_MS = 5_000;

/**
 * What one handshake may cost the host in frames: hello, accept, the sealed answer, a few candidates and
 * their end. Usually six.
 */
const HANDSHAKE_FRAMES = 8;

/** The host's own ceiling, kept under the Room's 120 a minute so a burst of candidates still fits. */
const FRAME_BUDGET = ROOM_FRAMES_PER_MINUTE - 20;

/** What the receive page takes from the browser: the Room, the connection, and where files go. */
export interface ReceiveDeps extends PageDeps {
	storage: {
		canPickFolder(): boolean;
		detect(): Promise<StorageMode>;
		/** Opens the folder picker or browser storage. Called inside the click, with nothing before it. */
		open(): Promise<AppSink | null>;
		purgeLeftovers(): Promise<unknown>;
	};
}

function browserReceiveDeps(): ReceiveDeps {
	return {
		...browserPageDeps(),
		storage: {
			canPickFolder,
			detect: detectStorage,
			open: () => (canPickFolder() ? pickFolderSink() : openBrowserSink()),
			purgeLeftovers
		}
	};
}

/** Wires the receive page to the real thing. Fills in `actions`, which the page already calls. */
export function startReceive(ui: Mounted<ReceiveView>, actions: ReceiveActions): void {
	const controller = new ReceiveController(ui, browserReceiveDeps());
	Object.assign(actions, controller.actions);
	void controller.init();
}

interface Recovery {
	readonly since: number;
	attempt: number;
}

/** The current connection, and the peer id its signals go to: a returning sender's new one. */
interface LinkEntry {
	peer: string;
	readonly link: Link;
}

export class ReceiveController {
	readonly #ui: Mounted<ReceiveView>;
	readonly #deps: ReceiveDeps;

	#screen: 'start' | 'session' | 'ended' = 'start';
	#storage: StorageKind | 'none';
	#creating = false;
	#ended: Problem | null = null;
	#sink: AppSink | null = null;

	// One link: its identity, the Room, and the transfer session.
	#generation = 0;
	#handshake: HostHandshake | null = null;
	#receiver: ReceiverSession | null = null;
	#signaling: Signaling | null = null;
	#closing = false;
	#linkText = '';
	#expiresAt = 0;
	#iceServers: RTCIceServer[] = [];
	/** The sender in the room now, if any. */
	#peer: string | null = null;
	#link: LinkEntry | null = null;
	#connection: Connection = 'idle';
	#notice: Problem | null = null;
	#recovery: Recovery | null = null;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#helloTimer: ReturnType<typeof setTimeout> | null = null;
	#deadline: ReturnType<typeof setTimeout> | null = null;

	// The handshake budget: tokens left, when they were last topped up, and a held-back handshake.
	#tokens = HANDSHAKE_BURST;
	#tokensAt = 0;
	#heldTimer: ReturnType<typeof setTimeout> | null = null;
	/** The last peer kicked, so a burst of bad inits from one socket costs one kick. */
	#kicked: string | null = null;

	// The Room, when it can't be reached: since when, what /api/health said, and why the link must end
	// once no channel is open.
	#lostTimer: ReturnType<typeof setTimeout> | null = null;
	#lastHealth: Health = 'ok';
	#roomLost: Problem | null = null;

	// Files: rows of earlier batches, and the current batch's number.
	#earlier: FileRow[] = [];
	#seq = 0;
	#hasBatch = false;
	/** The current batch's rows as last drawn, frozen into #earlier when the next batch starts. */
	#lastRows: FileRow[] = [];
	#saved = new Set<string>();
	#speed = new SpeedMeter();
	#ticker: ReturnType<typeof setInterval> | null = null;

	constructor(ui: Mounted<ReceiveView>, deps: ReceiveDeps) {
		this.#ui = ui;
		this.#deps = deps;
		this.#storage = deps.storage.canPickFolder() ? 'folder' : 'browser';
	}

	readonly actions: ReceiveActions = {
		createLink: () => this.#createLink(),
		closeLink: () => this.#closeLink(),
		save: (id) => this.#save(id),
		saveAll: () => this.#saveAll(),
		clearStored: () => this.#clearStored(),
		newLink: () => this.#newLink(),
		retry: () => this.#newLink(),
		regrant: () => this.#regrant()
	};

	async init(): Promise<void> {
		// Plaintext that closed or crashed tabs left in browser storage goes first, never in a click.
		void this.#deps.storage.purgeLeftovers();
		if (typeof RTCPeerConnection !== 'function') {
			return this.#end({ kind: 'unsupported', what: 'webrtc' });
		}
		this.#render();
		const mode = await this.#deps.storage.detect();
		if (this.#screen !== 'start' || this.#creating) return;
		if (mode === 'private-window') return this.#end({ kind: 'private-window' });
		if (mode === 'unsupported') return this.#end({ kind: 'unsupported', what: 'storage' });
		this.#storage = mode;
		this.#render();
	}

	// --- Actions ---

	#createLink(): void {
		if (this.#screen !== 'start' || this.#creating || this.#storage === 'none') return;
		// First thing in the click: the folder picker needs the click's user activation, and Firefox asks
		// for persistent storage only during one.
		const opening = this.#deps.storage.open();
		this.#creating = true;
		this.#render();
		opening.then(
			(sink) => {
				if (!sink) {
					// Cancelled the picker: back to the start, quietly.
					this.#creating = false;
					this.#render();
					return;
				}
				this.#sink = sink;
				this.#storage = sink.kind;
				void this.#openLink();
			},
			(error: unknown) => this.#startFailed(error)
		);
	}

	#startFailed(error: unknown): void {
		this.#creating = false;
		if (error instanceof FolderPickError) {
			if (error.code === 'denied' || error.code === 'needs-click') return this.#render();
			if (error.code === 'unsupported') return this.#end({ kind: 'unsupported', what: 'storage' });
		}
		if (error instanceof SinkError && error.code === 'storage-full')
			return this.#end({ kind: 'storage-full' });
		this.#end({ kind: 'failed', detail: error instanceof Error ? error.message : String(error) });
	}

	#closeLink(): void {
		if (this.#screen !== 'session') return;
		this.#closing = true;
		// Cancels the file in progress and tells the sender, then ends the room for everyone.
		this.#receiver?.cancel();
		this.#finish({ kind: 'stopped', by: 'you' }, CLOSE_DELAY_MS);
	}

	#newLink(): void {
		if (this.#screen === 'start') return;
		this.#teardown(0);
		const sink = this.#sink;
		if (!sink) {
			this.#ended = null;
			this.#screen = 'start';
			return this.#render();
		}
		const rows = this.#rows();
		if (sink instanceof FolderSink) {
			// The same folder, no picker: a new FolderSink makes the next dated subfolder in it.
			this.#sink = new FolderSink(sink.folder);
			this.#earlier = [];
			this.#saved.clear();
		} else {
			// The same browser storage, so files from the last link stay listed and saveable until the person
			// saves or clears them. Nothing unsaved is ever deleted without the two-step Clear.
			this.#earlier = rows.filter((row) => row.state === 'done');
		}
		this.#hasBatch = false;
		this.#lastRows = [];
		this.#ended = null;
		this.#notice = null;
		this.#screen = 'start';
		this.#creating = true;
		this.#render();
		void this.#openLink();
	}

	#save(id: string): void {
		const sink = this.#sink;
		if (!(sink instanceof BrowserSink)) return;
		const row = this.#rows().find((file) => file.id === id && file.state === 'done');
		if (!row) return;
		sink.save(row.name).then(
			() => {
				this.#saved.add(id);
				this.#render();
			},
			() => undefined
		);
	}

	#saveAll(): void {
		const sink = this.#sink;
		if (!(sink instanceof BrowserSink)) return;
		const done = this.#rows().filter((row) => row.state === 'done');
		sink.saveAll().then(
			() => {
				for (const row of done) this.#saved.add(row.id);
				this.#render();
			},
			() => undefined
		);
	}

	#clearStored(): void {
		const sink = this.#sink;
		if (!(sink instanceof BrowserSink)) return;
		// The person confirmed deleting what is stored, which includes a file still arriving. The sender is
		// told the recipient stopped, which is what happened: the two-step Clear says it deletes that file.
		if (this.#receiver && isReceiving(this.#batch())) this.#receiver.cancel();
		sink.clear().then(
			() => {
				this.#earlier = [];
				this.#lastRows = [];
				this.#hasBatch = false;
				this.#saved.clear();
				this.#render();
			},
			() => undefined
		);
	}

	#regrant(): void {
		const sink = this.#sink;
		if (!(sink instanceof FolderSink)) return;
		// Straight from the click: the browser asks only during one.
		sink.requestPermission().then(
			(granted) => {
				if (granted && this.#notice?.kind === 'permission-lost') {
					this.#notice = null;
					this.#render();
				}
			},
			() => undefined
		);
	}

	// --- The link ---

	async #openLink(): Promise<void> {
		const generation = ++this.#generation;
		const sink = this.#sink;
		if (!sink) return;
		this.#closing = false;
		this.#peer = null;
		this.#connection = 'idle';
		this.#roomLost = null;
		this.#kicked = null;
		this.#tokens = HANDSHAKE_BURST;
		this.#tokensAt = Date.now();
		let identity;
		try {
			identity = await createHostIdentity();
		} catch (error) {
			return this.#end({ kind: 'failed', detail: `key generation: ${String(error)}` });
		}
		if (generation !== this.#generation) return;
		this.#handshake = new HostHandshake(identity);
		this.#linkText = formatLink(this.#deps.location.origin, identity.link);
		const receiver = new ReceiverSession(sink);
		receiver.on((event) => {
			if (this.#receiver === receiver) this.#onSession(event);
		});
		this.#receiver = receiver;
		const signaling: Signaling = this.#deps.signaling(
			{ roomId: identity.roomId, role: 'host', token: newToken() },
			(event) => {
				if (this.#signaling === signaling) this.#onSignaling(event);
			}
		);
		this.#signaling = signaling;
		signaling.start();
	}

	#onSignaling(event: SignalingEvent): void {
		switch (event.type) {
			case 'ready': {
				if (event.frame.type !== 'claimed') return;
				const frame = event.frame;
				this.#expiresAt = frame.expiresAt;
				this.#iceServers = frame.iceServers;
				if (this.#screen === 'start') {
					this.#screen = 'session';
					this.#creating = false;
				}
				// Back in the room: whatever was said about reaching it is over.
				this.#clearTimer('lost');
				this.#roomLost = null;
				this.#lastHealth = 'ok';
				if (this.#notice?.kind === 'offline' || this.#notice?.kind === 'server-unreachable') {
					this.#notice = null;
				}
				this.#peer = frame.peer;
				const current = this.#link;
				if (frame.peer && current?.link.open && (current.peer === frame.peer || frame.returning)) {
					// Back after a blip: a live channel with the same sender carries on untouched. When the
					// sender's socket dropped too and it came back first, it has a new peer id, and the Room says
					// it is the same page (`returning`): its signals now go to and come from the new id.
					current.peer = frame.peer;
				} else if (frame.peer) {
					this.#requestHandshake();
				}
				break;
			}
			case 'frame': {
				const frame = event.frame;
				if (frame.type === 'peer-joined') {
					this.#peer = frame.peer;
					const current = this.#link;
					if (frame.returning && current?.link.open) {
						// The same sender page on a new socket, as after a network blip: its channel is still
						// open and carries on, its signals now coming from and going to the new peer id. If its
						// connection had died instead, it closed it first, and that ends this side too, which
						// starts a handshake below (#linkEnded).
						current.peer = frame.peer;
					} else {
						this.#requestHandshake();
					}
				} else if (frame.type === 'peer-left') {
					if (this.#peer !== frame.peer) return;
					this.#peer = null;
					this.#clearTimer('retry');
					this.#clearTimer('hello');
					// The channel, if any, lives on its own: a sender whose socket blipped is still sending.
					if (!this.#link && this.#connection === 'connecting') this.#connection = 'idle';
				} else if (frame.type === 'signal') {
					if (frame.from === this.#peer) this.#onPeerSignal(frame.from, frame.data);
					return;
				}
				break;
			}
			case 'down':
				this.#signalingLost();
				return;
			case 'retrying':
				this.#signalingLost();
				this.#lastHealth = event.health;
				if (this.#screen !== 'session') return;
				// With a channel open, files keep coming whatever the cause; without one, being offline is the
				// likelier cause, and the person can do something about it.
				this.#notice =
					event.health === 'offline' && !this.#link?.link.open
						? { kind: 'offline' }
						: { kind: 'server-unreachable' };
				break;
			case 'ended': {
				if (this.#closing) return;
				const problem = hostProblemForEnd(event.end);
				if (this.#link?.link.open) {
					// A direct connection doesn't need the Room: the link ends when the channel does.
					this.#signaling = null;
					this.#clearTimer('lost');
					this.#roomLost = problem;
					if (problem.kind !== 'expired') this.#notice = { kind: 'server-unreachable' };
					break;
				}
				return this.#finish(problem, 0);
			}
		}
		this.#render();
	}

	/**
	 * The socket is down and the client is reconnecting. Past the Room's grace period for an away host, the
	 * room has ended or may have (senders were told so, anyone may claim it): the link ends then, unless a
	 * channel is still open, in which case it ends with that channel.
	 */
	#signalingLost(): void {
		if (this.#lostTimer !== null || this.#roomLost || this.#screen !== 'session') return;
		this.#lostTimer = setTimeout(() => {
			this.#lostTimer = null;
			const health = this.#lastHealth;
			this.#roomLost = hostProblemForEnd({
				kind: 'unavailable',
				health: health === 'ok' ? 'failed' : health
			});
			if (!this.#link?.link.open) this.#finish(this.#roomLost, 0);
		}, ROOM_HOST_GRACE_MS);
	}

	/**
	 * Starts a handshake with the sender in the room, if the budget allows; otherwise once it does, with
	 * whoever is in the room then. However often senders join and leave meanwhile, one handshake is held
	 * back at most, and none for a sender that left.
	 */
	#requestHandshake(): void {
		const peer = this.#peer;
		// Without the Room there is no one to say hello to; `claimed` asks again once it's back.
		if (!peer || this.#closing || this.#heldTimer !== null || !this.#signaling?.ready) return;
		const wait = this.#handshakeWait();
		if (wait > 0) {
			this.#heldTimer = setTimeout(() => {
				this.#heldTimer = null;
				// Someone else may have started one meanwhile, or the sender may have a channel already.
				const peerNow = this.#peer;
				if (peerNow && !(this.#link?.peer === peerNow && this.#link.link.open)) {
					this.#requestHandshake();
				}
			}, wait);
			return;
		}
		this.#tokens -= 1;
		this.#startHandshake(peer);
	}

	/** How long until the budget allows another handshake: a token, and frames to spare in this minute. */
	#handshakeWait(): number {
		const now = Date.now();
		this.#tokens = Math.min(
			HANDSHAKE_BURST,
			this.#tokens + (now - this.#tokensAt) / HANDSHAKE_REFILL_MS
		);
		this.#tokensAt = now;
		const forToken = this.#tokens >= 1 ? 0 : Math.ceil((1 - this.#tokens) * HANDSHAKE_REFILL_MS);
		const forFrames = this.#signaling?.waitToSend(HANDSHAKE_FRAMES, FRAME_BUDGET) ?? 0;
		return Math.max(forToken, forFrames);
	}

	/** Starts a fresh handshake with `peer`, abandoning any earlier one and its connection. */
	#startHandshake(peer: string): void {
		const handshake = this.#handshake;
		const signaling = this.#signaling;
		if (!handshake || !signaling || this.#closing) return;
		this.#clearTimer('retry');
		this.#clearTimer('hello');
		this.#retireLink();
		signaling.send({ type: 'signal', to: peer, data: handshake.hello() });
		this.#connection = this.#recovery ? 'reconnecting' : 'connecting';
		if (this.#recovery) {
			// No answer while reconnecting: try again, the sender may have missed it.
			this.#helloTimer = setTimeout(() => {
				this.#helloTimer = null;
				if (!this.#link && this.#peer === peer && this.#recovery) this.#scheduleRetry();
			}, CONNECT_TIMEOUT_MS);
		}
	}

	#onPeerSignal(peer: string, data: string): void {
		switch (roomMessageType(data)) {
			case 'init':
				void this.#onInit(peer, data);
				return;
			case 'signal':
				if (this.#link?.peer === peer) this.#link.link.receive(data);
				return;
			default:
				// A hello or accept from a sender means nothing; anything else isn't a v1 message.
				return;
		}
	}

	async #onInit(peer: string, data: string): Promise<void> {
		const handshake = this.#handshake;
		const generation = this.#generation;
		if (!handshake) return;
		let result: { accept: string; session: EstablishedSession };
		try {
			result = await handshake.receiveInit(data);
		} catch (error) {
			// Someone without the link (or a broken page): show them the door. A stale init is just late.
			if (
				isCoreError(error) &&
				error.code === 'confirmation-failed' &&
				generation === this.#generation &&
				this.#peer === peer &&
				this.#kicked !== peer
			) {
				this.#kicked = peer;
				this.#signaling?.send({ type: 'kick', peer });
			}
			return;
		}
		if (generation !== this.#generation || this.#peer !== peer || this.#closing) return;
		this.#signaling?.send({ type: 'signal', to: peer, data: result.accept });
		this.#createPeerLink(peer, result.session);
	}

	#createPeerLink(peer: string, session: EstablishedSession): void {
		this.#clearTimer('hello');
		this.#retireLink();
		const entry: LinkEntry = {
			peer,
			link: this.#deps.peerLink({
				role: 'answerer',
				iceServers: this.#iceServers,
				signal: session.signal,
				// To the sender's current peer id, which changes when it comes back on a new socket.
				send: (data) => this.#signaling?.send({ type: 'signal', to: entry.peer, data }),
				connectTimeoutMs: CONNECT_TIMEOUT_MS,
				disconnectedGraceMs: DISCONNECTED_GRACE_MS,
				onOpen: (transport) => this.#linkOpened(entry.link, transport, session),
				onEnd: (reason, wasOpen) => this.#linkEnded(entry.link, reason, wasOpen)
			})
		};
		this.#link = entry;
	}

	#linkOpened(link: Link, transport: Transport, session: EstablishedSession): void {
		const receiver = this.#receiver;
		if (this.#link?.link !== link || !receiver) return;
		// Every attachment uses this handshake's fresh keys; core refuses reused ones.
		receiver.detach();
		try {
			receiver.attach(transport, session.keys);
		} catch (error) {
			return this.#finish(
				{ kind: 'failed', detail: isCoreError(error) ? error.code : String(error) },
				0
			);
		}
		this.#connection = 'open';
		this.#endRecovery();
		if (isConnectionNotice(this.#notice)) this.#notice = null;
		this.#render();
	}

	#linkEnded(link: Link, reason: LinkEnd, wasOpen: boolean): void {
		const ended = this.#link;
		if (ended?.link !== link) return;
		this.#link = null;
		this.#receiver?.detach();
		if (this.#screen !== 'session' || this.#closing) return;
		if (reason === 'too-small') return this.#finish({ kind: 'unsupported', what: 'webrtc' }, 0);
		// The Room was lost while this channel kept the link going. With the channel gone, so is the link.
		if (this.#roomLost) return this.#finish(this.#roomLost, 0);
		if (this.#recovery || (wasOpen && isReceiving(this.#batch()))) {
			// A connection that carried files dropped: keep trying while the sender is around.
			this.#beginRecovery();
			this.#connection = 'reconnecting';
			this.#scheduleRetry();
		} else if (!wasOpen && this.#peer !== ended.peer) {
			// The sender left before its connection came up: nothing to say, the link just waits again.
			this.#connection = 'idle';
		} else if (!wasOpen) {
			// A first connection that never came up: the two networks can't reach each other.
			this.#connection = 'idle';
			this.#notice = { kind: 'cant-connect' };
		} else {
			// Nothing was moving. Start over quietly if the sender is still in the room.
			this.#connection = 'idle';
			this.#requestHandshake();
		}
		this.#render();
	}

	#beginRecovery(): void {
		if (this.#recovery) return;
		this.#recovery = { since: Date.now(), attempt: 0 };
		this.#deadline = setTimeout(() => this.#giveUp(), RECOVERY_LIMIT_MS);
	}

	#endRecovery(): void {
		this.#recovery = null;
		this.#clearTimer('deadline');
		this.#clearTimer('retry');
		this.#clearTimer('hello');
	}

	/** Reconnecting took too long. The link stays open, so the sender can try again. */
	#giveUp(): void {
		this.#deadline = null;
		if (!this.#recovery || this.#screen !== 'session') return;
		this.#endRecovery();
		this.#retireLink();
		this.#connection = 'idle';
		this.#notice = { kind: 'failed', detail: CONNECTION_LOST };
		this.#render();
	}

	#scheduleRetry(): void {
		const recovery = this.#recovery;
		if (!recovery || !this.#peer) return;
		this.#clearTimer('retry');
		// The first try is at once: the sender is likely waiting for exactly this hello.
		const delay = recovery.attempt === 0 ? 0 : backoffDelay(recovery.attempt - 1, LINK_BACKOFF);
		recovery.attempt++;
		this.#retryTimer = setTimeout(() => {
			this.#retryTimer = null;
			if (this.#peer && !this.#link?.link.open) this.#requestHandshake();
		}, delay);
	}

	#retireLink(): void {
		const current = this.#link;
		this.#link = null;
		if (!current) return;
		current.link.close();
		this.#receiver?.detach();
	}

	// --- The transfer ---

	#onSession(event: SessionEvent): void {
		switch (event.type) {
			case 'manifest':
				// A new batch: the last one's rows stay as they ended.
				if (this.#hasBatch) this.#earlier.push(...this.#lastRows.map(frozen));
				this.#hasBatch = true;
				this.#seq++;
				this.#lastRows = [];
				this.#speed.reset();
				if (
					this.#notice &&
					!isConnectionNotice(this.#notice) &&
					this.#notice.kind !== 'permission-lost'
				)
					this.#notice = null;
				this.#startTicker();
				break;
			case 'cancelled':
				if (event.by === 'peer') this.#notice = { kind: 'stopped', by: 'them' };
				break;
			case 'failed':
				if (event.fatal) return this.#finish(problemForFailure(event.code), 0);
				this.#notice = problemForFailure(event.code);
				break;
			default:
				break;
		}
		if (this.#recovery && !isReceiving(this.#batch())) {
			// The batch ended while reconnecting, as when the sender's cancel was still queued behind the
			// last chunks when its channel closed. Nothing is left to resume, so stop trying: giving up later
			// would replace what happened with "connection lost". A sender that still needs a receipt rejoins,
			// and its peer-joined starts a handshake anyway.
			this.#endRecovery();
			if (!this.#link) this.#connection = 'idle';
		}
		this.#render();
	}

	#startTicker(): void {
		if (this.#ticker !== null) return;
		this.#ticker = setInterval(() => {
			const batch = this.#batch();
			if (!isReceiving(batch)) {
				if (this.#ticker !== null) clearInterval(this.#ticker);
				this.#ticker = null;
			} else if (batch) {
				this.#speed.sample(Date.now(), batch.snapshot.confirmedBytes);
			}
			this.#render();
		}, TICK_MS);
	}

	// --- Ending ---

	/** The link has ended: stop everything, keep the files, show why. */
	#finish(reason: Problem, linkDelayMs: number): void {
		this.#teardown(linkDelayMs);
		this.#creating = false;
		this.#screen = 'ended';
		this.#ended = reason;
		this.#render();
	}

	#end(reason: Problem): void {
		this.#screen = 'ended';
		this.#ended = reason;
		this.#creating = false;
		this.#render();
	}

	#teardown(linkDelayMs: number): void {
		this.#generation++;
		this.#endRecovery();
		this.#clearTimer('held');
		this.#clearTimer('lost');
		const receiver = this.#receiver;
		if (receiver && isReceiving(this.#batch())) receiver.cancel();
		const signaling = this.#signaling;
		this.#signaling = null;
		if (signaling && !signaling.done) {
			// Ends the room for everyone, so the sender hears it at once.
			signaling.send({ type: 'close' });
			signaling.close();
		}
		const current = this.#link;
		this.#link = null;
		if (current) {
			if (linkDelayMs > 0) setTimeout(() => current.link.close(), linkDelayMs);
			else current.link.close();
		}
		this.#connection = 'idle';
		this.#peer = null;
	}

	// --- Drawing ---

	#batch(): HostBatch | null {
		const receiver = this.#receiver;
		if (!receiver || !this.#hasBatch) return null;
		return { seq: this.#seq, snapshot: receiver.snapshot() };
	}

	#storageKind(): StorageKind {
		return this.#sink?.kind ?? (this.#storage === 'browser' ? 'browser' : 'folder');
	}

	#rows(): FileRow[] {
		return [...this.#earlier, ...this.#lastRows];
	}

	#sessionState(): HostSessionState {
		const sink = this.#sink;
		return {
			link: this.#linkText,
			expiresAt: this.#expiresAt,
			storage: this.#storageKind(),
			folderName:
				sink instanceof FolderSink ? (sink.sessionFolderName ?? (sink.folder.name || null)) : null,
			connection: this.#connection,
			notice: noticeForView(this.#notice, this.#link?.link.open === true),
			earlier: this.#earlier,
			batch: this.#batch(),
			saved: this.#saved,
			bytesPerSecond: this.#speed.bytesPerSecond()
		};
	}

	#render(): void {
		const state = this.#sessionState();
		if (state.batch) this.#lastRows = hostBatchRows(state.batch, state.storage, this.#saved);
		const unsaved =
			this.#sink instanceof BrowserSink &&
			this.#rows().some((row) => row.state === 'done' && !this.#saved.has(row.id));
		this.#deps.guard.setOpen(this.#screen === 'session' || unsaved);
		const phase = hostPhase(state);
		this.#deps.guard.setBusy(
			this.#screen === 'session' && (phase === 'receiving' || phase === 'reconnecting')
		);
		switch (this.#screen) {
			case 'start':
				this.#ui.update({
					screen: 'start',
					storage: this.#storage,
					creating: this.#creating
				});
				return;
			case 'session':
				this.#ui.update(hostSessionView(state));
				return;
			case 'ended':
				this.#ui.update({
					screen: 'ended',
					reason: this.#ended ?? { kind: 'failed' },
					files: this.#rows().map((row) =>
						this.#sink instanceof BrowserSink ? { ...row, saved: this.#saved.has(row.id) } : row
					),
					storage: this.#sink?.kind ?? null
				});
				return;
		}
	}

	#clearTimer(which: 'retry' | 'hello' | 'deadline' | 'held' | 'lost'): void {
		const timers = {
			retry: this.#retryTimer,
			hello: this.#helloTimer,
			deadline: this.#deadline,
			held: this.#heldTimer,
			lost: this.#lostTimer
		};
		const timer = timers[which];
		if (timer !== null) clearTimeout(timer);
		if (which === 'retry') this.#retryTimer = null;
		else if (which === 'hello') this.#helloTimer = null;
		else if (which === 'deadline') this.#deadline = null;
		else if (which === 'held') this.#heldTimer = null;
		else this.#lostTimer = null;
	}
}

/** A row of a batch that is over: anything not finished didn't arrive. */
function frozen(row: FileRow): FileRow {
	return row.state === 'active' || row.state === 'queued' ? { ...row, state: 'cancelled' } : row;
}
