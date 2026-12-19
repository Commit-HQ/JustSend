// The browser-storage sink: files go into the origin private file system (OPFS), then the person saves
// them to their downloads. For browsers that can't write into a picked folder: Firefox, Safari, Brave, and
// Chromium without the pickers.
//
// Each session writes under justsend/<sessionId>/ and holds a Web Lock named after it for as long as it
// lives, so the purge in another tab (purge.ts) leaves its files alone. Files are stored under opaque names
// (f1, f2...): the sanitized name is only what the download is called, so no name a sender picks ever
// reaches the storage layer.

import type { BatchCheck, BatchInfo, FileWriter, Sink } from '../core/sink';
import { SinkError } from '../core/sink';
import { sessionLockName, STORAGE_ROOT } from './constants';
import { isNamed, toSinkError } from './errors';
import { NameRegistry } from './names';
import { OpfsWorker } from './opfs-client';
import { purgeLeftovers } from './purge';
import { checkQuota } from './quota';
import { DownloadLinks } from './save';

/** A file that finished arriving and can be saved. */
export interface StoredFile {
	/** The sanitized, de-duplicated name; also what save() takes. */
	readonly name: string;
	/** Size in bytes. */
	readonly size: number;
}

type Entry = {
	name: string;
	/** The file's name in OPFS. */
	stored: string;
	size: number;
	state: 'writing' | 'done' | 'gone';
};

/** Pause between the downloads of saveAll, so browsers don't merge or drop rapid clicks. */
const SAVE_ALL_GAP_MS = 300;

export class BrowserSink implements Sink {
	readonly kind = 'browser' as const;
	/** Random, and the name of this session's folder under justsend/. */
	readonly sessionId: string;

	readonly #folder: FileSystemDirectoryHandle;
	readonly #path: readonly string[];
	readonly #worker: OpfsWorker;
	readonly #releaseLock: () => void;
	readonly #names = new NameRegistry();
	readonly #entries = new Map<string, Entry>();
	readonly #links = new DownloadLinks();
	#counter = 0;
	#disposed = false;

	/** Use openBrowserSink(). */
	constructor(parts: {
		sessionId: string;
		folder: FileSystemDirectoryHandle;
		worker: OpfsWorker;
		releaseLock: () => void;
	}) {
		this.sessionId = parts.sessionId;
		this.#folder = parts.folder;
		this.#path = [STORAGE_ROOT, parts.sessionId];
		this.#worker = parts.worker;
		this.#releaseLock = parts.releaseLock;
	}

	async check(batch: BatchInfo): Promise<BatchCheck> {
		let estimate: StorageEstimate | null = null;
		try {
			estimate = (await navigator.storage.estimate?.()) ?? null;
		} catch {
			// No estimate is no reason to refuse: a full disk still shows up as a write error.
		}
		return checkQuota(batch.totalBytes, estimate);
	}

	async create(file: { name: string; size: number }): Promise<FileWriter> {
		this.#assertLive();
		const name = this.#names.claim(file.name);
		const entry: Entry = { name, stored: `f${++this.#counter}`, size: file.size, state: 'writing' };
		try {
			await this.#worker.request({ op: 'open', path: this.#path, file: entry.stored });
		} catch (error) {
			this.#names.release(name);
			throw toSinkError(error, `Creating ${name}`);
		}
		this.#entries.set(name, entry);
		return new BrowserFileWriter(this, entry);
	}

	/** The files that finished arriving, in the order they were created. */
	files(): StoredFile[] {
		return [...this.#entries.values()]
			.filter((entry) => entry.state === 'done')
			.map(({ name, size }) => ({ name, size }));
	}

	/** The stored file named `name`, backed by the disk, not memory. */
	async getFile(name: string): Promise<File> {
		const entry = this.#done(name);
		const handle = await this.#folder.getFileHandle(entry.stored);
		return handle.getFile();
	}

	/**
	 * Downloads the stored file `name` (a writer's name) into the browser's downloads. Call it from a click:
	 * browsers allow a download without one, but may ask the person first or block a series of them.
	 */
	async save(name: string): Promise<void> {
		const file = await this.getFile(name);
		this.#links.download(this.#done(name).stored, file, name);
	}

	/** Downloads every finished file, one after another. */
	async saveAll(): Promise<void> {
		const files = this.files();
		for (const [index, file] of files.entries()) {
			if (index > 0) await new Promise((resolve) => setTimeout(resolve, SAVE_ALL_GAP_MS));
			await this.save(file.name);
		}
	}

	/** Deletes every file of this session, finished or not. The sink stays usable. */
	async clear(): Promise<void> {
		if (this.#disposed) return;
		this.#links.revokeAll();
		for (const entry of this.#entries.values()) entry.state = 'gone';
		this.#entries.clear();
		this.#names.clear();
		// Open handles would keep their files from being deleted.
		await this.#worker.request({ op: 'release' }).catch(() => {});
		const names: string[] = [];
		for await (const name of this.#folder.keys()) names.push(name);
		await Promise.all(
			names.map((name) => this.#folder.removeEntry(name, { recursive: true }).catch(() => {}))
		);
	}

	/**
	 * Deletes the session's files and folder, stops the Worker and releases the lock. The receive page
	 * never calls it: a new link keeps the same sink, so files not yet saved stay saveable, and what a
	 * closed tab leaves behind is deleted by the next purge.
	 */
	async dispose(): Promise<void> {
		if (this.#disposed) return;
		await this.clear();
		this.#disposed = true;
		this.#links.dispose();
		this.#worker.terminate();
		try {
			const root = await navigator.storage.getDirectory();
			const all = await root.getDirectoryHandle(STORAGE_ROOT);
			await all.removeEntry(this.sessionId, { recursive: true });
		} catch {
			// Already gone, or a startup purge will get it.
		} finally {
			this.#releaseLock();
		}
	}

	#assertLive(): void {
		if (this.#disposed) throw new SinkError('io', 'This browser storage session has ended');
	}

	#done(name: string): Entry {
		const entry = this.#entries.get(name);
		if (!entry || entry.state !== 'done')
			throw new SinkError('io', `No finished file named ${name}`);
		return entry;
	}

	// For BrowserFileWriter, which shares the session's Worker and names.

	/** @internal */
	request(...args: Parameters<OpfsWorker['request']>): Promise<void> {
		return this.#worker.request(...args);
	}

	/** @internal */
	get path(): readonly string[] {
		return this.#path;
	}

	/** @internal */
	forget(entry: Entry): void {
		this.#links.revoke(entry.stored);
		if (this.#entries.get(entry.name) === entry) this.#entries.delete(entry.name);
		this.#names.release(entry.name);
	}
}

class BrowserFileWriter implements FileWriter {
	readonly #sink: BrowserSink;
	readonly #entry: Entry;

	constructor(sink: BrowserSink, entry: Entry) {
		this.#sink = sink;
		this.#entry = entry;
	}

	get name(): string {
		return this.#entry.name;
	}

	async write(offset: number, data: Uint8Array): Promise<void> {
		this.#assertWriting();
		if (offset < 0 || offset + data.byteLength > this.#entry.size) {
			throw new SinkError('io', `A write past the announced size of ${this.name}`);
		}
		const { stored } = this.#entry;
		const message = {
			op: 'write' as const,
			path: this.#sink.path,
			file: stored,
			at: offset,
			offset: data.byteOffset,
			length: data.byteLength
		};
		try {
			try {
				// Hand the buffer over instead of copying it. The contract lets the sink take it.
				await this.#sink.request({ ...message, data: data.buffer as ArrayBuffer }, [data.buffer]);
			} catch (error) {
				// A buffer that can't be transferred (shared, or owned by WebAssembly) is copied instead.
				if (!isNamed(error, 'DataCloneError')) throw error;
				const copy = data.slice();
				await this.#sink.request({ ...message, data: copy.buffer, offset: 0 }, [copy.buffer]);
			}
		} catch (error) {
			throw toSinkError(error, `Writing ${this.name}`);
		}
	}

	async close(): Promise<void> {
		this.#assertWriting();
		try {
			await this.#sink.request({ op: 'close', path: this.#sink.path, file: this.#entry.stored });
		} catch (error) {
			throw toSinkError(error, `Finishing ${this.name}`);
		}
		this.#entry.state = 'done';
	}

	async abort(): Promise<void> {
		if (this.#entry.state === 'gone') return;
		this.#entry.state = 'gone';
		this.#sink.forget(this.#entry);
		// Best effort: if the Worker is gone, so is its handle, and the purge deletes the file later.
		await this.#sink
			.request({ op: 'abort', path: this.#sink.path, file: this.#entry.stored })
			.catch(() => {});
	}

	#assertWriting(): void {
		if (this.#entry.state !== 'writing') {
			throw new SinkError(
				'io',
				`${this.name} is ${this.#entry.state === 'done' ? 'finished' : 'abandoned'}`
			);
		}
	}
}

/** Holds the Web Lock `name` until the returned function is called. */
function holdLock(name: string): Promise<() => void> {
	return new Promise((resolve, reject) => {
		navigator.locks
			.request(name, () => new Promise<void>((release) => resolve(release)))
			.catch(reject);
	});
}

export interface OpenBrowserSinkOptions {
	/**
	 * Ask for persistent storage (default true). It lifts Firefox's limit from about 10 GiB to half the
	 * disk and protects the files from eviction under storage pressure. Firefox asks the person, so open
	 * the sink from the click that creates the link; Chrome and Safari decide silently. Not awaited.
	 */
	persist?: boolean;
}

/**
 * Opens a new browser-storage session: takes its lock, deletes what earlier, closed tabs left behind,
 * creates justsend/<sessionId>/ and starts the storage Worker. Rejects with a SinkError if the browser
 * offers no usable storage (check detectStorage() first).
 */
export async function openBrowserSink(options: OpenBrowserSinkOptions = {}): Promise<BrowserSink> {
	if (options.persist !== false) {
		void navigator.storage.persist?.().catch(() => false);
	}
	const sessionId = crypto.randomUUID();
	// The lock comes first, so a purge running in another tab can't take the folder this creates.
	const releaseLock = await holdLock(sessionLockName(sessionId));
	let worker: OpfsWorker | undefined;
	try {
		await purgeLeftovers();
		const root = await navigator.storage.getDirectory();
		const all = await root.getDirectoryHandle(STORAGE_ROOT, { create: true });
		const folder = await all.getDirectoryHandle(sessionId, { create: true });
		worker = new OpfsWorker();
		// Proves the Worker started under the CSP and can open sync access handles, before any sender waits.
		await worker.request({ op: 'probe', path: [STORAGE_ROOT, sessionId] });
		return new BrowserSink({ sessionId, folder, worker, releaseLock });
	} catch (error) {
		worker?.terminate();
		releaseLock();
		throw toSinkError(error, 'Opening browser storage');
	}
}
