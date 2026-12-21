// Fakes for the page controllers' tests: a Room client and direct connections the test drives by hand, a
// UI that records what it was asked to draw, and a way to wait for real crypto while timers are fake.
// Not part of the app bundle.

import type { Transport } from '../../core';
import type {
	ClaimedFrame,
	JoinedFrame,
	LinkEnd,
	PeerLinkOptions,
	SignalingEvent
} from '../../net';
import type { Link, PageDeps, RoomSeat, Signaling } from '../deps';
import type { PageGuard, WakeLockState } from '../guard';

/** A frame as the controller sent it to the Room. */
export type SentFrame = Record<string, unknown> & { type: string };

export class FakeSignaling implements Signaling {
	ready = false;
	done = false;
	started = false;
	rejoins = 0;
	readonly sent: SentFrame[] = [];
	/** What waitToSend answers: how long the Room's frame limit holds the next frames back. */
	frameWait = 0;

	constructor(
		readonly seat: RoomSeat,
		readonly listener: (event: SignalingEvent) => void
	) {}

	start(): void {
		this.started = true;
	}
	send(frame: object): boolean {
		if (!this.ready || this.done) return false;
		this.sent.push(frame as SentFrame);
		return true;
	}
	rejoin(): void {
		this.rejoins++;
		this.ready = false;
	}
	close(): void {
		this.done = true;
		this.ready = false;
	}
	waitToSend(): number {
		return this.frameWait;
	}

	/** Delivers an event as the real client would, keeping `ready` and `done` in step. */
	emit(event: SignalingEvent): void {
		if (this.done) return;
		if (event.type === 'ready') this.ready = true;
		else if (event.type === 'down' || event.type === 'retrying') this.ready = false;
		else if (event.type === 'ended') {
			this.ready = false;
			this.done = true;
		}
		this.listener(event);
	}
	joined(hostPresent = true): void {
		const frame: JoinedFrame = { type: 'joined', peerId: 'senderAA', iceServers: [], hostPresent };
		this.emit({ type: 'ready', frame });
	}
	claimed(peer: string | null = null, returning = false): void {
		const frame: ClaimedFrame = {
			type: 'claimed',
			iceServers: [],
			expiresAt: 9e15,
			peer,
			returning
		};
		this.emit({ type: 'ready', frame });
	}
	frame(frame: Extract<SignalingEvent, { type: 'frame' }>['frame']): void {
		this.emit({ type: 'frame', frame });
	}
	/** The `data` of every `signal` the controller sent, optionally only those to `to`. */
	signals(to?: string): string[] {
		return this.sent
			.filter((frame) => frame.type === 'signal' && (to === undefined || frame.to === to))
			.map((frame) => frame.data as string);
	}
}

/**
 * Puts a host page's and a sender page's fake Room clients in one room, as the Room would
 * (docs/signaling.md): it relays signals both ways, and tells the host when the sender joins, rejoins
 * with the same token (`returning`, a new peer id) or leaves. Each delivery is a microtask of its own, so a
 * page never hears the other's answer in the middle of its own call, as over a real socket.
 */
export class FakeRoom {
	#host: FakeSignaling | null = null;
	#sender: FakeSignaling | null = null;
	#peers = 0;
	/** The sender's current peer id. */
	peer = '';

	/** The host's client claims the room. */
	claim(host: FakeSignaling): void {
		this.#host = host;
		const send = host.send.bind(host);
		host.send = (frame) => {
			const sent = send(frame);
			const { type, to, data } = frame as SentFrame;
			const sender = this.#sender;
			if (sent && type === 'signal' && to === this.peer && sender) {
				this.#deliver(() => sender.frame({ type: 'signal', from: 'host', data: data as string }));
			}
			return sent;
		};
		host.claimed(this.#sender?.ready ? this.peer : null);
	}

	/** The sender's client joins, and keeps its seat through rejoins until it closes. */
	join(sender: FakeSignaling): void {
		this.#sender = sender;
		const send = sender.send.bind(sender);
		sender.send = (frame) => {
			const sent = send(frame);
			const { type, data } = frame as SentFrame;
			const peer = this.peer;
			if (sent && type === 'signal') {
				this.#toHost({ type: 'signal', from: peer, data: data as string });
			}
			return sent;
		};
		const rejoin = sender.rejoin.bind(sender);
		sender.rejoin = () => {
			rejoin();
			this.#toHost({ type: 'peer-left', peer: this.peer });
			this.#seat(sender, true);
		};
		const close = sender.close.bind(sender);
		sender.close = () => {
			const wasIn = !sender.done;
			close();
			if (wasIn) this.#toHost({ type: 'peer-left', peer: this.peer });
		};
		this.#seat(sender, false);
	}

	/** The sender's page goes away with its socket, as when its tab is closed. */
	leave(): void {
		const sender = this.#sender;
		if (!sender || sender.done) return;
		sender.done = true;
		sender.ready = false;
		this.#toHost({ type: 'peer-left', peer: this.peer });
	}

	#seat(sender: FakeSignaling, returning: boolean): void {
		const peer = `sender${String(++this.#peers).padStart(2, '0')}`;
		this.peer = peer;
		this.#deliver(() => {
			sender.joined();
			this.#host?.frame({ type: 'peer-joined', peer, returning });
		});
	}

	#toHost(frame: Extract<SignalingEvent, { type: 'frame' }>['frame']): void {
		const host = this.#host;
		if (host) this.#deliver(() => host.frame(frame));
	}

	#deliver(run: () => void): void {
		queueMicrotask(run);
	}
}

export class FakeLink implements Link {
	open = false;
	closed = false;
	readonly received: string[] = [];

	constructor(readonly options: PeerLinkOptions) {}

	receive(data: string): void {
		this.received.push(data);
	}
	close(): void {
		this.closed = true;
		this.open = false;
	}
	closeWhenSent(): void {
		this.close();
	}

	/** The data channel opens. */
	opened(transport: Transport): void {
		this.open = true;
		this.options.onOpen(transport);
	}
	/** The connection ends by itself, as PeerLink reports it. */
	ended(reason: LinkEnd): void {
		const wasOpen = this.open;
		this.open = false;
		this.options.onEnd(reason, wasOpen);
	}
}

/** A page guard that records what it was asked, and whose Wake Lock the test answers by hand. */
export class FakeGuard implements PageGuard {
	open = false;
	busy = false;
	readonly #listeners: ((state: WakeLockState) => void)[] = [];

	constructor(readonly canKeepScreenOn = true) {}

	setOpen(open: boolean): void {
		this.open = open;
	}
	setBusy(busy: boolean): void {
		this.busy = busy;
	}
	onWakeLock(listener: (state: WakeLockState) => void): void {
		this.#listeners.push(listener);
	}
	/** The browser took, let go of, or refused the Wake Lock. */
	wakeLock(state: WakeLockState): void {
		for (const listener of this.#listeners) listener(state);
	}
}

export interface Fakes {
	deps: PageDeps;
	guard: FakeGuard;
	signalings: FakeSignaling[];
	links: FakeLink[];
	/** The newest of each. */
	signaling(): FakeSignaling;
	link(): FakeLink;
}

export function fakePageDeps(
	hash = '',
	origin = 'https://justsend.test',
	guard = new FakeGuard()
): Fakes {
	const signalings: FakeSignaling[] = [];
	const links: FakeLink[] = [];
	return {
		guard,
		deps: {
			guard,
			location: { hash, origin },
			signaling: (seat, listener) => {
				const signaling = new FakeSignaling(seat, listener);
				signalings.push(signaling);
				return signaling;
			},
			peerLink: (options) => {
				const link = new FakeLink(options);
				links.push(link);
				return link;
			}
		},
		signalings,
		links,
		signaling: () => signalings.at(-1)!,
		link: () => links.at(-1)!
	};
}

/** Records every view, and gives the last. */
export class FakeUi<View> {
	readonly views: View[] = [];
	update(view: View): void {
		this.views.push(view);
	}
	get last(): View {
		return this.views.at(-1)!;
	}
}

/** One turn of Node's event loop. setImmediate isn't faked (fakeTimers), and src's types don't know Node. */
const nextTurn = (): Promise<void> =>
	new Promise((resolve) =>
		(globalThis as unknown as { setImmediate(run: () => void): void }).setImmediate(resolve)
	);

/**
 * Waits, in real time, until `check` holds: the handshakes use real WebCrypto, which settles on its own
 * schedule while the tests' timers are fake. setImmediate stays real (see fakeTimers).
 */
export async function until(check: () => boolean, what = 'the condition'): Promise<void> {
	// A deadline in real time, not a count of turns: on a slow, busy machine such as a CI runner, the crypto
	// can take longer than thousands of turns. It stays under Vitest's 5 s, so this error is the one shown.
	const deadline = performance.now() + 4_000;
	while (!check()) {
		if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await nextTurn();
	}
}

/** Lets real promises (crypto, in-memory channels) run for a while, for checking that nothing happens. */
export async function idle(rounds = 200): Promise<void> {
	for (let i = 0; i < rounds; i++) await nextTurn();
}

/** Fake timers and clock that leave setImmediate real, for until(). */
export const fakeTimers = {
	toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as (
		'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date'
	)[]
};
