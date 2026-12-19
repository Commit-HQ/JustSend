import { beforeEach, describe, expect, it } from 'vitest';
import { server } from 'vitest/browser';
import { SinkError } from '../core/sink';
import { FolderPickError, FolderSink, pickFolderSink } from './folder';
import { CHUNK, chunk, pseudoRandomBytes, sha256, writeAll } from './testing/bytes';

// The folder sink's logic. A real picked folder needs a person, but an OPFS directory has the same
// interface, so it stands in for one. Runs wherever OPFS files have createWritable(); the folder mode
// itself is Chromium-only.

const supported = 'createWritable' in FileSystemFileHandle.prototype;
const PICKED = 'picked-folder';
const MiB = 1024 * 1024;
const at = (minutes: number) => () => new Date(2026, 11, 19, 14, minutes);

let picked: FileSystemDirectoryHandle;

async function entriesOf(folder: FileSystemDirectoryHandle): Promise<string[]> {
	const names: string[] = [];
	for await (const name of folder.keys()) names.push(name);
	return names.sort();
}

async function readFile(folder: FileSystemDirectoryHandle, name: string): Promise<File> {
	return (await folder.getFileHandle(name)).getFile();
}

beforeEach(async () => {
	const root = await navigator.storage.getDirectory();
	await root.removeEntry(PICKED, { recursive: true }).catch(() => {});
	picked = await root.getDirectoryHandle(PICKED, { create: true });
});

describe.runIf(supported)(`the folder sink in ${server.browser}`, () => {
	it('creates the session folder only when the first file arrives', async () => {
		const sink = new FolderSink(picked, at(5));
		expect(sink.kind).toBe('folder');
		expect(await sink.check()).toEqual({ ok: true });
		expect(await entriesOf(picked)).toEqual([]);
		expect(sink.sessionFolderName).toBeNull();

		const writer = await sink.create({ name: 'a.txt', size: 1 });
		expect(sink.sessionFolderName).toBe('JustSend 2026-12-19 14.05');
		expect(await entriesOf(picked)).toEqual(['JustSend 2026-12-19 14.05']);
		await writer.abort();
	});

	it('creates one session folder, even for files created at the same moment', async () => {
		const sink = new FolderSink(picked, at(5));
		const writers = await Promise.all(
			['a', 'b', 'c'].map((name) => sink.create({ name, size: 0 }))
		);
		expect(await entriesOf(picked)).toEqual(['JustSend 2026-12-19 14.05']);
		for (const writer of writers) await writer.close();
	});

	it('numbers the session folder when one of that name exists', async () => {
		await picked.getDirectoryHandle('JustSend 2026-12-19 14.05', { create: true });
		await picked.getFileHandle('JustSend 2026-12-19 14.05 (2)', { create: true });
		const sink = new FolderSink(picked, at(5));
		const writer = await sink.create({ name: 'a.txt', size: 0 });
		await writer.close();
		expect(sink.sessionFolderName).toBe('JustSend 2026-12-19 14.05 (3)');
	});

	it('writes files with sanitized, unique names and the same bytes', async () => {
		const sink = new FolderSink(picked, at(6));
		const bytes = pseudoRandomBytes(2 * MiB + 77, 5);
		const first = await sink.create({ name: 'Report.pdf', size: bytes.length });
		const second = await sink.create({ name: 'report.PDF', size: 3 });
		const third = await sink.create({ name: '.\u202Ehidden:name', size: 0 });
		expect([first.name, second.name, third.name]).toEqual([
			'Report.pdf',
			'report (2).PDF',
			'hidden_name'
		]);
		await writeAll(first, bytes);
		await second.write(0, new Uint8Array([1, 2, 3]));
		for (const writer of [first, second, third]) await writer.close();

		const session = await picked.getDirectoryHandle(sink.sessionFolderName!);
		expect(await entriesOf(session)).toEqual(['Report.pdf', 'hidden_name', 'report (2).PDF']);
		expect(await sha256(await readFile(session, 'Report.pdf'))).toBe(await sha256(bytes));
		expect((await readFile(session, 'hidden_name')).size).toBe(0);
	});

	it('overwrites what a resumed transfer sends again', async () => {
		const sink = new FolderSink(picked, at(7));
		const bytes = pseudoRandomBytes(1 * MiB, 6);
		const writer = await sink.create({ name: 'resumed.bin', size: bytes.length });
		for (let offset = 0; offset < bytes.length; offset += CHUNK) {
			await writer.write(offset, new Uint8Array(CHUNK).fill(0xee));
		}
		// The connection dropped; the transfer resumes from a quarter in, then rewrites the start.
		await writeAll(writer, bytes, bytes.length / 4);
		for (let offset = 0; offset < bytes.length / 4; offset += CHUNK) {
			await writer.write(offset, chunk(bytes, offset, offset + CHUNK));
		}
		await writer.close();
		const session = await picked.getDirectoryHandle(sink.sessionFolderName!);
		expect(await sha256(await readFile(session, 'resumed.bin'))).toBe(await sha256(bytes));
	});

	it('removes an abandoned file and gives its name back', async () => {
		const sink = new FolderSink(picked, at(8));
		const writer = await sink.create({ name: 'big.iso', size: 2 * CHUNK });
		await writer.write(0, new Uint8Array(CHUNK));
		await writer.abort();
		await writer.abort();
		const session = await picked.getDirectoryHandle(sink.sessionFolderName!);
		expect(await entriesOf(session)).toEqual([]);
		await expect(writer.write(CHUNK, new Uint8Array(1))).rejects.toBeInstanceOf(SinkError);
		const again = await sink.create({ name: 'big.iso', size: 0 });
		expect(again.name).toBe('big.iso');
		await again.close();
	});

	it('refuses writes past the announced size and after close', async () => {
		const sink = new FolderSink(picked, at(9));
		const writer = await sink.create({ name: 'small.txt', size: 2 });
		await expect(writer.write(1, new Uint8Array(2))).rejects.toMatchObject({ code: 'io' });
		await writer.write(0, new Uint8Array(2));
		await writer.close();
		await expect(writer.write(0, new Uint8Array(1))).rejects.toBeInstanceOf(SinkError);
	});

	it('says permission-lost when access to the folder was revoked', async () => {
		const revoked = {
			name: PICKED,
			kind: 'directory',
			queryPermission: async () => 'prompt' as PermissionState,
			getDirectoryHandle: () => Promise.reject(new Error('Should not get this far'))
		} as unknown as FileSystemDirectoryHandle;
		const sink = new FolderSink(revoked, at(10));
		expect(await sink.hasPermission()).toBe(false);
		await expect(sink.create({ name: 'a.txt', size: 1 })).rejects.toMatchObject({
			code: 'permission-lost'
		});
	});

	it('adds ".download" to a name the browser refuses', async () => {
		// Stands in for a file type Chrome's Safe Browsing rates dangerous on this platform.
		const refusing = {
			name: PICKED,
			getDirectoryHandle: async (name: string, options?: FileSystemGetDirectoryOptions) => {
				const real = await picked.getDirectoryHandle(name, options);
				return Object.assign(Object.create(real) as FileSystemDirectoryHandle, {
					getFileHandle: (file: string, fileOptions?: FileSystemGetFileOptions) =>
						file.endsWith('.risky')
							? Promise.reject(new TypeError('Name is not allowed.'))
							: real.getFileHandle(file, fileOptions),
					removeEntry: (file: string) => real.removeEntry(file)
				});
			}
		} as unknown as FileSystemDirectoryHandle;
		const sink = new FolderSink(refusing, at(11));
		const writer = await sink.create({ name: 'setup.risky', size: 0 });
		expect(writer.name).toBe('setup.risky.download');
		await writer.close();
	});
});

describe(`the folder picker in ${server.browser}`, () => {
	it('opens without awaiting anything first, and explains a missing click', async () => {
		if (!('showDirectoryPicker' in window)) {
			await expect(pickFolderSink()).rejects.toMatchObject({ code: 'unsupported' });
			return;
		}
		// Outside a click, Chrome refuses at once. That the refusal comes back as needs-click proves the
		// picker was called.
		const error = await pickFolderSink().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(FolderPickError);
		expect((error as FolderPickError).code).toBe('needs-click');
	});

	it('treats a cancelled picker as no folder', async () => {
		const original = Object.getOwnPropertyDescriptor(window, 'showDirectoryPicker');
		let calls = 0;
		Object.defineProperty(window, 'showDirectoryPicker', {
			configurable: true,
			value: () => {
				calls++;
				return Promise.reject(new DOMException('The user aborted a request.', 'AbortError'));
			}
		});
		try {
			const result = pickFolderSink();
			// Called synchronously, within the click that called pickFolderSink.
			expect(calls).toBe(1);
			expect(await result).toBeNull();
		} finally {
			if (original) Object.defineProperty(window, 'showDirectoryPicker', original);
			else delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
		}
	});

	it('passes the id, write access and the Downloads folder to the picker', async () => {
		const original = Object.getOwnPropertyDescriptor(window, 'showDirectoryPicker');
		let options: unknown;
		Object.defineProperty(window, 'showDirectoryPicker', {
			configurable: true,
			value: (given: unknown) => {
				options = given;
				return Promise.resolve(picked);
			}
		});
		try {
			const sink = await pickFolderSink();
			expect(sink).toBeInstanceOf(FolderSink);
			expect(sink!.folder).toBe(picked);
			expect(options).toEqual({ id: 'justsend', mode: 'readwrite', startIn: 'downloads' });
		} finally {
			if (original) Object.defineProperty(window, 'showDirectoryPicker', original);
			else delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
		}
	});
});
