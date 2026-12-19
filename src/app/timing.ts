// How long things may take, and the timer the controllers keep each wait with. The protocol has no timers
// (docs/protocol.md §10), so noticing a dead or impossible connection is the app's job, with these limits.

/**
 * A send's first direct connection must be up this long after the handshake's accept. If it isn't, the
 * two networks can't reach each other (there is no relay), and both pages say so.
 */
export const CONNECT_TIMEOUT_MS = 25_000;

/**
 * Once the sender is in the room with the host, the host's hello and accept must come within this. A page
 * that is in the room but silent (a closed laptop, a frozen tab) gets one rejoin, then the sender is told
 * the recipient's page isn't answering.
 */
export const ANSWER_TIMEOUT_MS = 25_000;

/**
 * The Room's grace period for a host whose socket dropped (docs/signaling.md#limits). Signaling gone for
 * longer than this means the room has ended or may have: senders were told so, and anyone may claim it.
 */
export const ROOM_HOST_GRACE_MS = 5 * 60_000;

/**
 * How long a sender that couldn't connect stays in the room before it lets its socket go, unless Try again
 * or Choose files again comes first. The host has its own connect timer, which started before the
 * sender's (on the init, not the accept) but can still have up to CONNECT_TIMEOUT_MS to run when ICE
 * failed early on the sender's side. If the sender left first, the host would take it for one that closed
 * its tab, and say nothing. A minute leaves room for slow or throttled timers, and a page left open on
 * its problem screen doesn't keep a socket (and its reconnections) any longer than that.
 */
export const CANT_CONNECT_STAY_MS = 60_000;

/** A connection that stays `disconnected` this long is dead, not just hiccuping. */
export const DISCONNECTED_GRACE_MS = 10_000;

/** After a connection that worked drops, both pages keep trying for this long, then give up. */
export const RECOVERY_LIMIT_MS = 3 * 60_000;

/**
 * A sender with no direct connection can't get anywhere without the Room. Once its socket has been down
 * this long, it stops waiting and says the server can't be reached (or that it's offline), with Try again,
 * rather than showing Connecting for as long as the page stays open.
 */
export const ROOM_UNREACHABLE_LIMIT_MS = 3 * 60_000;

/**
 * When the sender's connection dies, it first waits this long for the host's fresh hello (the host
 * restarts by itself when it notices), and only then rejoins the room to make the host start over.
 */
export const REJOIN_GRACE_MS = 2_000;

/** How often speed and progress are sampled and redrawn while files move. */
export const TICK_MS = 500;

/** A one-shot timer that knows whether it is pending. Setting it again replaces what was pending. */
export class Timeout {
	#id: ReturnType<typeof setTimeout> | null = null;

	get pending(): boolean {
		return this.#id !== null;
	}

	set(ms: number, run: () => void): void {
		this.clear();
		this.#id = setTimeout(() => {
			// No longer pending by the time `run` starts, so it may set this timer again.
			this.#id = null;
			run();
		}, ms);
	}

	clear(): void {
		if (this.#id !== null) clearTimeout(this.#id);
		this.#id = null;
	}
}
