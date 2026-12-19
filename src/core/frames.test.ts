import { describe, expect, it } from 'vitest';
import { CoreError } from './errors';
import {
	type ControlMessage,
	ControlOpener,
	ControlSealer,
	decodeControl,
	encodeControl
} from './frames';
import { MAX_CONTROL_MESSAGE_BYTES, MAX_FRAME_BYTES } from './limits';
import { handshake, flipBit } from './testing';

const transferId = Uint8Array.from({ length: 16 }, (_, i) => i);

function codeOfSync(run: () => unknown): string {
	try {
		run();
		return 'ok';
	} catch (error) {
		expect(error).toBeInstanceOf(CoreError);
		return (error as CoreError).code;
	}
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return 'ok';
	} catch (error) {
		expect(error).toBeInstanceOf(CoreError);
		return (error as CoreError).code;
	}
}

describe('control messages', () => {
	const messages: ControlMessage[] = [
		{
			type: 'manifest',
			transferId,
			fileCount: 3,
			firstIndex: 1,
			entries: [
				{ size: 0, lastModified: 0, name: 'empty', type: '' },
				{
					size: 2 ** 53 - 1,
					lastModified: 1766160000000,
					name: 'Ünïcødé 🗂.txt',
					type: 'text/plain'
				}
			]
		},
		{ type: 'ready', transferId },
		{ type: 'refuse', transferId, reason: 'storage-full', available: 1234 },
		{ type: 'refuse', transferId, reason: 'storage-full', available: null },
		{ type: 'ack', transferId, fileIndex: 7, chunks: 99 },
		{ type: 'file-done', transferId, fileIndex: 999 },
		{ type: 'batch-done', transferId },
		{ type: 'resume', transferId },
		{ type: 'resume-from', transferId, fileIndex: 2, chunkIndex: 5 },
		{ type: 'unknown-transfer', transferId },
		{ type: 'cancel', transferId, reason: 'cancelled' },
		{ type: 'cancel', transferId, reason: 'storage-full' },
		{ type: 'cancel', transferId, reason: 'protocol' }
	];

	it.each(messages.map((m) => [m.type, m] as const))('round-trip: %s', (_, message) => {
		expect(decodeControl(encodeControl(message))).toEqual(message);
	});

	it('rejects trailing bytes, truncation and unknown types', () => {
		const ack = encodeControl({ type: 'ack', transferId, fileIndex: 1, chunks: 2 });
		const longer = new Uint8Array(ack.length + 1);
		longer.set(ack);
		expect(codeOfSync(() => decodeControl(longer))).toBe('bad-message');
		expect(codeOfSync(() => decodeControl(ack.slice(0, -1)))).toBe('bad-message');
		const unknown = ack.slice();
		unknown[0] = 0x7f;
		expect(codeOfSync(() => decodeControl(unknown))).toBe('bad-message');
		expect(codeOfSync(() => decodeControl(new Uint8Array(0)))).toBe('bad-message');
	});

	it('treats an unknown cancel reason as a protocol failure', () => {
		const cancel = encodeControl({ type: 'cancel', transferId, reason: 'cancelled' });
		cancel[17] = 200;
		expect(decodeControl(cancel)).toMatchObject({ reason: 'protocol' });
	});

	it('enforces the manifest limits on what it receives', () => {
		const part = (
			fileCount: number,
			firstIndex: number,
			name = 'a',
			size = 1
		): Uint8Array<ArrayBuffer> =>
			encodeControl({
				type: 'manifest',
				transferId,
				fileCount,
				firstIndex,
				entries: [{ size, lastModified: 0, name, type: '' }]
			});
		expect(codeOfSync(() => decodeControl(part(1001, 0)))).toBe('limit-exceeded');
		expect(codeOfSync(() => decodeControl(part(0, 0)))).toBe('limit-exceeded');
		expect(codeOfSync(() => decodeControl(part(1, 1)))).toBe('bad-message');
		expect(codeOfSync(() => decodeControl(part(1, 0, 'x'.repeat(1025))))).toBe('limit-exceeded');
		expect(codeOfSync(() => decodeControl(part(1, 0, '')))).toBe('limit-exceeded');
		expect(codeOfSync(() => decodeControl(part(1, 0, 'é'.repeat(512))))).toBe('ok');
		const tooBig = part(1, 0);
		tooBig.fill(0xff, 27, 35); // size = 2^64 - 1
		expect(codeOfSync(() => decodeControl(tooBig))).toBe('limit-exceeded');
		const badUtf8 = part(1, 0, 'ab');
		badUtf8[45] = 0xc3; // a lone lead byte where 'a' was
		expect(codeOfSync(() => decodeControl(badUtf8))).toBe('bad-message');
	});
});

const { host, sender } = await handshake();

describe('control frames', () => {
	it('open only in order, once, and untampered', async () => {
		const sealer = new ControlSealer(sender.keys.controlSend);
		const opener = new ControlOpener(host.keys.controlReceive);
		const a = await sealer.seal(encodeControl({ type: 'ready', transferId }));
		const b = await sealer.seal(encodeControl({ type: 'batch-done', transferId }));
		expect(await codeOf(opener.open(b))).toBe('out-of-order');
		expect(decodeControl(await opener.open(a))).toMatchObject({ type: 'ready' });
		expect(await codeOf(opener.open(a))).toBe('replayed');
		const tampered = b.slice();
		flipBit(tampered, 12, 1);
		expect(await codeOf(opener.open(tampered))).toBe('auth-failed');
		expect(await codeOf(opener.open(b.slice(0, 20)))).toBe('bad-frame');
		expect(decodeControl(await opener.open(b))).toMatchObject({ type: 'batch-done' });
	});

	it('use a key per direction', async () => {
		const frame = await new ControlSealer(sender.keys.controlSend).seal(
			encodeControl({ type: 'ready', transferId })
		);
		expect(await codeOf(new ControlOpener(sender.keys.controlReceive).open(frame))).toBe(
			'auth-failed'
		);
	});

	it('hold at most the largest control message in one frame', async () => {
		const sealer = new ControlSealer(sender.keys.controlSend);
		const frame = await sealer.seal(new Uint8Array(MAX_CONTROL_MESSAGE_BYTES).fill(1));
		expect(frame.length).toBe(MAX_FRAME_BYTES);
		expect(await codeOf(sealer.seal(new Uint8Array(MAX_CONTROL_MESSAGE_BYTES + 1)))).toBe(
			'limit-exceeded'
		);
	});
});
