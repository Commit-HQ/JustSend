import { describe, expect, it } from 'vitest';
import { fromBase64Url, toBase64Url } from './encoding';
import { CoreError } from './errors';
import { MAX_ROOM_DATA_CHARS, MAX_SIGNAL_PAYLOAD_BYTES } from './limits';
import { handshake, flipBit } from './testing';

const text = (s: string) => new TextEncoder().encode(s);

async function codeOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return 'ok';
	} catch (error) {
		expect(error).toBeInstanceOf(CoreError);
		return (error as CoreError).code;
	}
}

describe('sealed signaling', () => {
	it('opens messages in order, in both directions', async () => {
		const { host, sender } = await handshake();
		const messages = ['offer', 'candidate 1', 'candidate 2', 'end-of-candidates'];
		const sealed = await Promise.all(messages.map((m) => sender.signal.seal(text(m))));
		for (const [i, data] of sealed.entries()) {
			expect(new TextDecoder().decode(await host.signal.open(data))).toBe(messages[i]);
		}
		expect(await sender.signal.open(await host.signal.seal(text('answer')))).toEqual(
			text('answer')
		);
	});

	it('rejects a replay, and a replay does not advance the counter', async () => {
		const { host, sender } = await handshake();
		const first = await sender.signal.seal(text('a'));
		const second = await sender.signal.seal(text('b'));
		await host.signal.open(first);
		expect(await codeOf(host.signal.open(first))).toBe('replayed');
		expect(await host.signal.open(second)).toEqual(text('b'));
	});

	it('rejects messages out of order', async () => {
		const { host, sender } = await handshake();
		const first = await sender.signal.seal(text('a'));
		const second = await sender.signal.seal(text('b'));
		expect(await codeOf(host.signal.open(second))).toBe('out-of-order');
		expect(await host.signal.open(first)).toEqual(text('a'));
		expect(await host.signal.open(second)).toEqual(text('b'));
	});

	it('rejects any changed byte', async () => {
		const { host, sender } = await handshake();
		const data = await sender.signal.seal(text('{"kind":"candidate"}'));
		const bytes = fromBase64Url(data);
		if (!bytes.ok) throw new Error();
		for (let i = 0; i < bytes.bytes.length; i++) {
			const copy = bytes.bytes.slice();
			flipBit(copy, i, 0x80);
			const code = await codeOf(host.signal.open(toBase64Url(copy)));
			expect(code, `byte ${i}`).not.toBe('ok');
		}
		expect(await host.signal.open(data)).toEqual(text('{"kind":"candidate"}'));
	});

	it("can't be reflected back to its sender, or opened by another session", async () => {
		const { host, sender } = await handshake();
		const other = await handshake();
		const data = await sender.signal.seal(text('offer'));
		expect(await codeOf(sender.signal.open(data))).toBe('auth-failed');
		expect(await codeOf(other.host.signal.open(data))).toBe('auth-failed');
		expect(await host.signal.open(data)).toEqual(text('offer'));
	});

	it('takes payloads up to the limit, within the Room limit', async () => {
		const { host, sender } = await handshake();
		const big = new Uint8Array(MAX_SIGNAL_PAYLOAD_BYTES).fill(65);
		const data = await sender.signal.seal(big);
		expect(data.length).toBeLessThanOrEqual(MAX_ROOM_DATA_CHARS);
		expect(await host.signal.open(data)).toEqual(big);
		expect(await codeOf(sender.signal.seal(new Uint8Array(MAX_SIGNAL_PAYLOAD_BYTES + 1)))).toBe(
			'invalid-argument'
		);
		expect(await codeOf(host.signal.open('!!'))).toBe('bad-message');
		expect(await codeOf(host.signal.open(toBase64Url(new Uint8Array([1, 0x10, 0, 0]))))).toBe(
			'bad-message'
		);
		expect(await codeOf(host.signal.open(toBase64Url(new Uint8Array([1, 0x01]))))).toBe(
			'unexpected-message'
		);
	});
});
