// Helpers for the browser tests: predictable bytes and their SHA-256.

/** `size` bytes from a seeded generator: the same seed gives the same bytes. */
export function pseudoRandomBytes(size: number, seed = 1): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(size);
	let state = seed >>> 0 || 1;
	for (let i = 0; i < size; i++) {
		// xorshift32
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		bytes[i] = state & 0xff;
	}
	return bytes;
}

export async function sha256(data: BufferSource | Blob): Promise<string> {
	const buffer = data instanceof Blob ? await data.arrayBuffer() : data;
	const digest = await crypto.subtle.digest('SHA-256', buffer);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A fresh copy of `bytes[start, end)`, the way the session hands over each chunk. */
export function chunk(bytes: Uint8Array, start: number, end: number): Uint8Array<ArrayBuffer> {
	return bytes.slice(start, end);
}

export const CHUNK = 64 * 1024;

/** Writes `bytes` from `from` to the end, in chunks, one write at a time. */
export async function writeAll(
	writer: { write(offset: number, data: Uint8Array): Promise<void> },
	bytes: Uint8Array,
	from = 0
): Promise<void> {
	for (let offset = from; offset < bytes.length; offset += CHUNK) {
		await writer.write(offset, chunk(bytes, offset, Math.min(offset + CHUNK, bytes.length)));
	}
}
