/**
 * Where a receiving browser puts incoming files.
 *
 * This is the contract between the receiving session in src/core (which calls it) and
 * src/files (which implements it: a folder the person picked, or the browser's private
 * storage). It is deliberately small. Change it only together with both sides.
 */

/** Which kind of place a sink writes to. */
export type SinkKind = 'folder' | 'browser';

export type SinkErrorCode =
	/** Not enough room in the browser's storage, or the disk is full. */
	| 'storage-full'
	/** The person revoked access to the folder, or the browser no longer allows writing. */
	| 'permission-lost'
	/** Anything else the storage layer reported. */
	| 'io';

/** The only error type a sink rejects with, so the session can tell the person what happened. */
export class SinkError extends Error {
	readonly code: SinkErrorCode;

	constructor(code: SinkErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'SinkError';
		this.code = code;
	}
}

export interface BatchInfo {
	/** Number of files in the batch. */
	fileCount: number;
	/** Sum of the files' sizes in bytes. */
	totalBytes: number;
}

export type BatchCheck =
	{ ok: true } | { ok: false; reason: 'storage-full'; availableBytes: number | null };

export interface Sink {
	readonly kind: SinkKind;

	/**
	 * Check a batch before any byte of it arrives. Browser storage compares it with the free
	 * quota. A folder can't know the free disk space, so it always says ok and reports a full
	 * disk later as a write error.
	 */
	check(batch: BatchInfo): Promise<BatchCheck>;

	/**
	 * Create a new, empty file for an incoming one.
	 *
	 * `name` is exactly what the sender sent, so it is untrusted. The sink sanitizes it and
	 * de-duplicates it against the files already in this session, and the writer reports the
	 * name it actually used. `size` is the announced size in bytes; the session never writes
	 * past it.
	 */
	create(file: { name: string; size: number }): Promise<FileWriter>;
}

export interface FileWriter {
	/** The sanitized, de-duplicated name the file is stored under. Display it with textContent only. */
	readonly name: string;

	/**
	 * Write bytes at a byte offset.
	 *
	 * Resolves once the bytes are handed to the browser's storage. That moment is what the
	 * receiver acknowledges to the sender, so it must not resolve earlier.
	 *
	 * Calls are made one at a time, in order. They never overlap, except that a resumed
	 * transfer re-sends from an earlier offset and those bytes must overwrite what is there.
	 *
	 * The sink may take ownership of `data`'s buffer (for example by transferring it to a
	 * worker). The caller must not read or reuse `data` after the call.
	 */
	write(offset: number, data: Uint8Array): Promise<void>;

	/** Finish the file. Once this resolves the file is complete and in its final place. */
	close(): Promise<void>;

	/** Give up on the file and remove what was written. Safe to call twice, and after errors. */
	abort(): Promise<void>;
}
