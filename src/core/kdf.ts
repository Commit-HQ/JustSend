// The one labeled encoding behind every hash and key derivation (docs/protocol.md §2.1).
import { type Bytes, utf8 } from './encoding';
import { LABEL_PREFIX } from './limits';

const EMPTY = new Uint8Array(0);

/** encode(purpose, f1…fn) = u32(len(L)) ‖ L ‖ u32(len(f1)) ‖ f1 ‖ …, with L = "JustSend v1 " ‖ purpose. */
export function encodeLabeled(purpose: string, ...fields: readonly Uint8Array[]): Bytes {
	const label = utf8(LABEL_PREFIX + purpose);
	let length = 4 + label.length;
	for (const f of fields) length += 4 + f.length;
	const out = new Uint8Array(length);
	const view = new DataView(out.buffer);
	let o = 0;
	for (const part of [label, ...fields]) {
		view.setUint32(o, part.length);
		out.set(part, o + 4);
		o += 4 + part.length;
	}
	return out;
}

/** LH(purpose, …) = SHA-256(encode(purpose, …)). */
export async function labeledHash(
	purpose: string,
	...fields: readonly Uint8Array[]
): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', encodeLabeled(purpose, ...fields)));
}

/** KDF(salt, ikm, purpose, …) = HKDF-SHA256(salt, ikm, encode(purpose, …), 32 bytes). */
export async function kdf(
	salt: Uint8Array<ArrayBuffer> | null,
	ikm: Uint8Array<ArrayBuffer>,
	purpose: string,
	...fields: readonly Uint8Array[]
): Promise<Bytes> {
	const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'HKDF', hash: 'SHA-256', salt: salt ?? EMPTY, info: encodeLabeled(purpose, ...fields) },
		base,
		256
	);
	return new Uint8Array(bits);
}

/** Imports raw bytes as a non-extractable AES-256-GCM key. */
export function importAesKey(raw: Bytes, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

/** Imports raw bytes as a non-extractable HMAC-SHA256 key. */
export function importHmacKey(raw: Bytes, usage: 'sign' | 'verify'): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

/** Imports raw bytes as a non-extractable HKDF base key. */
export function importHkdfKey(raw: Bytes): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits']);
}

/** KDF from an already imported HKDF base key, with an empty salt. */
export async function kdfFromKey(
	base: CryptoKey,
	purpose: string,
	...fields: readonly Uint8Array[]
): Promise<Bytes> {
	const bits = await crypto.subtle.deriveBits(
		{ name: 'HKDF', hash: 'SHA-256', salt: EMPTY, info: encodeLabeled(purpose, ...fields) },
		base,
		256
	);
	return new Uint8Array(bits);
}
