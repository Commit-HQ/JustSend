// How long things may take. The protocol has no timers (docs/protocol.md §10), so noticing a dead or
// impossible connection is the app's job, with these limits.

/**
 * A send's first direct connection must be up this long after the handshake's accept. If it isn't, the
 * two networks can't reach each other (there is no relay), and both pages say so.
 */
export const CONNECT_TIMEOUT_MS = 25_000;

/** A connection that stays `disconnected` this long is dead, not just hiccuping. */
export const DISCONNECTED_GRACE_MS = 10_000;

/** After a connection that worked drops, both pages keep trying for this long, then give up. */
export const RECOVERY_LIMIT_MS = 3 * 60_000;

/**
 * When the sender's connection dies, it first waits this long for the host's fresh hello (the host
 * restarts by itself when it notices), and only then rejoins the room to make the host start over.
 */
export const REJOIN_GRACE_MS = 2_000;

/** How often speed and progress are sampled and redrawn while files move. */
export const TICK_MS = 500;
