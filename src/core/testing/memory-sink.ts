// A Sink that keeps files in memory and checks the session keeps the sink contract (src/core/sink.ts).
import {
	type BatchCheck,
	type BatchInfo,
	type FileWriter,
	type Sink,
	SinkError,
	type SinkErrorCode
} from '../sink';

export interface MemoryFile {
	readonly name: string;
	readonly size: number;
	data: Uint8Array<ArrayBuffer>;
	/** Bytes past which nothing was written yet. */
	written: number;
	state: 'open' | 'closed' | 'aborted';
}

export interface MemorySinkOptions {
	/** Free bytes for check(); omit for unlimited. */
	availableBytes?: number;
	/** Awaited before every write resolves: make the sink slow or pause it. */
	beforeWrite?: (file: MemoryFile, offset: number, length: number) => Promise<void>;
	/** Awaited before create() resolves. */
	beforeCreate?: (name: string) => Promise<void>;
	/** Awaited before close() resolves. */
	beforeClose?: (file: MemoryFile) => Promise<void>;
	/** Rejects one write with this code: the first that would cross `atByte` total bytes written. */
	failWrite?: { code: SinkErrorCode; atByte: number };
}

export class MemorySink implements Sink {
	readonly kind = 'browser';
	readonly files: MemoryFile[] = [];
	/** Every contract breach seen: overlapping calls, writes past the size, use after close. Must stay empty. */
	readonly violations: string[] = [];
	readonly log: string[] = [];
	totalWritten = 0;
	readonly #options: MemorySinkOptions;
	readonly #names = new Set<string>();
	#failWrite: MemorySinkOptions['failWrite'];

	constructor(options: MemorySinkOptions = {}) {
		this.#options = options;
		this.#failWrite = options.failWrite;
	}

	/** Files that completed, by stored name. */
	completed(): Map<string, Uint8Array> {
		return new Map(this.files.filter((f) => f.state === 'closed').map((f) => [f.name, f.data]));
	}

	async check(batch: BatchInfo): Promise<BatchCheck> {
		this.log.push(`check ${batch.fileCount} ${batch.totalBytes}`);
		const available = this.#options.availableBytes;
		if (available !== undefined && batch.totalBytes > available) {
			return { ok: false, reason: 'storage-full', availableBytes: available };
		}
		return { ok: true };
	}

	async create(file: { name: string; size: number }): Promise<FileWriter> {
		await this.#options.beforeCreate?.(file.name);
		// Like a real sink: sanitize lightly and de-duplicate.
		const base = file.name.replace(/[/\\]/g, '_') || 'file';
		let name = base;
		for (let i = 2; this.#names.has(name); i++) name = `${base} (${i})`;
		this.#names.add(name);
		const entry: MemoryFile = {
			name,
			size: file.size,
			data: new Uint8Array(file.size),
			written: 0,
			state: 'open'
		};
		this.files.push(entry);
		this.log.push(`create ${name}`);
		let busy = false;
		const sink = this;
		const enter = (what: string) => {
			if (busy) sink.violations.push(`${name}: ${what} overlapped another call`);
			busy = true;
		};
		return {
			name,
			async write(offset: number, data: Uint8Array): Promise<void> {
				enter('write');
				try {
					if (entry.state !== 'open') sink.violations.push(`${name}: write after ${entry.state}`);
					if (offset < 0 || offset + data.length > entry.size)
						sink.violations.push(`${name}: write past the size`);
					const fail = sink.#failWrite;
					if (fail && sink.totalWritten + data.length > fail.atByte) {
						sink.#failWrite = undefined;
						throw new SinkError(fail.code, 'injected failure');
					}
					await sink.#options.beforeWrite?.(entry, offset, data.length);
					entry.data.set(data, offset);
					entry.written = Math.max(entry.written, offset + data.length);
					sink.totalWritten += data.length;
					sink.log.push(`write ${name} ${offset} ${data.length}`);
				} finally {
					busy = false;
				}
			},
			async close(): Promise<void> {
				enter('close');
				try {
					await sink.#options.beforeClose?.(entry);
					if (entry.state !== 'open') sink.violations.push(`${name}: close after ${entry.state}`);
					if (entry.written !== entry.size) {
						sink.violations.push(`${name}: closed at ${entry.written} of ${entry.size}`);
					}
					entry.state = 'closed';
					sink.log.push(`close ${name}`);
				} finally {
					busy = false;
				}
			},
			async abort(): Promise<void> {
				if (busy) sink.violations.push(`${name}: abort overlapped another call`);
				if (entry.state === 'closed') sink.violations.push(`${name}: abort after close`);
				if (entry.state === 'open') sink.log.push(`abort ${name}`);
				entry.state = entry.state === 'closed' ? 'closed' : 'aborted';
			}
		};
	}
}
