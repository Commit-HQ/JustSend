import { describe, expect, it } from 'vitest';
import { fromBase64Url, fromHex, toBase64Url, toHex } from './encoding';
import { encodeLabeled, labeledHash } from './kdf';
import {
	formatLink,
	formatLinkFragment,
	parseLink,
	parseLinkFragment,
	pinFor,
	roomIdFor
} from './link';

const pin = Uint8Array.from({ length: 32 }, (_, i) => i);
const secret = Uint8Array.from({ length: 16 }, (_, i) => 255 - i);
const fragment = formatLinkFragment({ pin, secret });

describe('base64url', () => {
	it('round-trips every length', () => {
		for (let n = 0; n < 40; n++) {
			const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
			const text = toBase64Url(bytes);
			expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
			expect(fromBase64Url(text)).toEqual({ ok: true, bytes });
		}
	});

	it('accepts exactly one encoding of each byte string', () => {
		expect(fromBase64Url('AA')).toEqual({ ok: true, bytes: new Uint8Array([0]) });
		expect(fromBase64Url('AB')).toEqual({ ok: false, error: 'non-canonical' });
		expect(fromBase64Url('AAB')).toEqual({ ok: false, error: 'non-canonical' });
		expect(fromBase64Url('A')).toEqual({ ok: false, error: 'bad-length' });
		expect(fromBase64Url('AA==')).toEqual({ ok: false, error: 'bad-alphabet' });
		expect(fromBase64Url('A+/A')).toEqual({ ok: false, error: 'bad-alphabet' });
		expect(fromBase64Url('AAé')).toEqual({ ok: false, error: 'bad-alphabet' });
	});
});

describe('the labeled encoding', () => {
	it('length-prefixes the label and every field', () => {
		expect(toHex(encodeLabeled('pin', new Uint8Array([0xaa, 0xbb])))).toBe(
			'0000000f' + toHex(new TextEncoder().encode('JustSend v1 pin')) + '00000002aabb'
		);
	});

	it('keeps field boundaries apart', async () => {
		const a = await labeledHash('room', new Uint8Array([1, 2]), new Uint8Array([3]));
		const b = await labeledHash('room', new Uint8Array([1]), new Uint8Array([2, 3]));
		expect(a).not.toEqual(b);
	});

	it('separates purposes', async () => {
		expect(await labeledHash('pin', pin)).not.toEqual(await labeledHash('room', pin));
	});

	it('is SHA-256 of the encoding', async () => {
		const expected = new Uint8Array(
			await crypto.subtle.digest('SHA-256', encodeLabeled('pin', pin))
		);
		expect(await pinFor(pin)).toEqual(expected);
	});
});

describe('the link', () => {
	it('has the documented shape', async () => {
		const link = formatLink('https://justsend.example/', { pin, secret });
		expect(link).toMatch(
			/^https:\/\/justsend\.example\/to#v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/
		);
		expect(parseLink(link)).toEqual({ ok: true, link: { pin, secret } });
		expect(parseLinkFragment('#' + fragment)).toEqual({ ok: true, link: { pin, secret } });
		expect(parseLinkFragment(fragment)).toEqual({ ok: true, link: { pin, secret } });
	});

	it('derives a 22-character room id the server accepts', async () => {
		const id = await roomIdFor({ pin, secret });
		expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
		const hash = await labeledHash('room', pin, secret);
		expect(fromBase64Url(id)).toEqual({ ok: true, bytes: hash.subarray(0, 16) });
		expect(await roomIdFor({ pin, secret: secret.map((b) => b ^ 1) })).not.toBe(id);
	});

	it('needs a fragment in a whole link', () => {
		expect(parseLink('https://justsend.example/to')).toEqual({ ok: false, error: 'missing' });
		expect(parseLink('https://justsend.example/to#')).toEqual({ ok: false, error: 'missing' });
		expect(parseLink(`https://justsend.example/to#v2.${'A'.repeat(43)}.${'A'.repeat(22)}`)).toEqual(
			{
				ok: false,
				error: 'unsupported-version'
			}
		);
	});

	it('refuses to format wrong sizes', () => {
		expect(() => formatLinkFragment({ pin: pin.subarray(1), secret })).toThrow(RangeError);
	});

	const [, pinText, secretText] = fragment.split('.') as [string, string, string];
	const hostile: [string, string][] = [
		['', 'missing'],
		['#', 'missing'],
		['x'.repeat(129), 'malformed'],
		['v1', 'malformed'],
		[`v1.${pinText}`, 'malformed'],
		[`v1.${pinText}.${secretText}.extra`, 'malformed'],
		[`V1.${pinText}.${secretText}`, 'malformed'],
		[`v.${pinText}.${secretText}`, 'malformed'],
		[`v1x.${pinText}.${secretText}`, 'malformed'],
		[`v2.${pinText}.${secretText}`, 'unsupported-version'],
		[`v0.${pinText}.${secretText}`, 'unsupported-version'],
		[`v01.${pinText}.${secretText}`, 'unsupported-version'],
		[`v1.${pinText.slice(1)}.${secretText}`, 'bad-length'],
		[`v1.${pinText}.${secretText}A`, 'bad-length'],
		[`v1.${pinText}.`, 'bad-length'],
		[`v1.${pinText.slice(0, 42)}+.${secretText}`, 'bad-alphabet'],
		[`v1.${pinText}.${secretText.slice(0, 21)}=`, 'bad-alphabet'],
		[`v1.${pinText.slice(0, 42)}%.${secretText}`, 'bad-alphabet'],
		[`v1.${pinText}.${secretText.slice(0, 21)}\u0000`, 'bad-alphabet'],
		[`v1.${pinText.slice(0, 42)}B.${secretText}`, 'non-canonical'],
		[`v1.${pinText}.${secretText.slice(0, 21)}B`, 'non-canonical']
	];
	it.each(hostile)('rejects %j as %s', (input, error) => {
		expect(parseLinkFragment(input)).toEqual({ ok: false, error });
	});

	it('never throws, whatever it is given', () => {
		for (const input of [undefined, null, 42, {}, 'v1..', '#v1.' + '\ud800'.repeat(60)]) {
			expect(() => parseLinkFragment(input as string)).not.toThrow();
			expect(() => parseLink(input as string)).not.toThrow();
			expect(parseLinkFragment(input as string).ok).toBe(false);
		}
	});

	it('round-trips hex helpers used by the vectors', () => {
		expect(toHex(fromHex('00ff10'))).toBe('00ff10');
	});
});
