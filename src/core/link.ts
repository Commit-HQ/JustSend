// The link `<origin>/to#v1.<pin>.<secret>` and the room id derived from it (docs/protocol.md §3).
import { type Bytes, fromBase64Url, isBase64UrlAlphabet, toBase64Url } from './encoding';
import { labeledHash } from './kdf';
import { PIN_BYTES, ROOM_ID_BYTES, SECRET_BYTES } from './limits';

export const LINK_PATH = '/to';
const PIN_CHARS = 43;
const SECRET_CHARS = 22;
const MAX_FRAGMENT_CHARS = 128;

export interface LinkParts {
	/** LH("pin", host public key), 32 bytes. */
	readonly pin: Bytes;
	/** 16 random bytes that only link holders know. */
	readonly secret: Bytes;
}

export type LinkErrorCode =
	'missing' | 'malformed' | 'unsupported-version' | 'bad-length' | 'bad-alphabet' | 'non-canonical';

export type LinkParseResult = { ok: true; link: LinkParts } | { ok: false; error: LinkErrorCode };

export async function pinFor(publicKey: Uint8Array): Promise<Bytes> {
	return labeledHash('pin', publicKey);
}

/** The 22-character room id the server sees: LH("room", pin, secret)[0:16], base64url. */
export async function roomIdFor(link: LinkParts): Promise<string> {
	const hash = await labeledHash('room', link.pin, link.secret);
	return toBase64Url(hash.subarray(0, ROOM_ID_BYTES));
}

/** The fragment without its '#': `v1.<pin>.<secret>`. */
export function formatLinkFragment(link: LinkParts): string {
	if (link.pin.length !== PIN_BYTES || link.secret.length !== SECRET_BYTES) {
		throw new RangeError('pin must be 32 bytes and secret 16');
	}
	return `v1.${toBase64Url(link.pin)}.${toBase64Url(link.secret)}`;
}

/** The whole link, for example `https://justsend.example/to#v1.…`. `origin` has no trailing slash. */
export function formatLink(origin: string, link: LinkParts): string {
	return `${origin.replace(/\/+$/, '')}${LINK_PATH}#${formatLinkFragment(link)}`;
}

/** Parses a fragment, with or without its '#'. Never throws. */
export function parseLinkFragment(fragment: string): LinkParseResult {
	if (typeof fragment !== 'string') return { ok: false, error: 'missing' };
	const text = fragment.startsWith('#') ? fragment.slice(1) : fragment;
	if (text.length === 0) return { ok: false, error: 'missing' };
	if (text.length > MAX_FRAGMENT_CHARS) return { ok: false, error: 'malformed' };
	const parts = text.split('.');
	if (parts.length !== 3) return { ok: false, error: 'malformed' };
	const [version, pinText, secretText] = parts as [string, string, string];
	if (!/^v[0-9]{1,6}$/.test(version)) return { ok: false, error: 'malformed' };
	if (version !== 'v1') return { ok: false, error: 'unsupported-version' };
	if (pinText.length !== PIN_CHARS || secretText.length !== SECRET_CHARS) {
		return { ok: false, error: 'bad-length' };
	}
	if (!isBase64UrlAlphabet(pinText) || !isBase64UrlAlphabet(secretText)) {
		return { ok: false, error: 'bad-alphabet' };
	}
	const pin = fromBase64Url(pinText);
	const secret = fromBase64Url(secretText);
	if (!pin.ok || !secret.ok) return { ok: false, error: 'non-canonical' };
	return { ok: true, link: { pin: pin.bytes, secret: secret.bytes } };
}

/** Parses a whole link (any origin and path; only the fragment matters). Never throws. */
export function parseLink(url: string): LinkParseResult {
	if (typeof url !== 'string') return { ok: false, error: 'missing' };
	const hash = url.indexOf('#');
	if (hash === -1) return { ok: false, error: 'missing' };
	return parseLinkFragment(url.slice(hash + 1));
}
