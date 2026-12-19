import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { server } from 'vitest/browser';
import { SinkError } from '../core/sink';
import { openBrowserSink, type BrowserSink } from './browser';
import { sessionLockName, STORAGE_ROOT } from './constants';
import { purgeLeftovers } from './purge';
import { CHUNK, chunk, pseudoRandomBytes, sha256, writeAll } from './testing/bytes';

// The browser-storage sink in a real Chromium, Firefox and WebKit: OPFS through a Worker's sync access
// handles, Web Locks and the purge.

const MiB = 1024 * 1024;

async function storageRoot(): Promise<FileSystemDirectoryHandle> {
	const root = await navigator.storage.getDirectory();
	return root.getDirectoryHandle(STORAGE_ROOT, { create: true });
}

async function entriesOf(folder: FileSystemDirectoryHandle): Promise<string[]> {
	const names: string[] = [];
	for await (const name of folder.keys()) names.push(name);
	return names.sort();
}

async function sessionFolder(sink: BrowserSink): Promise<FileSystemDirectoryHandle> {
	return (await storageRoot()).getDirectoryHandle(sink.sessionId);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error('Expected a rejection');
}

let sinks: BrowserSink[] = [];

async function open(): Promise<BrowserSink> {
	const sink = await openBrowserSink({ persist: false });
	sinks.push(sink);
	return sink;
}

beforeEach(async () => {
	// Every test starts from empty storage. Nothing else runs in this origin meanwhile.
	const root = await navigator.storage.getDirectory();
	await root.removeEntry(STORAGE_ROOT, { recursive: true }).catch(() => {});
});

afterEach(async () => {
	await Promise.all(sinks.map((sink) => sink.dispose()));
	sinks = [];
});

describe(`browser storage in ${server.browser}`, () => {
	it('writes a file of several MiB in chunks and reads back the same bytes', async () => {
		const sink = await open();
		const bytes = pseudoRandomBytes(3 * MiB + 1234);
		const writer = await sink.create({ name: 'archive.zip', size: bytes.length });
		expect(writer.name).toBe('archive.zip');
		await writeAll(writer, bytes);
		await writer.close();

		expect(sink.files()).toEqual([{ name: 'archive.zip', size: bytes.length }]);
		const file = await sink.getFile('archive.zip');
		expect(file.size).toBe(bytes.length);
		expect(await sha256(file)).toBe(await sha256(bytes));
	});

	it('takes the buffer instead of copying it', async () => {
		const sink = await open();
		const writer = await sink.create({ name: 'a.bin', size: 10 });
		const data = new Uint8Array(10).fill(7);
		await writer.write(0, data);
		expect(data.byteLength).toBe(0);
		await writer.close();
	});

	it('writes only the bytes of a view into a larger buffer', async () => {
		const sink = await open();
		const writer = await sink.create({ name: 'view.bin', size: 4 });
		const buffer = new Uint8Array([9, 9, 1, 2, 3, 4, 9, 9]);
		await writer.write(0, buffer.subarray(2, 6));
		await writer.close();
		const file = await sink.getFile('view.bin');
		expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4]);
	});

	it('writes at offsets, out of order, and overwrites what a resumed transfer sends again', async () => {
		const sink = await open();
		const bytes = pseudoRandomBytes(1 * MiB, 2);
		const writer = await sink.create({ name: 'resumed.bin', size: bytes.length });
		// The second half first, then wrong bytes for the first half, as a dropped connection might leave.
		await writeAll(writer, bytes, bytes.length / 2);
		for (let offset = 0; offset < bytes.length / 2; offset += CHUNK) {
			await writer.write(offset, new Uint8Array(CHUNK).fill(0xee));
		}
		// The resumed transfer starts again from an earlier offset and must overwrite.
		for (let offset = 0; offset < bytes.length / 2; offset += CHUNK) {
			await writer.write(offset, chunk(bytes, offset, offset + CHUNK));
		}
		await writer.close();
		expect(await sha256(await sink.getFile('resumed.bin'))).toBe(await sha256(bytes));
	});

	it('stores files under opaque names and keeps the sanitized names for the person', async () => {
		const sink = await open();
		const first = await sink.create({ name: '../Report.pdf', size: 1 });
		const second = await sink.create({ name: '..\\report.PDF', size: 1 });
		const third = await sink.create({ name: 'CON', size: 0 });
		expect([first.name, second.name, third.name]).toEqual([
			'_Report.pdf',
			'_report (2).PDF',
			'_CON'
		]);
		for (const writer of [first, second]) await writer.write(0, new Uint8Array([1]));
		for (const writer of [first, second, third]) await writer.close();
		expect(await entriesOf(await sessionFolder(sink))).toEqual(['f1', 'f2', 'f3']);
		expect(sink.files().map((file) => file.name)).toEqual([
			'_Report.pdf',
			'_report (2).PDF',
			'_CON'
		]);
	});

	it('keeps a file of zero bytes', async () => {
		const sink = await open();
		const writer = await sink.create({ name: 'empty.txt', size: 0 });
		await writer.close();
		expect((await sink.getFile('empty.txt')).size).toBe(0);
	});

	it('removes an abandoned file and gives its name back', async () => {
		const sink = await open();
		const writer = await sink.create({ name: 'big.iso', size: 2 * CHUNK });
		await writer.write(0, new Uint8Array(CHUNK));
		await writer.abort();
		await writer.abort();
		expect(await entriesOf(await sessionFolder(sink))).toEqual([]);
		expect(sink.files()).toEqual([]);
		await expect(writer.write(CHUNK, new Uint8Array(CHUNK))).rejects.toBeInstanceOf(SinkError);
		const again = await sink.create({ name: 'big.iso', size: 1 });
		expect(again.name).toBe('big.iso');
	});

	it('refuses writes past the announced size and after close', async () => {
		const sink = await open();
		const writer = await sink.create({ name: 'small.txt', size: 4 });
		const error = await rejection(writer.write(2, new Uint8Array(3)));
		expect(error).toBeInstanceOf(SinkError);
		expect((error as SinkError).code).toBe('io');
		await writer.write(0, new Uint8Array(4));
		await writer.close();
		await expect(writer.write(0, new Uint8Array(1))).rejects.toBeInstanceOf(SinkError);
		await expect(writer.close()).rejects.toBeInstanceOf(SinkError);
	});

	it('checks a batch against the free quota', async () => {
		const sink = await open();
		expect(await sink.check({ fileCount: 1, totalBytes: MiB })).toEqual({ ok: true });
		const tooBig = await sink.check({ fileCount: 1, totalBytes: Number.MAX_SAFE_INTEGER });
		expect(tooBig.ok).toBe(false);
		if (tooBig.ok) return;
		expect(tooBig.reason).toBe('storage-full');
		expect(tooBig.availableBytes).toBeGreaterThan(0);
		const estimate = await navigator.storage.estimate();
		expect(tooBig.availableBytes).toBeLessThan(estimate.quota!);
	});

	it('clears every file of the session and stays usable', async () => {
		const sink = await open();
		const done = await sink.create({ name: 'done.txt', size: 1 });
		await done.write(0, new Uint8Array([1]));
		await done.close();
		const half = await sink.create({ name: 'half.txt', size: 2 });
		await half.write(0, new Uint8Array([1]));

		await sink.clear();
		expect(sink.files()).toEqual([]);
		expect(await entriesOf(await sessionFolder(sink))).toEqual([]);
		await expect(half.write(1, new Uint8Array([2]))).rejects.toBeInstanceOf(SinkError);
		await half.abort();

		const next = await sink.create({ name: 'done.txt', size: 1 });
		expect(next.name).toBe('done.txt');
		await next.write(0, new Uint8Array([2]));
		await next.close();
		expect(sink.files()).toEqual([{ name: 'done.txt', size: 1 }]);
	});

	it('deletes its folder and releases its lock when disposed', async () => {
		const sink = await openBrowserSink({ persist: false });
		const writer = await sink.create({ name: 'x', size: 1 });
		await writer.write(0, new Uint8Array([1]));
		await sink.dispose();
		expect(await entriesOf(await storageRoot())).toEqual([]);
		const held = (await navigator.locks.query()).held ?? [];
		expect(held.map((lock) => lock.name)).not.toContain(sessionLockName(sink.sessionId));
		await expect(sink.create({ name: 'y', size: 1 })).rejects.toBeInstanceOf(SinkError);
	});

	it('saves a file through a download link to a disk-backed object URL', async () => {
		const sink = await open();
		const bytes = pseudoRandomBytes(256 * 1024, 3);
		const writer = await sink.create({ name: 'photo\u202Egpj.exe', size: bytes.length });
		await writeAll(writer, bytes);
		await writer.close();

		const clicked: { href: string; download: string; inDocument: boolean }[] = [];
		const original = HTMLAnchorElement.prototype.click;
		HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
			clicked.push({ href: this.href, download: this.download, inDocument: this.isConnected });
		};
		try {
			await sink.save(writer.name);
			await sink.save(writer.name);
		} finally {
			HTMLAnchorElement.prototype.click = original;
		}
		expect(clicked).toHaveLength(2);
		expect(clicked[0]).toMatchObject({ download: 'photogpj.exe', inDocument: true });
		expect(clicked[0]!.href).toMatch(/^blob:/);
		// The same URL is reused while it lives, and still works after the click.
		expect(clicked[1]!.href).toBe(clicked[0]!.href);
		const response = await fetch(clicked[0]!.href);
		expect(await sha256(await response.arrayBuffer())).toBe(await sha256(bytes));
		expect(document.querySelectorAll('a[download]')).toHaveLength(0);
	});

	it('saves all finished files one after another', async () => {
		const sink = await open();
		for (const name of ['one.txt', 'two.txt', 'three.txt']) {
			const writer = await sink.create({ name, size: 1 });
			await writer.write(0, new Uint8Array([1]));
			await writer.close();
		}
		await sink.create({ name: 'unfinished.txt', size: 1 });
		const downloads: string[] = [];
		const original = HTMLAnchorElement.prototype.click;
		HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
			downloads.push(this.download);
		};
		try {
			await sink.saveAll();
		} finally {
			HTMLAnchorElement.prototype.click = original;
		}
		expect(downloads).toEqual(['one.txt', 'two.txt', 'three.txt']);
	});

	it('refuses to save a file that has not finished', async () => {
		const sink = await open();
		const writer = await sink.create({ name: 'partial.bin', size: 2 });
		await writer.write(0, new Uint8Array([1]));
		await expect(sink.save('partial.bin')).rejects.toBeInstanceOf(SinkError);
		await expect(sink.save('nonexistent')).rejects.toBeInstanceOf(SinkError);
	});
});

describe(`the purge in ${server.browser}`, () => {
	it('deletes leftovers and skips folders whose lock is held', async () => {
		// This tab's live session. Opening it purges, so the leftovers come after.
		const live = await open();
		const writer = await live.create({ name: 'mine.txt', size: 1 });
		await writer.write(0, new Uint8Array([1]));
		const all = await storageRoot();
		// A closed tab's session, with a file in it.
		const leftover = await all.getDirectoryHandle('leftover', { create: true });
		await leftover.getFileHandle('f1', { create: true });
		// A stray file directly under justsend/.
		await all.getFileHandle('stray', { create: true });
		// Another tab's session: its lock is held.
		await all.getDirectoryHandle('other-tab', { create: true });
		let releaseOther!: () => void;
		await new Promise<void>((held) => {
			void navigator.locks.request(
				sessionLockName('other-tab'),
				() =>
					new Promise<void>((release) => {
						releaseOther = release;
						held();
					})
			);
		});

		expect(await purgeLeftovers()).toBe(2);
		expect(await entriesOf(all)).toEqual([live.sessionId, 'other-tab'].sort());
		// The live session keeps working.
		await writer.close();
		expect(await sha256(await live.getFile('mine.txt'))).toBe(await sha256(new Uint8Array([1])));

		releaseOther();
		// Released locks are noticed on the next purge.
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(await purgeLeftovers()).toBe(1);
		expect(await entriesOf(all)).toEqual([live.sessionId]);
	});

	it('runs when a new sink opens', async () => {
		const all = await storageRoot();
		await all.getDirectoryHandle('crashed-tab', { create: true });
		const sink = await open();
		expect(await entriesOf(all)).toEqual([sink.sessionId]);
	});

	it('does nothing when nothing was ever stored', async () => {
		expect(await purgeLeftovers()).toBe(0);
	});
});
