// The signaling contract (docs/signaling.md) as pure functions: the limits, the shape of every frame, and
// the choice of the Room's next alarm. Nothing here touches the runtime, so all of it is unit-tested.

export const PROTOCOL_VERSION = '1';

export const LIMITS = {
	/** UTF-8 bytes in one text frame. */
	frameBytes: 65_536,
	/** Characters in a `signal`'s `data`. */
	dataChars: 60_000,
	/**
	 * Per socket, in a fixed window from the first frame of each minute. There is no total: a browser can
	 * always open a new socket with a fresh count, so a lifetime cap would only cut off long, honest rooms.
	 */
	framesPerMinute: 120,
	/** From connecting to the first frame (`claim` or `join`). */
	firstFrameMs: 10_000,
	/** How long a room waits for a host whose socket dropped without `close`. */
	hostGraceMs: 5 * 60_000,
	/** From the first `claim` to the room's hard end. */
	roomLifetimeMs: 24 * 60 * 60_000
} as const;

export const CLOSE = {
	hostClosed: 4000,
	replaced: 4001,
	kicked: 4002,
	expired: 4003,
	fatal: 4004,
	binary: 1003,
	tooLarge: 1009
} as const;

export type Role = 'host' | 'sender';

export type ErrorCode =
	| 'bad-message'
	| 'room-taken'
	| 'no-host'
	| 'busy'
	| 'expired'
	| 'host-gone'
	| 'rate-limited'
	| 'capacity';

const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PEER_ID = /^[A-Za-z0-9_-]{8}$/;

export function isRoomId(value: string): boolean {
	return ROOM_ID.test(value);
}

export function isRole(value: string | null): value is Role {
	return value === 'host' || value === 'sender';
}

// --- Frames the browsers send -----------------------------------------------------------------------

export type HostFrame =
	| { type: 'claim'; token: string }
	| { type: 'signal'; to: string; data: string }
	| { type: 'kick'; peer: string }
	| { type: 'close' };

export type SenderFrame =
	| { type: 'join'; token: string }
	| { type: 'signal'; data: string }
	| { type: 'report'; event: ReportEvent };

export type ReportEvent = 'ice-failed' | 'ice-ok';

export function isReportEvent(value: unknown): value is ReportEvent {
	return value === 'ice-failed' || value === 'ice-ok';
}

export type Parsed<F> = { ok: true; frame: F } | { ok: false; reason: string };

function fail(reason: string): { ok: false; reason: string } {
	return { ok: false, reason };
}

/** UTF-8 length without encoding when the answer is obvious either way. */
export function frameBytes(text: string): number {
	if (text.length * 3 <= LIMITS.frameBytes) return text.length;
	return new TextEncoder().encode(text).byteLength;
}

/** A JSON object with a string `type`, or null. Extra fields are ignored throughout, for compatibility. */
function parseObject(text: string): Record<string, unknown> | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	return typeof record.type === 'string' ? record : null;
}

function isData(value: unknown): value is string {
	return typeof value === 'string' && value.length <= LIMITS.dataChars;
}

function isToken(value: unknown): value is string {
	return typeof value === 'string' && TOKEN.test(value);
}

function isPeerId(value: unknown): value is string {
	return typeof value === 'string' && PEER_ID.test(value);
}

/**
 * A host's frame. `claimed` says whether the socket has already claimed the room: before that only
 * `claim` is allowed, after it everything but `claim`.
 */
export function parseHostFrame(text: string, claimed: boolean): Parsed<HostFrame> {
	const f = parseObject(text);
	if (!f) return fail('not a JSON object with a string type');
	if (!claimed) {
		if (f.type !== 'claim') return fail('the first frame must be claim');
		return isToken(f.token)
			? { ok: true, frame: { type: 'claim', token: f.token } }
			: fail('token');
	}
	switch (f.type) {
		case 'signal':
			if (!isPeerId(f.to)) return fail('to');
			if (!isData(f.data)) return fail('data');
			return { ok: true, frame: { type: 'signal', to: f.to, data: f.data } };
		case 'kick':
			return isPeerId(f.peer) ? { ok: true, frame: { type: 'kick', peer: f.peer } } : fail('peer');
		case 'close':
			return { ok: true, frame: { type: 'close' } };
		case 'claim':
			return fail('already claimed');
		default:
			return fail('unknown type');
	}
}

/** A sender's frame, by the same rule: `join` first, then never again. */
export function parseSenderFrame(text: string, joined: boolean): Parsed<SenderFrame> {
	const f = parseObject(text);
	if (!f) return fail('not a JSON object with a string type');
	if (!joined) {
		if (f.type !== 'join') return fail('the first frame must be join');
		return isToken(f.token) ? { ok: true, frame: { type: 'join', token: f.token } } : fail('token');
	}
	switch (f.type) {
		case 'signal':
			return isData(f.data) ? { ok: true, frame: { type: 'signal', data: f.data } } : fail('data');
		case 'report':
			return isReportEvent(f.event)
				? { ok: true, frame: { type: 'report', event: f.event } }
				: fail('event');
		case 'join':
			return fail('already joined');
		default:
			return fail('unknown type');
	}
}

// --- Frame counting ---------------------------------------------------------------------------------

export interface FrameCount {
	/** Start of the current one-minute window, ms since epoch. */
	windowStart: number;
	inWindow: number;
}

/** Counts one more frame. Returns the new count, or null if it breaks the limit. */
export function countFrame(count: FrameCount, now: number): FrameCount | null {
	const fresh = now - count.windowStart >= 60_000;
	const next: FrameCount = {
		windowStart: fresh ? now : count.windowStart,
		inWindow: fresh ? 1 : count.inWindow + 1
	};
	if (next.inWindow > LIMITS.framesPerMinute) return null;
	return next;
}

// --- The Room's single alarm ------------------------------------------------------------------------

export interface RoomRow {
	/** base64url SHA-256 of the host's token. */
	tokenHash: string;
	createdAt: number;
	expiresAt: number;
	/** When the host's last socket dropped without `close`, or null while it is connected. */
	hostAwaySince: number | null;
	/**
	 * While the host is away only: the token hash of the last sender that joined while it was here, so the
	 * host's next socket can still tell that sender's new connection from a new sender (`returning`). It
	 * rides on the write that marks the host away, and goes with the write that marks it back.
	 */
	lastSender?: string;
}

export function graceEndsAt(row: RoomRow): number | null {
	return row.hostAwaySince === null ? null : row.hostAwaySince + LIMITS.hostGraceMs;
}

/**
 * When the Room's alarm should ring (docs/signaling.md, "Deadlines"):
 *
 * - The room's hard end, to close idle sockets and delete the row.
 * - The end of the host's grace period while the host is away, whether or not a sender waits: a waiting
 *   sender must be told `host-gone`, and with nobody there the row (the host's token hash and times) must
 *   still go when the link ends, not linger until the hard end. It costs one write when the host leaves
 *   and one when it comes back.
 */
export function nextAlarm(row: RoomRow): number {
	const grace = graceEndsAt(row);
	return grace === null || grace >= row.expiresAt ? row.expiresAt : grace;
}

// --- Small helpers ----------------------------------------------------------------------------------

export function base64url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return base64url(new Uint8Array(digest));
}

/** 6 random bytes: unguessable enough to address one of a handful of senders over a room's life. */
export function newPeerId(): string {
	return base64url(crypto.getRandomValues(new Uint8Array(6)));
}

/** Parses the ICE_SERVERS variable: a JSON array, or an error, since a broken config must not half-work. */
export function parseIceServers(raw: string): unknown[] {
	const value: unknown = JSON.parse(raw);
	if (!Array.isArray(value)) throw new TypeError('ICE_SERVERS must be a JSON array');
	return value;
}

let parsed: { raw: string; servers: unknown[] } | undefined;

/** parseIceServers, once per isolate: the variable only changes with a new deployment. */
export function iceServers(raw: string): unknown[] {
	if (parsed?.raw !== raw) parsed = { raw, servers: parseIceServers(raw) };
	return parsed.servers;
}
