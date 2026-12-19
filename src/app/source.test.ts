import { describe, expect, it } from 'vitest';
import { MAX_NAME_BYTES } from '../core';
import { announcedName, fileSource, truncateUtf8 } from './source';

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe('the files as a source', () => {
	it('reads exactly the bytes asked for, from anywhere in a file', async () => {
		const data = new Uint8Array(1000).map((_, i) => i % 251);
		const source = fileSource([new File([data], 'a.bin', { type: 'application/x-test' })]);
		expect(source.files).toEqual([
			{ name: 'a.bin', size: 1000, type: 'application/x-test', lastModified: expect.any(Number) }
		]);
		expect(await source.read(0, 100, 50)).toEqual(data.subarray(100, 150));
		expect(await source.read(0, 990, 10)).toEqual(data.subarray(990));
	});

	it('rejects a read of a file it doesn’t have, which core turns into source-error', async () => {
		await expect(fileSource([]).read(0, 0, 1)).rejects.toThrow();
	});

	it('leaves out a media type longer than the protocol allows', () => {
		const source = fileSource([new File([], 'x', { type: `a/${'b'.repeat(300)}` })]);
		expect(source.files[0]!.type).toBe('');
	});
});

describe('announced names', () => {
	it('are the file’s own name when it fits', () => {
		expect(announcedName('Contract — signed.pdf')).toBe('Contract — signed.pdf');
	});

	it('are cut to the protocol’s limit, keeping the extension', () => {
		const name = announcedName(`${'ž'.repeat(800)}.pdf`);
		expect(bytes(name)).toBeLessThanOrEqual(MAX_NAME_BYTES);
		expect(name.endsWith('.pdf')).toBe(true);
	});

	it('never split a character', () => {
		expect(truncateUtf8('a🎉b', 4)).toBe('a');
		expect(truncateUtf8('a🎉b', 5)).toBe('a🎉');
		expect(truncateUtf8('short', 100)).toBe('short');
	});
});
