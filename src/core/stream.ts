// One file as an age-style STREAM of AES-256-GCM chunks (docs/protocol.md §8).
import { type Bytes, readU64, u32, viewOf, writeU64 } from './encoding';
import { CoreError } from './errors';
import { FRAME_DATA } from './frames';
import { importAesKey, kdfFromKey } from './kdf';
import { DATA_HEADER_BYTES, MAX_FRAME_BYTES, TAG_BYTES, chunkCount, chunkLength } from './limits';

const LAST = 0x01;

/** fileKey = KDF("", fileBase, "file", transferId, u32(fileIndex)), as raw bytes (for test vectors). */
export function deriveFileKeyBytes(
	fileBase: CryptoKey,
	transferId: Uint8Array,
	fileIndex: number
): Promise<Bytes> {
	return kdfFromKey(fileBase, 'file', transferId, u32(fileIndex));
}

/** Derives and imports one file's key, once per file and direction. */
export async function importFileKey(
	fileBase: CryptoKey,
	transferId: Uint8Array,
	fileIndex: number,
	usage: 'encrypt' | 'decrypt'
): Promise<CryptoKey> {
	const raw = await deriveFileKeyBytes(fileBase, transferId, fileIndex);
	const key = await importAesKey(raw, usage);
	raw.fill(0);
	return key;
}

/** nonce = u88(chunkIndex) ‖ u8(last). */
function chunkNonce(chunkIndex: number, last: boolean): Bytes {
	const nonce = new Uint8Array(12);
	writeU64(viewOf(nonce), 3, chunkIndex);
	nonce[11] = last ? 1 : 0;
	return nonce;
}

function writeHeader(frame: Bytes, fileIndex: number, chunkIndex: number, last: boolean): void {
	const view = viewOf(frame);
	frame[0] = FRAME_DATA;
	view.setUint32(1, fileIndex);
	writeU64(view, 5, chunkIndex);
	frame[13] = last ? LAST : 0;
}

/** Encrypts one chunk into a complete data frame. */
export async function sealChunk(
	key: CryptoKey,
	fileIndex: number,
	chunkIndex: number,
	last: boolean,
	plaintext: Uint8Array<ArrayBuffer>
): Promise<Bytes> {
	const header = new Uint8Array(DATA_HEADER_BYTES);
	writeHeader(header, fileIndex, chunkIndex, last);
	const sealed = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv: chunkNonce(chunkIndex, last), additionalData: header },
		key,
		plaintext
	);
	// The one copy per chunk: WebCrypto can't write behind a header we reserve.
	const frame = new Uint8Array(DATA_HEADER_BYTES + sealed.byteLength);
	frame.set(header);
	frame.set(new Uint8Array(sealed), DATA_HEADER_BYTES);
	return frame;
}

export interface DataHeader {
	fileIndex: number;
	chunkIndex: number;
	last: boolean;
}

/** Reads a data frame's header without trusting it. Throws CoreError `bad-frame`. */
export function readDataHeader(frame: Bytes): DataHeader {
	if (frame.length > MAX_FRAME_BYTES || frame.length < DATA_HEADER_BYTES + TAG_BYTES) {
		throw new CoreError('bad-frame', 'data frame length');
	}
	const view = viewOf(frame);
	const chunkIndex = readU64(view, 5);
	const flags = frame[13]!;
	if (chunkIndex === null || (flags & ~LAST) !== 0)
		throw new CoreError('bad-frame', 'data frame header');
	return { fileIndex: view.getUint32(1), chunkIndex, last: flags === LAST };
}

/**
 * Where the receiver is in one file. It computes every expected value itself and only trusts a frame
 * whose header matches and whose tag verifies.
 */
export class StreamOpener {
	readonly chunks: number;
	#next: number;

	constructor(
		readonly key: CryptoKey,
		readonly fileIndex: number,
		readonly size: number,
		startChunk = 0
	) {
		this.chunks = chunkCount(size);
		this.#next = startChunk;
	}

	get nextChunk(): number {
		return this.#next;
	}

	get done(): boolean {
		return this.#next >= this.chunks;
	}

	/** Verifies and decrypts the next chunk. Throws CoreError; on success returns its plaintext. */
	async open(frame: Bytes): Promise<{ chunkIndex: number; last: boolean; plaintext: Bytes }> {
		const header = readDataHeader(frame);
		const expected = this.#next;
		if (this.done) throw new CoreError('size-exceeded', 'data after the last chunk');
		if (header.fileIndex !== this.fileIndex) throw new CoreError('out-of-order', 'wrong file');
		if (header.chunkIndex < expected) throw new CoreError('replayed', 'chunk already received');
		if (header.chunkIndex > expected) throw new CoreError('out-of-order', 'chunk skipped');
		const last = expected === this.chunks - 1;
		if (header.last !== last) throw new CoreError('bad-frame', 'wrong last-chunk flag');
		const length = chunkLength(this.size, expected);
		if (frame.length !== DATA_HEADER_BYTES + length + TAG_BYTES) {
			throw new CoreError(
				frame.length > DATA_HEADER_BYTES + length + TAG_BYTES ? 'size-exceeded' : 'bad-frame'
			);
		}
		let plain: ArrayBuffer;
		try {
			plain = await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv: chunkNonce(expected, last),
					additionalData: frame.subarray(0, DATA_HEADER_BYTES)
				},
				this.key,
				frame.subarray(DATA_HEADER_BYTES)
			);
		} catch (error) {
			throw new CoreError('auth-failed', undefined, { cause: error });
		}
		this.#next++;
		return { chunkIndex: expected, last, plaintext: new Uint8Array(plain) };
	}
}
