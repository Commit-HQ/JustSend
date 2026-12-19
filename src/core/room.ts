// The envelope of every string the browsers pass through the Room (docs/protocol.md §4.1).
import { type Bytes, fromBase64Url, toBase64Url } from './encoding';
import { CoreError } from './errors';
import { MAX_ROOM_DATA_CHARS, PROTOCOL_VERSION } from './limits';

export const MESSAGE_HELLO = 0x01;
export const MESSAGE_INIT = 0x02;
export const MESSAGE_ACCEPT = 0x03;
export const MESSAGE_SIGNAL = 0x10;

export type RoomMessageType = 'hello' | 'init' | 'accept' | 'signal';

const TYPES: Record<number, RoomMessageType> = {
	[MESSAGE_HELLO]: 'hello',
	[MESSAGE_INIT]: 'init',
	[MESSAGE_ACCEPT]: 'accept',
	[MESSAGE_SIGNAL]: 'signal'
};

/** Decodes a Room `data` string to its binary message, checking the version. Throws CoreError. */
export function decodeRoomData(data: string): Bytes {
	if (typeof data !== 'string' || data.length > MAX_ROOM_DATA_CHARS) {
		throw new CoreError('bad-message', 'not a string, or too long');
	}
	const decoded = fromBase64Url(data);
	if (!decoded.ok || decoded.bytes.length < 2) throw new CoreError('bad-message', 'not base64url');
	if (decoded.bytes[0] !== PROTOCOL_VERSION) throw new CoreError('unsupported-version');
	if (TYPES[decoded.bytes[1]!] === undefined) throw new CoreError('bad-message', 'unknown type');
	return decoded.bytes;
}

export function encodeRoomData(message: Uint8Array): string {
	const data = toBase64Url(message);
	if (data.length > MAX_ROOM_DATA_CHARS)
		throw new CoreError('invalid-argument', 'message too long');
	return data;
}

/**
 * Which kind of message a Room `data` string holds, so the app can route it, or null if it isn't a
 * valid v1 message. Never throws and authenticates nothing.
 */
export function roomMessageType(data: string): RoomMessageType | null {
	try {
		return TYPES[decodeRoomData(data)[1]!] ?? null;
	} catch {
		return null;
	}
}
