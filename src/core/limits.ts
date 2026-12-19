// The protocol's fixed sizes and limits (docs/protocol.md §13). Changing any of them changes the wire format.

export const PROTOCOL_VERSION = 1;

/** Every label starts with this, so a future version's keys can never collide with v1's. */
export const LABEL_PREFIX = 'JustSend v1 ';

export const PIN_BYTES = 32;
export const SECRET_BYTES = 16;
export const ROOM_ID_BYTES = 16;
export const NONCE_BYTES = 32;
export const TRANSFER_ID_BYTES = 16;
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_SEED_BYTES = 32;
export const XWING_ENC_BYTES = 1120;
export const XWING_ESEED_BYTES = 64;
export const CONFIRM_BYTES = 32;
export const TAG_BYTES = 16;

/** Longest `data` string the Room forwards (docs/signaling.md). */
export const MAX_ROOM_DATA_CHARS = 60_000;
/** Largest handshake extensions field. */
export const MAX_EXTENSION_BYTES = 1024;
/** Largest sealed signal payload: a 60,000-character data string holds 45,000 bytes, with room to spare. */
export const MAX_SIGNAL_PAYLOAD_BYTES = 44_000;

/** Largest data channel message, every header and tag included. The app asserts it against maxMessageSize. */
export const MAX_FRAME_BYTES = 65_536;
export const CONTROL_HEADER_BYTES = 9;
export const DATA_HEADER_BYTES = 14;
/** Plaintext bytes per file chunk: a full data frame is 14 + 65,472 + 16 = 65,502 bytes. */
export const CHUNK_BYTES = 65_472;
export const MAX_CONTROL_MESSAGE_BYTES = MAX_FRAME_BYTES - CONTROL_HEADER_BYTES - TAG_BYTES;

/** The sender never has more than this many plaintext bytes sent and not yet acknowledged. */
export const WINDOW_BYTES = 16 * 1024 * 1024;
/**
 * The receiver fails closed (`limit-exceeded`) once more than this many bytes of frames are received and
 * not yet processed: an honest sender can't exceed one window plus framing, so only one that ignores acks
 * gets here. A local safeguard, not part of the wire format.
 */
export const MAX_BACKLOG_BYTES = 2 * WINDOW_BYTES;
/** The receiver acknowledges at least this often while frames keep arriving. */
export const ACK_INTERVAL_BYTES = 1024 * 1024;

export const MAX_FILES = 1000;
export const MAX_NAME_BYTES = 1024;
export const MAX_TYPE_BYTES = 255;
export const MAX_FILE_BYTES = Number.MAX_SAFE_INTEGER;
export const MAX_BATCH_BYTES = Number.MAX_SAFE_INTEGER;

/** How many chunks a file of `size` bytes has: an empty file still has one (empty) last chunk. */
export function chunkCount(size: number): number {
	return size === 0 ? 1 : Math.ceil(size / CHUNK_BYTES);
}

/** The plaintext length of chunk `index` of a file of `size` bytes. */
export function chunkLength(size: number, index: number): number {
	const last = chunkCount(size) - 1;
	return index < last ? CHUNK_BYTES : size - last * CHUNK_BYTES;
}
