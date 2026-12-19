// The sending side of a transfer: manifest, windowed STREAM, receipts and resume (docs/protocol.md §10–12).
import { type Bytes, equalBytes, randomBytes, toBase64Url, utf8 } from './encoding';
import { CoreError, type CoreErrorCode, asCoreError } from './errors';
import {
	type CancelReason,
	type ControlMessage,
	ControlOpener,
	ControlSealer,
	FRAME_CONTROL,
	MANIFEST_HEADER_BYTES,
	type ManifestEntry,
	decodeControl,
	encodeControl,
	manifestEntryBytes
} from './frames';
import type { SessionKeys } from './handshake';
import {
	CHUNK_BYTES,
	MAX_BATCH_BYTES,
	MAX_CONTROL_MESSAGE_BYTES,
	MAX_FILE_BYTES,
	MAX_FILES,
	MAX_NAME_BYTES,
	MAX_TYPE_BYTES,
	TRANSFER_ID_BYTES,
	WINDOW_BYTES,
	chunkCount,
	chunkLength
} from './limits';
import {
	Emitter,
	type FileProgress,
	type SessionListener,
	type SessionSnapshot,
	claimKeys
} from './session';
import { importFileKey, sealChunk } from './stream';
import type { Transport } from './transport';

export interface SourceFile {
	readonly name: string;
	readonly size: number;
	readonly type?: string;
	/** ms since the epoch. */
	readonly lastModified?: number;
}

/** The files to send. The app implements read() with File.slice(). */
export interface Source {
	readonly files: readonly SourceFile[];
	/** Exactly `length` bytes of file `index` from `offset`. Rejecting fails the batch with `source-error`. */
	read(index: number, offset: number, length: number): Promise<Uint8Array>;
}

export type SenderPhase =
	'idle' | 'announcing' | 'sending' | 'finishing' | 'done' | 'refused' | 'cancelled' | 'failed';

export interface SenderOptions {
	/** Pause while the transport holds more than this many bytes. Default 1 MiB. */
	highWaterMark?: number;
	/** Unacknowledged bytes allowed in flight, at most WINDOW_BYTES (the default). */
	windowBytes?: number;
	/** Bytes read from the source at once. Default 16 chunks (about 1 MiB). */
	readBytes?: number;
}

export interface SenderSnapshot extends SessionSnapshot<SenderPhase> {
	/** Plaintext bytes sent and not yet acknowledged. Never more than the window. */
	readonly unacknowledgedBytes: number;
}

interface PreparedFile {
	name: string;
	size: number;
	type: string;
	lastModified: number;
	nameBytes: Bytes;
	typeBytes: Bytes;
	chunks: number;
	/** Bytes of all files before this one. */
	offset: number;
}

interface Batch {
	readonly source: Source;
	readonly transferId: Bytes;
	readonly files: PreparedFile[];
	readonly totalBytes: number;
	phase: SenderPhase;
	/** Next chunk to send. */
	sendFile: number;
	sendChunk: number;
	/** The furthest the receiver could possibly have, across attachments. */
	maxSent: number;
	/** Files with a receipt, and chunks acknowledged in the next one. */
	doneFiles: number;
	ackChunks: number;
	awaitingResume: boolean;
	resumeAnswered: boolean;
	/** A cancel to send once attached again. */
	pendingCancel: boolean;
	error: CoreErrorCode | null;
}

interface Attachment {
	readonly transport: Transport;
	readonly sealer: ControlSealer;
	readonly opener: ControlOpener;
	readonly fileBase: CryptoKey;
	readonly fileKeys: Map<number, Promise<CryptoKey>>;
}

interface ReadBlock {
	file: number;
	firstChunk: number;
	endChunk: number;
	bytes: Uint8Array<ArrayBuffer>;
}

const DEFAULT_HIGH_WATER = 1024 * 1024;

export class SenderSession {
	readonly #emitter = new Emitter();
	readonly #highWater: number;
	readonly #window: number;
	readonly #readBytes: number;
	#attachment: Attachment | null = null;
	#generation = 0;
	#batch: Batch | null = null;
	/** The last batch that was abandoned, whose late messages are ignored rather than fatal. */
	#abandonedId: Bytes | null = null;
	#fatal: CoreError | null = null;
	#outbox: Promise<void> = Promise.resolve();
	#inbox: Promise<void> = Promise.resolve();
	#wakers: (() => void)[] = [];
	#pumping = false;
	#readBlock: ReadBlock | null = null;

	constructor(options: SenderOptions = {}) {
		this.#highWater = options.highWaterMark ?? DEFAULT_HIGH_WATER;
		this.#window = Math.min(options.windowBytes ?? WINDOW_BYTES, WINDOW_BYTES);
		this.#readBytes = Math.max(
			CHUNK_BYTES,
			Math.floor((options.readBytes ?? 16 * CHUNK_BYTES) / CHUNK_BYTES) * CHUNK_BYTES
		);
		if (!(this.#window >= CHUNK_BYTES))
			throw new CoreError('invalid-argument', 'window smaller than a chunk');
	}

	on(listener: SessionListener): () => void {
		return this.#emitter.on(listener);
	}

	/** Uses a new data channel with keys from a new handshake. Resumes the current batch, if any. */
	attach(transport: Transport, keys: SessionKeys): void {
		if (this.#fatal) throw new CoreError('invalid-argument', 'the session failed; start a new one');
		claimKeys(keys, 'sender');
		if (this.#attachment) this.#unhook();
		const generation = ++this.#generation;
		const attachment: Attachment = {
			transport,
			sealer: new ControlSealer(keys.controlSend),
			opener: new ControlOpener(keys.controlReceive),
			fileBase: keys.fileBase,
			fileKeys: new Map()
		};
		this.#attachment = attachment;
		transport.listen({
			message: (frame) => this.#receive(frame, attachment),
			drain: () => this.#wake(),
			close: () => {
				if (generation === this.#generation) this.detach();
			}
		});
		const batch = this.#batch;
		if (batch) {
			if (batch.pendingCancel) {
				batch.pendingCancel = false;
				this.#sendControl({ type: 'cancel', transferId: batch.transferId, reason: 'cancelled' });
			} else if (batch.phase === 'announcing') {
				this.#sendManifest(batch);
			} else if (batch.phase === 'sending' || batch.phase === 'finishing') {
				batch.awaitingResume = true;
				batch.resumeAnswered = false;
				this.#sendControl({ type: 'resume', transferId: batch.transferId });
			}
		}
		this.#wake();
	}

	/** Stops using the current transport (it died, or the app is replacing it). The batch waits for attach(). */
	detach(): void {
		if (!this.#attachment) return;
		this.#unhook();
		this.#emitter.emit({ type: 'detached' });
		this.#wake();
	}

	/** Starts a batch. Throws CoreError `limit-exceeded` if it breaks a limit, `invalid-argument` if one is running. */
	start(source: Source): void {
		if (this.#fatal) throw new CoreError('invalid-argument', 'the session failed');
		const current = this.#batch;
		if (
			current &&
			(current.phase === 'announcing' ||
				current.phase === 'sending' ||
				current.phase === 'finishing')
		) {
			throw new CoreError('invalid-argument', 'a batch is already running; cancel it first');
		}
		if (current) this.#abandonedId = current.transferId;
		const files = prepareFiles(source.files);
		const last = files[files.length - 1]!;
		this.#batch = {
			source,
			transferId: randomBytes(TRANSFER_ID_BYTES),
			files,
			totalBytes: last.offset + last.size,
			phase: 'announcing',
			sendFile: 0,
			sendChunk: 0,
			maxSent: 0,
			doneFiles: 0,
			ackChunks: 0,
			awaitingResume: false,
			resumeAnswered: false,
			pendingCancel: false,
			error: null
		};
		this.#readBlock = null;
		// File keys depend on the transfer id: a new batch needs new ones.
		this.#attachment?.fileKeys.clear();
		if (this.#attachment) this.#sendManifest(this.#batch);
	}

	/** Cancels the running batch. Files the receiver already completed stay delivered. */
	cancel(): void {
		const batch = this.#batch;
		if (!batch || !isRunning(batch.phase)) return;
		batch.phase = 'cancelled';
		batch.error = 'cancelled';
		this.#readBlock = null;
		if (this.#attachment)
			this.#sendControl({ type: 'cancel', transferId: batch.transferId, reason: 'cancelled' });
		else batch.pendingCancel = true;
		this.#emitter.emit({ type: 'cancelled', by: 'local' });
		this.#wake();
	}

	snapshot(): SenderSnapshot {
		const batch = this.#batch;
		const error = this.#fatal?.code ?? batch?.error ?? null;
		if (!batch) {
			return {
				phase: this.#fatal ? 'failed' : 'idle',
				attached: this.#attachment !== null,
				transferId: null,
				files: [],
				totalBytes: 0,
				confirmedBytes: 0,
				error,
				unacknowledgedBytes: 0
			};
		}
		const files: FileProgress[] = batch.files.map((file, index) => {
			const done = index < batch.doneFiles;
			const confirmed = done
				? file.size
				: index === batch.doneFiles
					? Math.min(batch.ackChunks * CHUNK_BYTES, file.size)
					: 0;
			const state: FileProgress['state'] = done
				? 'done'
				: isRunning(batch.phase)
					? index <= batch.sendFile
						? 'active'
						: 'waiting'
					: 'aborted';
			return {
				name: file.name,
				storedName: null,
				size: file.size,
				confirmedBytes: confirmed,
				state
			};
		});
		return {
			phase: this.#fatal ? 'failed' : batch.phase,
			attached: this.#attachment !== null,
			transferId: toBase64Url(batch.transferId),
			files,
			totalBytes: batch.totalBytes,
			confirmedBytes: this.#ackedOffset(batch),
			error,
			unacknowledgedBytes: this.#unacknowledged(batch)
		};
	}

	// --- Sending. ---

	#sendManifest(batch: Batch): void {
		for (const message of manifestParts(batch.transferId, batch.files)) this.#sendControl(message);
	}

	/** Seals and sends control messages strictly in call order, under the attachment they were queued on. */
	#sendControl(message: ControlMessage): void {
		const attachment = this.#attachment;
		if (!attachment) return;
		const generation = this.#generation;
		const plaintext = encodeControl(message);
		this.#outbox = this.#outbox
			.then(async () => {
				if (generation !== this.#generation) return;
				const frame = await attachment.sealer.seal(plaintext);
				if (generation !== this.#generation) return;
				this.#transmit(attachment, frame);
			})
			.catch((error: unknown) => this.#fail(asCoreError(error, 'bad-message')));
	}

	#transmit(attachment: Attachment, frame: Uint8Array<ArrayBuffer>): void {
		try {
			attachment.transport.send(frame);
		} catch {
			if (this.#attachment === attachment) this.detach();
		}
	}

	#ackedOffset(batch: Batch): number {
		const file = batch.files[batch.doneFiles];
		if (!file) return batch.totalBytes;
		return file.offset + Math.min(batch.ackChunks * CHUNK_BYTES, file.size);
	}

	#sentOffset(batch: Batch): number {
		const file = batch.files[batch.sendFile];
		if (!file) return batch.totalBytes;
		return file.offset + Math.min(batch.sendChunk * CHUNK_BYTES, file.size);
	}

	#unacknowledged(batch: Batch): number {
		return Math.max(0, this.#sentOffset(batch) - this.#ackedOffset(batch));
	}

	#wait(): Promise<void> {
		return new Promise((resolve) => this.#wakers.push(resolve));
	}

	#wake(): void {
		const wakers = this.#wakers;
		this.#wakers = [];
		for (const wake of wakers) wake();
	}

	/** The one loop that sends data frames, while the batch is in the sending phase. */
	async #pump(): Promise<void> {
		if (this.#pumping) return;
		this.#pumping = true;
		try {
			for (;;) {
				const batch = this.#batch;
				if (!batch || batch.phase !== 'sending' || this.#fatal) return;
				const attachment = this.#attachment;
				if (!attachment || batch.awaitingResume) {
					await this.#wait();
					continue;
				}
				if (batch.sendFile >= batch.files.length) {
					batch.phase = 'finishing';
					return;
				}
				const fileIndex = batch.sendFile;
				const chunkIndex = batch.sendChunk;
				const file = batch.files[fileIndex]!;
				const length = chunkLength(file.size, chunkIndex);
				if (
					this.#unacknowledged(batch) + length > this.#window ||
					attachment.transport.bufferedAmount > this.#highWater
				) {
					await this.#wait();
					continue;
				}
				const generation = this.#generation;
				let plaintext: Uint8Array<ArrayBuffer>;
				try {
					plaintext = await this.#read(batch, fileIndex, chunkIndex);
				} catch {
					// A read for a batch that was cancelled or replaced meanwhile says nothing about the current
					// one. Going round again lets this loop, the only one, carry on with the new batch: a new
					// batch's pump() returned at once because this one was still running.
					if (this.#batch !== batch || batch.phase !== 'sending') continue;
					this.#failBatch(batch, 'source-error', 'source-error');
					return;
				}
				const key = await this.#fileKey(attachment, batch, fileIndex);
				const last = chunkIndex === file.chunks - 1;
				const frame = await sealChunk(key, fileIndex, chunkIndex, last, plaintext);
				// Anything may have happened while we awaited: only send if the world is as it was.
				if (
					generation !== this.#generation ||
					this.#batch !== batch ||
					batch.phase !== 'sending' ||
					batch.awaitingResume ||
					batch.sendFile !== fileIndex ||
					batch.sendChunk !== chunkIndex
				) {
					continue;
				}
				this.#transmit(attachment, frame);
				if (last) {
					batch.sendFile++;
					batch.sendChunk = 0;
				} else {
					batch.sendChunk++;
				}
				batch.maxSent = Math.max(batch.maxSent, this.#sentOffset(batch));
			}
		} catch (error) {
			this.#fail(asCoreError(error, 'bad-message'));
		} finally {
			this.#pumping = false;
		}
	}

	#fileKey(attachment: Attachment, batch: Batch, fileIndex: number): Promise<CryptoKey> {
		let key = attachment.fileKeys.get(fileIndex);
		if (!key) {
			key = importFileKey(attachment.fileBase, batch.transferId, fileIndex, 'encrypt');
			attachment.fileKeys.set(fileIndex, key);
			attachment.fileKeys.delete(fileIndex - 2);
		}
		return key;
	}

	/** One chunk's plaintext, reading ahead in blocks so the source isn't asked for 64 KiB at a time. */
	async #read(
		batch: Batch,
		fileIndex: number,
		chunkIndex: number
	): Promise<Uint8Array<ArrayBuffer>> {
		const file = batch.files[fileIndex]!;
		const length = chunkLength(file.size, chunkIndex);
		if (length === 0) return new Uint8Array(0);
		let block = this.#readBlock;
		if (
			!block ||
			block.file !== fileIndex ||
			chunkIndex < block.firstChunk ||
			chunkIndex >= block.endChunk
		) {
			this.#readBlock = null;
			const offset = chunkIndex * CHUNK_BYTES;
			const want = Math.min(this.#readBytes, file.size - offset);
			const data = await batch.source.read(fileIndex, offset, want);
			if (data.length !== want) throw new Error('short read');
			const bytes =
				data.buffer instanceof ArrayBuffer
					? (data as Uint8Array<ArrayBuffer>)
					: new Uint8Array(data);
			block = {
				file: fileIndex,
				firstChunk: chunkIndex,
				endChunk: chunkIndex + Math.ceil(want / CHUNK_BYTES),
				bytes
			};
			if (this.#batch === batch) this.#readBlock = block;
		}
		const start = (chunkIndex - block.firstChunk) * CHUNK_BYTES;
		return block.bytes.subarray(start, start + length);
	}

	// --- Receiving control messages. ---

	#receive(frame: Uint8Array, attachment: Attachment): void {
		this.#inbox = this.#inbox.then(async () => {
			if (this.#superseded(attachment) || this.#fatal) return;
			try {
				const bytes =
					frame.buffer instanceof ArrayBuffer
						? (frame as Uint8Array<ArrayBuffer>)
						: new Uint8Array(frame);
				if (bytes[0] !== FRAME_CONTROL)
					throw new CoreError('bad-frame', 'the sender only receives control frames');
				const message = decodeControl(await attachment.opener.open(bytes));
				if (this.#superseded(attachment)) return;
				this.#handle(message);
			} catch (error) {
				if (!this.#superseded(attachment)) this.#fail(asCoreError(error, 'bad-frame'));
			}
		});
	}

	/**
	 * Frames that arrived before a transport closed are still handled (a channel delivers what was sent
	 * before it closed), unless a newer attachment has taken over: its resume decides what happens next.
	 */
	#superseded(attachment: Attachment): boolean {
		return this.#attachment !== null && this.#attachment !== attachment;
	}

	#handle(message: ControlMessage): void {
		const batch = this.#batch;
		if (!batch || !equalBytes(message.transferId, batch.transferId)) {
			if (this.#abandonedId && equalBytes(message.transferId, this.#abandonedId)) return;
			throw new CoreError('unexpected-message', `${message.type} for an unknown batch`);
		}
		if (!isRunning(batch.phase)) {
			// After a cancel or failure, late receipts still tell the person what was delivered.
			if (batch.phase === 'cancelled' && (message.type === 'ack' || message.type === 'file-done')) {
				try {
					this.#applyReceipt(batch, message);
				} catch {
					// Lenient on purpose: the batch is over and these only refine what is shown.
				}
			}
			return;
		}
		switch (message.type) {
			case 'ready':
				if (batch.phase !== 'announcing') throw new CoreError('unexpected-message', 'ready');
				batch.phase = 'sending';
				this.#emitter.emit({ type: 'ready' });
				void this.#pump();
				return;
			case 'refuse':
				if (batch.phase !== 'announcing') throw new CoreError('unexpected-message', 'refuse');
				batch.phase = 'refused';
				batch.error = 'refused';
				this.#emitter.emit({ type: 'refused', availableBytes: message.available });
				return;
			case 'ack':
			case 'file-done':
				if (batch.phase === 'announcing' || batch.awaitingResume) {
					throw new CoreError('unexpected-message', message.type);
				}
				this.#applyReceipt(batch, message);
				return;
			case 'batch-done':
				if (batch.awaitingResume && !batch.resumeAnswered) {
					batch.awaitingResume = false;
					batch.resumeAnswered = true;
					this.#markDone(batch, batch.files.length);
				} else if (batch.phase !== 'finishing' || batch.doneFiles !== batch.files.length) {
					throw new CoreError('unexpected-message', 'batch-done before every file-done');
				}
				batch.phase = 'done';
				this.#emitter.emit({ type: 'batch-done' });
				return;
			case 'resume-from':
				this.#applyResume(batch, message.fileIndex, message.chunkIndex);
				return;
			case 'unknown-transfer':
				if (!batch.awaitingResume || batch.resumeAnswered)
					throw new CoreError('unexpected-message', 'unknown-transfer');
				batch.awaitingResume = false;
				batch.resumeAnswered = true;
				this.#failBatch(batch, 'unknown-transfer', null);
				return;
			case 'cancel':
				this.#peerCancelled(batch, message.reason);
				return;
			case 'manifest':
			case 'resume':
				throw new CoreError('unexpected-message', `${message.type} from the receiver`);
		}
	}

	#applyReceipt(
		batch: Batch,
		message: Extract<ControlMessage, { type: 'ack' | 'file-done' }>
	): void {
		const file = batch.files[message.fileIndex];
		if (!file || message.fileIndex !== batch.doneFiles)
			throw new CoreError('unexpected-message', 'receipt out of order');
		const sentAll = batch.sendFile > message.fileIndex;
		if (message.type === 'ack') {
			const sentChunks = sentAll ? file.chunks : batch.sendChunk;
			if (
				message.chunks < batch.ackChunks ||
				message.chunks >= file.chunks ||
				message.chunks > sentChunks
			) {
				throw new CoreError('unexpected-message', 'ack out of range');
			}
			if (message.chunks === batch.ackChunks) return;
			batch.ackChunks = message.chunks;
		} else {
			if (!sentAll) throw new CoreError('unexpected-message', 'file-done before the file was sent');
			this.#markDone(batch, message.fileIndex + 1);
		}
		this.#emitter.emit({
			type: 'progress',
			confirmedBytes: this.#ackedOffset(batch),
			totalBytes: batch.totalBytes
		});
		this.#wake();
	}

	#markDone(batch: Batch, doneFiles: number): void {
		while (batch.doneFiles < doneFiles) {
			const index = batch.doneFiles++;
			batch.ackChunks = 0;
			this.#emitter.emit({ type: 'file-done', index });
		}
	}

	#applyResume(batch: Batch, fileIndex: number, chunkIndex: number): void {
		if (!batch.awaitingResume || batch.resumeAnswered)
			throw new CoreError('unexpected-message', 'resume-from');
		const file = batch.files[fileIndex];
		const backwards =
			fileIndex < batch.doneFiles ||
			(fileIndex === batch.doneFiles && chunkIndex < batch.ackChunks);
		if (!file || chunkIndex >= file.chunks || backwards)
			throw new CoreError('unexpected-message', 'resume-from out of range');
		if (file.offset + Math.min(chunkIndex * CHUNK_BYTES, file.size) > batch.maxSent) {
			throw new CoreError('unexpected-message', 'resume-from past what was sent');
		}
		batch.resumeAnswered = true;
		batch.awaitingResume = false;
		this.#markDone(batch, fileIndex);
		batch.ackChunks = chunkIndex;
		batch.sendFile = fileIndex;
		batch.sendChunk = chunkIndex;
		batch.phase = 'sending';
		this.#emitter.emit({ type: 'resumed', fileIndex, chunkIndex });
		this.#emitter.emit({
			type: 'progress',
			confirmedBytes: this.#ackedOffset(batch),
			totalBytes: batch.totalBytes
		});
		void this.#pump();
		this.#wake();
	}

	#peerCancelled(batch: Batch, reason: CancelReason): void {
		if (reason === 'protocol') throw new CoreError('peer-error', 'the receiver failed closed');
		if (reason === 'cancelled') {
			batch.phase = 'cancelled';
			batch.error = 'cancelled';
			this.#readBlock = null;
			this.#emitter.emit({ type: 'cancelled', by: 'peer' });
			this.#wake();
			return;
		}
		this.#failBatch(batch, reason === 'source-error' ? 'peer-error' : reason, null);
	}

	/** The batch fails; the session and its connection stay usable for another batch. */
	#failBatch(batch: Batch, code: CoreErrorCode, tell: CancelReason | null): void {
		if (!isRunning(batch.phase)) return;
		batch.phase = 'failed';
		batch.error = code;
		this.#readBlock = null;
		if (tell) this.#sendControl({ type: 'cancel', transferId: batch.transferId, reason: tell });
		this.#emitter.emit({ type: 'failed', code, fatal: false });
		this.#wake();
	}

	/** A protocol violation: fail the whole session closed. */
	#fail(error: CoreError): void {
		if (this.#fatal) return;
		this.#fatal = error;
		const batch = this.#batch;
		const attachment = this.#attachment;
		if (batch && isRunning(batch.phase)) {
			batch.phase = 'failed';
			batch.error = error.code;
		}
		if (attachment) {
			this.#attachment = null;
			attachment.transport.listen(null);
			const generation = this.#generation;
			const tell = batch && error.code !== 'peer-error' ? batch.transferId : null;
			// Best effort, behind any queued control frames so the counters stay in order.
			this.#outbox = this.#outbox
				.then(async () => {
					if (tell === null || generation !== this.#generation) return;
					const plaintext = encodeControl({ type: 'cancel', transferId: tell, reason: 'protocol' });
					attachment.transport.send(await attachment.sealer.seal(plaintext));
				})
				.catch(() => undefined)
				.finally(() => attachment.transport.close());
		}
		this.#emitter.emit({ type: 'failed', code: error.code, fatal: true });
		this.#wake();
	}

	#unhook(): void {
		const attachment = this.#attachment;
		this.#generation++;
		this.#attachment = null;
		attachment?.transport.listen(null);
	}
}

function isRunning(phase: SenderPhase): boolean {
	return phase === 'announcing' || phase === 'sending' || phase === 'finishing';
}

/** Checks the limits (§13) and prepares the manifest entries. Throws CoreError `limit-exceeded`. */
function prepareFiles(files: readonly SourceFile[]): PreparedFile[] {
	if (files.length < 1 || files.length > MAX_FILES)
		throw new CoreError('limit-exceeded', 'between 1 and 1,000 files');
	let offset = 0;
	return files.map((file) => {
		const nameBytes = utf8(file.name);
		const type = file.type ?? '';
		const typeBytes = utf8(type);
		if (nameBytes.length < 1 || nameBytes.length > MAX_NAME_BYTES)
			throw new CoreError('limit-exceeded', 'name length');
		if (typeBytes.length > MAX_TYPE_BYTES) throw new CoreError('limit-exceeded', 'type length');
		if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES) {
			throw new CoreError('limit-exceeded', 'file size');
		}
		const lastModified =
			typeof file.lastModified === 'number' &&
			Number.isSafeInteger(file.lastModified) &&
			file.lastModified > 0
				? file.lastModified
				: 0;
		const prepared: PreparedFile = {
			name: file.name,
			size: file.size,
			type,
			lastModified,
			nameBytes,
			typeBytes,
			chunks: chunkCount(file.size),
			offset
		};
		offset += file.size;
		if (offset > MAX_BATCH_BYTES) throw new CoreError('limit-exceeded', 'batch size');
		return prepared;
	});
}

/** Splits the manifest into parts that each fit one control message, filled greedily. */
function manifestParts(transferId: Bytes, files: readonly PreparedFile[]): ControlMessage[] {
	const parts: ControlMessage[] = [];
	let entries: ManifestEntry[] = [];
	let firstIndex = 0;
	let bytes = MANIFEST_HEADER_BYTES;
	files.forEach((file, index) => {
		const size = manifestEntryBytes({ name: file.nameBytes, type: file.typeBytes });
		if (
			entries.length > 0 &&
			(bytes + size > MAX_CONTROL_MESSAGE_BYTES || entries.length === 0xffff)
		) {
			parts.push({ type: 'manifest', transferId, fileCount: files.length, firstIndex, entries });
			entries = [];
			firstIndex = index;
			bytes = MANIFEST_HEADER_BYTES;
		}
		entries.push({
			size: file.size,
			lastModified: file.lastModified,
			name: file.name,
			type: file.type
		});
		bytes += size;
	});
	parts.push({ type: 'manifest', transferId, fileCount: files.length, firstIndex, entries });
	return parts;
}
