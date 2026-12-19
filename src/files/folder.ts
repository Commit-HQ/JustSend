// The folder sink: files are written straight into a folder the person picked, through the File System
// Access API. Chromium only (Chrome, Edge, Opera); Brave hides the picker unless switched on.
//
// Each session gets its own subfolder, "JustSend 2026-12-19 14.05", created when the first file arrives,
// so a link nobody uses leaves no empty folder behind.
//
// While a file is arriving, Chrome writes into "<name>.crswap" beside an empty "<name>". close() moves
// the data into place in one step, after Chrome's Safe Browsing check (which takes a moment on large
// files), so nobody ever opens a half-written file under its real name. If the tab crashes mid-file,
// the .crswap file and the empty one can stay behind in the folder.

import type { BatchCheck, FileWriter, Sink } from '../core/sink';
import { SinkError } from '../core/sink';
import { isNamed, toSinkError } from './errors';
import { NameRegistry, sessionFolderName } from './names';

// The File System Access parts that TypeScript's DOM library doesn't have yet, all Chromium-only.
type PermissionMode = { mode: 'read' | 'readwrite' };
type PermissionHandle = FileSystemHandle & {
	queryPermission?(descriptor: PermissionMode): Promise<PermissionState>;
	requestPermission?(descriptor: PermissionMode): Promise<PermissionState>;
};
type PickerWindow = Window & {
	showDirectoryPicker?(options: {
		id?: string;
		mode?: 'read' | 'readwrite';
		startIn?: 'desktop' | 'documents' | 'downloads' | 'music' | 'pictures' | 'videos';
	}): Promise<FileSystemDirectoryHandle>;
};

const READ_WRITE: PermissionMode = { mode: 'readwrite' };

/**
 * Why the folder picker didn't give a folder, other than the person cancelling:
 * - needs-click: it wasn't called straight from a click (or the page isn't focused).
 * - denied: the person refused to let JustSend save into the folder.
 * - unsupported: there is no folder picker.
 * - failed: anything else the browser reported.
 */
export type FolderPickErrorCode = 'needs-click' | 'denied' | 'unsupported' | 'failed';

export class FolderPickError extends Error {
	readonly code: FolderPickErrorCode;

	constructor(code: FolderPickErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'FolderPickError';
		this.code = code;
	}
}

/**
 * What the UI can say before the picker opens. Chrome refuses the home folder, the roots of Downloads,
 * Desktop and Documents, and system and app folders. It then explains and reopens the picker by itself,
 * so the page never sees the refusal, only a folder or a cancel.
 */
export const FOLDER_HINT = 'Choose or create a folder inside Downloads, for example JustSend.';

/**
 * Opens the folder picker and resolves with a sink for the chosen folder, or null if the person
 * cancelled. Call it directly in a click handler: the picker is opened synchronously, before anything
 * is awaited, because browsers open it only during the click. Rejects with a FolderPickError otherwise.
 */
export function pickFolderSink(): Promise<FolderSink | null> {
	const picker = (window as PickerWindow).showDirectoryPicker;
	if (!picker) {
		return Promise.reject(new FolderPickError('unsupported', 'This browser has no folder picker'));
	}
	let picking: Promise<FileSystemDirectoryHandle>;
	try {
		picking = picker.call(window, { id: 'justsend', mode: 'readwrite', startIn: 'downloads' });
	} catch (error) {
		return Promise.reject(pickError(error));
	}
	return picking.then(
		(folder) => new FolderSink(folder),
		(error: unknown) => {
			if (isNamed(error, 'AbortError')) return null;
			throw pickError(error);
		}
	);
}

function pickError(error: unknown): FolderPickError {
	const message = error instanceof Error ? error.message : String(error);
	// Chrome says SecurityError when there is no user activation, NotAllowedError when the person refuses
	// write access after picking.
	if (isNamed(error, 'SecurityError'))
		return new FolderPickError('needs-click', message, { cause: error });
	if (isNamed(error, 'NotAllowedError'))
		return new FolderPickError('denied', message, { cause: error });
	return new FolderPickError('failed', message, { cause: error });
}

async function exists(folder: FileSystemDirectoryHandle, name: string): Promise<boolean> {
	try {
		await folder.getDirectoryHandle(name);
		return true;
	} catch (error) {
		if (isNamed(error, 'NotFoundError')) return false;
		// A file with that name is in the way: as good as taken.
		if (isNamed(error, 'TypeMismatchError')) return true;
		throw error;
	}
}

export class FolderSink implements Sink {
	readonly kind = 'folder' as const;
	/** The folder the person picked. Its name is safe to show with textContent. */
	readonly folder: FileSystemDirectoryHandle;

	readonly #now: () => Date;
	readonly #names = new NameRegistry();
	#session: Promise<FileSystemDirectoryHandle> | null = null;
	#sessionName: string | null = null;

	/** Use pickFolderSink(). Tests pass any directory handle, such as one from OPFS. */
	constructor(folder: FileSystemDirectoryHandle, now: () => Date = () => new Date()) {
		this.folder = folder;
		this.#now = now;
	}

	/** The session subfolder's name, once the first file created it. */
	get sessionFolderName(): string | null {
		return this.#sessionName;
	}

	/** A folder can't know the free disk space: a full disk shows up as a write error instead. */
	async check(): Promise<BatchCheck> {
		return { ok: true };
	}

	/** Whether JustSend may still write into the folder, without asking. */
	async hasPermission(): Promise<boolean> {
		const handle = this.folder as PermissionHandle;
		if (!handle.queryPermission) return true;
		return (await handle.queryPermission(READ_WRITE)) === 'granted';
	}

	/**
	 * Asks the person again for access to the folder, after a 'permission-lost' error. Call it from a
	 * click: Chrome asks only during one.
	 */
	async requestPermission(): Promise<boolean> {
		const handle = this.folder as PermissionHandle;
		if (!handle.requestPermission) return true;
		try {
			return (await handle.requestPermission(READ_WRITE)) === 'granted';
		} catch {
			return false;
		}
	}

	async create(file: { name: string; size: number }): Promise<FileWriter> {
		let permitted: boolean;
		try {
			permitted = await this.hasPermission();
		} catch (error) {
			throw toSinkError(error, 'Checking access to the folder');
		}
		if (!permitted) {
			throw new SinkError('permission-lost', `No longer allowed to write into ${this.folder.name}`);
		}
		const session = await this.#sessionFolder();
		let name = this.#names.claim(file.name);
		let handle: FileSystemFileHandle;
		try {
			handle = await session.getFileHandle(name, { create: true });
		} catch (error) {
			if (!(error instanceof TypeError)) {
				this.#names.release(name);
				throw toSinkError(error, `Creating ${name}`);
			}
			// Chrome refuses some names our rules allow: file types Safe Browsing rates dangerous on this
			// platform. Its own downloads add ".download" to those, and so does this.
			this.#names.release(name);
			name = this.#names.claim(`${name}.download`);
			try {
				handle = await session.getFileHandle(name, { create: true });
			} catch (retryError) {
				this.#names.release(name);
				throw toSinkError(retryError, `Creating ${name}`);
			}
		}
		try {
			// Never keepExistingData: the file starts empty, and a resumed transfer overwrites by position.
			const writable = await handle.createWritable();
			return new FolderFileWriter(session, name, file.size, writable, () =>
				this.#names.release(name)
			);
		} catch (error) {
			this.#names.release(name);
			await session.removeEntry(name).catch(() => {});
			throw toSinkError(error, `Opening ${name}`);
		}
	}

	#sessionFolder(): Promise<FileSystemDirectoryHandle> {
		if (this.#session) return this.#session;
		const session = this.#createSessionFolder();
		this.#session = session;
		// If it failed (permission, a full disk), the next file tries again.
		session.catch(() => {
			if (this.#session === session) this.#session = null;
		});
		return session;
	}

	async #createSessionFolder(): Promise<FileSystemDirectoryHandle> {
		const base = sessionFolderName(this.#now());
		try {
			let name = base;
			for (let n = 2; await exists(this.folder, name); n++) name = `${base} (${n})`;
			const folder = await this.folder.getDirectoryHandle(name, { create: true });
			this.#sessionName = name;
			return folder;
		} catch (error) {
			throw toSinkError(error, `Creating a folder in ${this.folder.name}`);
		}
	}
}

class FolderFileWriter implements FileWriter {
	readonly name: string;
	readonly #folder: FileSystemDirectoryHandle;
	readonly #size: number;
	readonly #writable: FileSystemWritableFileStream;
	readonly #release: () => void;
	#state: 'writing' | 'done' | 'gone' = 'writing';

	constructor(
		folder: FileSystemDirectoryHandle,
		name: string,
		size: number,
		writable: FileSystemWritableFileStream,
		release: () => void
	) {
		this.#folder = folder;
		this.name = name;
		this.#size = size;
		this.#writable = writable;
		this.#release = release;
	}

	async write(offset: number, data: Uint8Array): Promise<void> {
		this.#assertWriting();
		if (offset < 0 || offset + data.byteLength > this.#size) {
			throw new SinkError('io', `A write past the announced size of ${this.name}`);
		}
		try {
			// A position before the end overwrites, which is what a resumed transfer needs.
			await this.#writable.write({
				type: 'write',
				position: offset,
				data: data as Uint8Array<ArrayBuffer>
			});
		} catch (error) {
			throw toSinkError(error, `Writing ${this.name}`);
		}
	}

	async close(): Promise<void> {
		this.#assertWriting();
		try {
			await this.#writable.close();
		} catch (error) {
			throw toSinkError(error, `Finishing ${this.name}`);
		}
		this.#state = 'done';
	}

	async abort(): Promise<void> {
		if (this.#state === 'gone') return;
		const wasWriting = this.#state === 'writing';
		this.#state = 'gone';
		// abort() deletes the .crswap data; the empty file Chrome created at the real name stays until removed.
		if (wasWriting) await this.#writable.abort().catch(() => {});
		await this.#folder.removeEntry(this.name).catch(() => {});
		this.#release();
	}

	#assertWriting(): void {
		if (this.#state !== 'writing') {
			throw new SinkError(
				'io',
				`${this.name} is ${this.#state === 'done' ? 'finished' : 'abandoned'}`
			);
		}
	}
}
