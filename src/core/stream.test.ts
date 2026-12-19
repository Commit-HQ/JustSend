import { describe, expect, it } from 'vitest';
import { CoreError } from './errors';
import {
	CHUNK_BYTES,
	DATA_HEADER_BYTES,
	MAX_FRAME_BYTES,
	TAG_BYTES,
	chunkCount,
	chunkLength
} from './limits';
import { StreamOpener, importFileKey, sealChunk } from './stream';
import { handshake, patternBytes, flipBit } from './testing';

const transferId = new Uint8Array(16).fill(9);
const { sender, host } = await handshake();

async function sealFile(
	data: Uint8Array<ArrayBuffer>,
	fileIndex = 0
): Promise<Uint8Array<ArrayBuffer>[]> {
	const key = await importFileKey(sender.keys.fileBase, transferId, fileIndex, 'encrypt');
	const n = chunkCount(data.length);
	const frames = [];
	for (let i = 0; i < n; i++) {
		const start = i * CHUNK_BYTES;
		frames.push(
			await sealChunk(
				key,
				fileIndex,
				i,
				i === n - 1,
				data.subarray(start, start + chunkLength(data.length, i))
			)
		);
	}
	return frames;
}

async function opener(size: number, fileIndex = 0): Promise<StreamOpener> {
	return new StreamOpener(
		await importFileKey(host.keys.fileBase, transferId, fileIndex, 'decrypt'),
		fileIndex,
		size
	);
}

async function openAll(size: number, frames: Uint8Array<ArrayBuffer>[]): Promise<Uint8Array> {
	const stream = await opener(size);
	const out = new Uint8Array(size);
	for (const frame of frames) {
		const { chunkIndex, plaintext } = await stream.open(frame);
		out.set(plaintext, chunkIndex * CHUNK_BYTES);
	}
	if (!stream.done) throw new CoreError('bad-frame', 'truncated');
	return out;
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

const size = 3 * CHUNK_BYTES + 10;
const frames = await sealFile(patternBytes(3, 0, size));

describe('chunking', () => {
	it('fits a full chunk in one frame', () => {
		expect(DATA_HEADER_BYTES + CHUNK_BYTES + TAG_BYTES).toBeLessThanOrEqual(MAX_FRAME_BYTES);
	});

	it.each([
		[0, 1, 0],
		[1, 1, 1],
		[CHUNK_BYTES - 1, 1, CHUNK_BYTES - 1],
		[CHUNK_BYTES, 1, CHUNK_BYTES],
		[CHUNK_BYTES + 1, 2, 1],
		[3 * CHUNK_BYTES, 3, CHUNK_BYTES]
	])('splits %i bytes into %i chunks, the last of %i bytes', (size, n, last) => {
		expect(chunkCount(size)).toBe(n);
		expect(chunkLength(size, n - 1)).toBe(last);
		for (let i = 0; i < n - 1; i++) expect(chunkLength(size, i)).toBe(CHUNK_BYTES);
	});
});

describe('a file STREAM', () => {
	it.each([0, 1, 1000, CHUNK_BYTES, CHUNK_BYTES + 1, 2 * CHUNK_BYTES, 3 * CHUNK_BYTES - 7])(
		'round-trips %i bytes',
		async (size) => {
			const data = patternBytes(size, 0, size);
			const frames = await sealFile(data);
			expect(frames.length).toBe(chunkCount(size));
			for (const frame of frames) expect(frame.length).toBeLessThanOrEqual(MAX_FRAME_BYTES);
			expect(await openAll(size, frames)).toEqual(data);
		}
	);

	it('encodes an empty file as one empty last chunk', async () => {
		const frames = await sealFile(new Uint8Array(0));
		expect(frames).toHaveLength(1);
		expect(frames[0]!.length).toBe(DATA_HEADER_BYTES + TAG_BYTES);
		expect(frames[0]![13]).toBe(1);
	});

	it('ends a file of an exact multiple of the chunk size with a full last chunk', async () => {
		const frames = await sealFile(patternBytes(1, 0, 2 * CHUNK_BYTES));
		expect(frames).toHaveLength(2);
		expect(frames[1]![13]).toBe(1);
		expect(frames[1]!.length).toBe(DATA_HEADER_BYTES + CHUNK_BYTES + TAG_BYTES);
	});

	it('detects reordered chunks', async () => {
		expect(await codeOf(openAll(size, [frames[1]!, frames[0]!, frames[2]!, frames[3]!]))).toBe(
			'out-of-order'
		);
	});

	it('detects a dropped chunk', async () => {
		expect(await codeOf(openAll(size, [frames[0]!, frames[2]!, frames[3]!]))).toBe('out-of-order');
	});

	it('detects a duplicated chunk', async () => {
		expect(await codeOf(openAll(size, [frames[0]!, frames[0]!]))).toBe('replayed');
	});

	it('detects truncation of the stream', async () => {
		expect(await codeOf(openAll(size, frames.slice(0, 3)))).toBe('bad-frame');
	});

	it('detects anything appended after the last chunk', async () => {
		expect(await codeOf(openAll(size, [...frames, frames[3]!]))).toBe('size-exceeded');
	});

	it('detects a chunk falsely marked last, or a last chunk unmarked', async () => {
		const early = frames[1]!.slice();
		early[13] = 1;
		expect(await codeOf(openAll(size, [frames[0]!, early]))).toBe('bad-frame');
		const late = frames[3]!.slice();
		late[13] = 0;
		expect(await codeOf(openAll(size, [frames[0]!, frames[1]!, frames[2]!, late]))).toBe(
			'bad-frame'
		);
	});

	it('detects a sender that marks a middle chunk last and stops (truncation by the sender)', async () => {
		// A short file announced as long: the receiver expects 4 chunks, the sender seals 2 with "last".
		const short = await sealFile(patternBytes(3, 0, CHUNK_BYTES + 10));
		expect(await codeOf(openAll(size, short))).toBe('bad-frame');
	});

	it('detects a truncated or extended frame', async () => {
		expect(await codeOf(openAll(size, [frames[0]!.slice(0, 1000)]))).toBe('bad-frame');
		expect(await codeOf(openAll(size, [frames[0]!.slice(0, 20)]))).toBe('bad-frame');
		expect(await codeOf(openAll(size, [frames[0]!.slice(0, 5)]))).toBe('bad-frame');
		const longer = new Uint8Array(frames[3]!.length + 1);
		longer.set(frames[3]!);
		expect(await codeOf(openAll(size, [...frames.slice(0, 3), longer]))).toBe('size-exceeded');
	});

	it('detects a changed byte anywhere in a frame', async () => {
		const short = await sealFile(patternBytes(5, 0, 40));
		for (let i = 0; i < short[0]!.length; i++) {
			const copy = short[0]!.slice();
			flipBit(copy, i, 0x01);
			expect(await codeOf(openAll(40, [copy])), `byte ${i}`).not.toBe('ok');
		}
		for (const offset of [DATA_HEADER_BYTES, 30_000, frames[0]!.length - 1]) {
			const copy = frames[0]!.slice();
			flipBit(copy, offset, 0x01);
			expect(await codeOf(openAll(size, [copy]))).toBe('auth-failed');
		}
	});

	it("doesn't open under another file's, batch's or session's key", async () => {
		const otherFile = await sealFile(patternBytes(3, 0, 10), 1);
		const stream = new StreamOpener(
			await importFileKey(host.keys.fileBase, transferId, 1, 'decrypt'),
			1,
			10
		);
		expect((await stream.open(otherFile[0]!)).plaintext.length).toBe(10);
		// Same index, other transfer id.
		const elsewhere = new StreamOpener(
			await importFileKey(host.keys.fileBase, new Uint8Array(16), 0, 'decrypt'),
			0,
			size
		);
		expect(await codeOf(elsewhere.open(frames[0]!))).toBe('auth-failed');
		const other = await handshake();
		const otherSession = new StreamOpener(
			await importFileKey(other.host.keys.fileBase, transferId, 0, 'decrypt'),
			0,
			size
		);
		expect(await codeOf(otherSession.open(frames[0]!))).toBe('auth-failed');
		// A frame for file 0 arriving where file 1 is expected fails on its header.
		const second = new StreamOpener(
			await importFileKey(host.keys.fileBase, transferId, 1, 'decrypt'),
			1,
			size
		);
		expect(await codeOf(second.open(frames[0]!))).toBe('out-of-order');
	});

	it('can start mid-file, as a resume does', async () => {
		const stream = new StreamOpener(
			await importFileKey(host.keys.fileBase, transferId, 0, 'decrypt'),
			0,
			size,
			2
		);
		expect((await stream.open(frames[2]!)).chunkIndex).toBe(2);
		expect((await stream.open(frames[3]!)).last).toBe(true);
		expect(stream.done).toBe(true);
	});

	it('rejects unknown flag bits and data frames that claim impossible indices', async () => {
		const flagged = frames[0]!.slice();
		flagged[13] = 0x02;
		expect(await codeOf((await opener(size)).open(flagged))).toBe('bad-frame');
		const huge = frames[0]!.slice();
		huge.fill(0xff, 5, 13);
		expect(await codeOf((await opener(size)).open(huge))).toBe('bad-frame');
	});
});
