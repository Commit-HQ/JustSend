// The Room's frames as the browsers receive them (docs/signaling.md), parsed into types. Pure: anything
// that doesn't match the contract is null and is ignored, since the Room is untrusted and a malformed frame
// must never throw inside a socket handler.

export type RoomErrorCode =
	| 'bad-message'
	| 'room-taken'
	| 'no-host'
	| 'busy'
	| 'expired'
	| 'host-gone'
	| 'rate-limited'
	| 'capacity';

const ERROR_CODES: readonly string[] = [
	'bad-message',
	'room-taken',
	'no-host',
	'busy',
	'expired',
	'host-gone',
	'rate-limited',
	'capacity'
];

/** The host's answer to `claim`. */
export interface ClaimedFrame {
	type: 'claimed';
	iceServers: RTCIceServer[];
	expiresAt: number;
	/** The sender already in the room, or null. */
	peer: string | null;
	/**
	 * `peer` is the same sender page as the one before, on a new connection made while the host's socket
	 * was away (docs/signaling.md). False when the Room leaves the field out, which older Rooms always do.
	 */
	returning: boolean;
}

/** The sender's answer to `join`. */
export interface JoinedFrame {
	type: 'joined';
	peerId: string;
	iceServers: RTCIceServer[];
	hostPresent: boolean;
}

export type ServerFrame =
	| ClaimedFrame
	| JoinedFrame
	/**
	 * `returning`: the same sender page as the one before, on a new connection (docs/signaling.md). False
	 * when the Room leaves the field out, which older Rooms always do.
	 */
	| { type: 'peer-joined'; peer: string; returning: boolean }
	| { type: 'peer-left'; peer: string }
	/** `from` is a peer id on the host's side and `host` on the sender's. */
	| { type: 'signal'; from: string; data: string }
	| { type: 'host-left' }
	| { type: 'host-back' }
	| { type: 'error'; code: RoomErrorCode };

const PEER_ID = /^[A-Za-z0-9_-]{8}$/;

const isPeerId = (value: unknown): value is string =>
	typeof value === 'string' && PEER_ID.test(value);

/** Only the fields RTCPeerConnection reads, so nothing else the Room sends reaches it. */
function iceServers(value: unknown): RTCIceServer[] | null {
	if (!Array.isArray(value)) return null;
	const servers: RTCIceServer[] = [];
	for (const entry of value) {
		if (typeof entry !== 'object' || entry === null) continue;
		const { urls, username, credential } = entry as Record<string, unknown>;
		const valid =
			typeof urls === 'string' ||
			(Array.isArray(urls) && urls.length > 0 && urls.every((url) => typeof url === 'string'));
		if (!valid) continue;
		const server: RTCIceServer = { urls: urls as string | string[] };
		if (typeof username === 'string') server.username = username;
		if (typeof credential === 'string') server.credential = credential;
		servers.push(server);
	}
	return servers;
}

/** One text frame from the Room, or null if it isn't one this contract defines. */
export function parseServerFrame(text: string): ServerFrame | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const f = value as Record<string, unknown>;
	switch (f.type) {
		case 'claimed': {
			const servers = iceServers(f.iceServers);
			if (!servers || typeof f.expiresAt !== 'number' || !Number.isFinite(f.expiresAt)) return null;
			if (f.peer !== null && !isPeerId(f.peer)) return null;
			return {
				type: 'claimed',
				iceServers: servers,
				expiresAt: f.expiresAt,
				peer: f.peer,
				returning: f.peer !== null && f.returning === true
			};
		}
		case 'joined': {
			const servers = iceServers(f.iceServers);
			if (!servers || !isPeerId(f.peerId) || typeof f.hostPresent !== 'boolean') return null;
			return { type: 'joined', peerId: f.peerId, iceServers: servers, hostPresent: f.hostPresent };
		}
		case 'peer-joined':
			return isPeerId(f.peer)
				? { type: 'peer-joined', peer: f.peer, returning: f.returning === true }
				: null;
		case 'peer-left':
			return isPeerId(f.peer) ? { type: 'peer-left', peer: f.peer } : null;
		case 'signal':
			if (typeof f.data !== 'string' || typeof f.from !== 'string') return null;
			return { type: 'signal', from: f.from, data: f.data };
		case 'host-left':
		case 'host-back':
			return { type: f.type };
		case 'error':
			return typeof f.code === 'string' && ERROR_CODES.includes(f.code)
				? { type: 'error', code: f.code as RoomErrorCode }
				: null;
		default:
			return null;
	}
}
