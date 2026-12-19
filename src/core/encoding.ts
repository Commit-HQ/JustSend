// Byte helpers shared by the protocol: strict base64url, big-endian integers, UTF-8.

/** Bytes backed by a plain ArrayBuffer, which is what WebCrypto accepts. */
export type Bytes = Uint8Array<ArrayBuffer>;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;

/** base64url without padding (RFC 4648 §5). */
export function toBase64Url(bytes: Uint8Array): string {
	let out = '';
	let i = 0;
	for (; i + 3 <= bytes.length; i += 3) {
		const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
		out +=
			ALPHABET[n >>> 18]! +
			ALPHABET[(n >>> 12) & 63]! +
			ALPHABET[(n >>> 6) & 63]! +
			ALPHABET[n & 63]!;
	}
	const rest = bytes.length - i;
	if (rest === 1) {
		const n = bytes[i]! << 16;
		out += ALPHABET[n >>> 18]! + ALPHABET[(n >>> 12) & 63]!;
	} else if (rest === 2) {
		const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
		out += ALPHABET[n >>> 18]! + ALPHABET[(n >>> 12) & 63]! + ALPHABET[(n >>> 6) & 63]!;
	}
	return out;
}

export type Base64UrlError = 'bad-alphabet' | 'bad-length' | 'non-canonical';

/** True if every character is in the base64url alphabet. */
export function isBase64UrlAlphabet(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c >= 128 || DECODE[c] === -1) return false;
	}
	return true;
}

/**
 * Strict base64url decoding: only the alphabet, no padding, and the unused bits of the last character
 * must be zero, so every byte string has exactly one accepted encoding.
 */
export function fromBase64Url(
	text: string
): { ok: true; bytes: Bytes } | { ok: false; error: Base64UrlError } {
	if (!isBase64UrlAlphabet(text)) return { ok: false, error: 'bad-alphabet' };
	const rest = text.length % 4;
	if (rest === 1) return { ok: false, error: 'bad-length' };
	const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
	let o = 0;
	let i = 0;
	const v = (k: number) => DECODE[text.charCodeAt(k)]!;
	for (; i + 4 <= text.length; i += 4) {
		const n = (v(i) << 18) | (v(i + 1) << 12) | (v(i + 2) << 6) | v(i + 3);
		bytes[o++] = n >>> 16;
		bytes[o++] = (n >>> 8) & 255;
		bytes[o++] = n & 255;
	}
	if (rest === 2) {
		const n = (v(i) << 18) | (v(i + 1) << 12);
		if (n & 0xffff) return { ok: false, error: 'non-canonical' };
		bytes[o++] = n >>> 16;
	} else if (rest === 3) {
		const n = (v(i) << 18) | (v(i + 1) << 12) | (v(i + 2) << 6);
		if (n & 0xff) return { ok: false, error: 'non-canonical' };
		bytes[o++] = n >>> 16;
		bytes[o++] = (n >>> 8) & 255;
	}
	return { ok: true, bytes };
}

export function toHex(bytes: Uint8Array): string {
	let out = '';
	for (const b of bytes) out += b.toString(16).padStart(2, '0');
	return out;
}

export function fromHex(hex: string): Bytes {
	if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new TypeError('not hex');
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
	return out;
}

export function concat(...parts: readonly Uint8Array[]): Bytes {
	let length = 0;
	for (const p of parts) length += p.length;
	const out = new Uint8Array(length);
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

/** `bytes` itself when a plain ArrayBuffer backs it, as WebCrypto needs, and a copy otherwise. */
export function asBytes(bytes: Uint8Array): Bytes {
	return bytes.buffer instanceof ArrayBuffer ? (bytes as Bytes) : new Uint8Array(bytes);
}

/** A copy that owns its own ArrayBuffer of exactly the right size. */
export function copyBytes(bytes: Uint8Array): Bytes {
	const out = new Uint8Array(bytes.length);
	out.set(bytes);
	return out;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
	return diff === 0;
}

const TWO_32 = 2 ** 32;

/** Writes a non-negative safe integer as a big-endian u64. */
export function writeU64(view: DataView, offset: number, value: number): void {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('u64 out of range');
	view.setUint32(offset, Math.floor(value / TWO_32));
	view.setUint32(offset + 4, value >>> 0);
}

/** Reads a big-endian u64, or null if it is above 2^53 - 1 (which v1 treats as invalid). */
export function readU64(view: DataView, offset: number): number | null {
	const hi = view.getUint32(offset);
	const lo = view.getUint32(offset + 4);
	if (hi >= 2 ** 21) return null;
	return hi * TWO_32 + lo;
}

export function u32(value: number): Bytes {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, value);
	return out;
}

/** A 12-byte AES-GCM nonce holding a counter: u96(counter). */
export function counterNonce(counter: number): Bytes {
	const out = new Uint8Array(12);
	writeU64(new DataView(out.buffer), 4, counter);
	return out;
}

export function viewOf(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function utf8(text: string): Bytes {
	return encoder.encode(text);
}

/** Decodes UTF-8, or returns null if it isn't valid. */
export function fromUtf8(bytes: Uint8Array): string | null {
	try {
		return strictDecoder.decode(bytes);
	} catch {
		return null;
	}
}

export function randomBytes(length: number): Bytes {
	const out = new Uint8Array(length);
	crypto.getRandomValues(out);
	return out;
}
