// The receiving side of a transfer: verify every chunk, write it, acknowledge it, and send receipts
// (docs/protocol.md §10–12). No byte reaches the sink before its tag verifies.
import { type Bytes, equalBytes, toBase64Url } from './encoding';
import { CoreError, type CoreErrorCode, asCoreError } from './errors';
import {
	type CancelReason,
	type ControlMessage,
	ControlOpener,
	ControlSealer,
	FRAME_CONTROL,
	FRAME_DATA,
	type ManifestEntry,
	decodeControl,
	encodeControl
} from './frames';
import type { SessionKeys } from './handshake';
import { ACK_INTERVAL_BYTES, CHUNK_BYTES, MAX_BATCH_BYTES, MAX_BACKLOG_BYTES } from './limits';
import {
	Emitter,
	type FileProgress,
	type FileState,
	type SessionListener,
	type SessionSnapshot,
	claimKeys
} from './session';
import { type FileWriter, type Sink, SinkError } from './sink';
import { StreamOpener, importFileKey } from './stream';
import type { Transport } from './transport';

export type ReceiverPhase =
	'idle' | 'collecting' | 'checking' | 'receiving' | 'done' | 'refused' | 'cancelled' | 'failed';

interface ReceivedFile {
	entry: ManifestEntry;
	storedName: string | null;
	confirmedBytes: number;
	state: FileState;
}

interface Batch {
	readonly transferId: Bytes;
	readonly fileCount: number;
	readonly files: ReceivedFile[];
	totalBytes: number;
	phase: ReceiverPhase;
	/** The file being received, and how many of its chunks are written. */
	current: number;
	written: number;
	writer: FileWriter | null;
	/** Bytes written since the last ack. */
	unacked: number;
	cancelReason: CancelReason | null;
	error: CoreErrorCode | null;
}

interface Attachment {
	readonly transport: Transport;
	readonly sealer: ControlSealer;
	readonly opener: ControlOpener;
	readonly fileBase: CryptoKey;
	/** Transfer ids announced on this attachment: one id, one manifest, so no file key repeats a nonce. */
	readonly announced: Set<string>;
	/** The STREAM position under this attachment's keys, created on the first chunk it sees. */
	stream: StreamOpener | null;
	controlCount: number;
}

/** What the receiver remembers of finished batches, to answer a late resume. */
type Outcome = { kind: 'done' } | { kind: 'cancel'; reason: CancelReason };
const HISTORY = 16;

/** Writers whose close() resolved: their files are complete and must never be aborted. */
const closedWriters = new WeakSet<FileWriter>();

export class ReceiverSession {
	readonly #emitter = new Emitter();
	readonly #sink: Sink;
	#attachment: Attachment | null = null;
	#generation = 0;
	#batch: Batch | null = null;
	readonly #history = new Map<string, Outcome>();
	#fatal: CoreError | null = null;
	#outbox: Promise<void> = Promise.resolve();
	#inbox: Promise<void> = Promise.resolve();
	/** Frames received and not yet processed. */
	#queued = 0;
	/** Bytes of frames received and not yet fully processed (written), from every attachment. */
	#backlog = 0;
	/** Set once the backlog overflowed: frames still queued are dropped, and the session fails closed. */
	#flooded = false;

	constructor(sink: Sink) {
		this.#sink = sink;
	}

	on(listener: SessionListener): () => void {
		return this.#emitter.on(listener);
	}

	/** Uses a new data channel with keys from a new handshake. The open file stays open across the gap. */
	attach(transport: Transport, keys: SessionKeys): void {
		if (this.#fatal) throw new CoreError('invalid-argument', 'the session failed; start a new one');
		claimKeys(keys, 'host');
		if (this.#attachment) this.#unhook();
		const generation = ++this.#generation;
		const attachment: Attachment = {
			transport,
			sealer: new ControlSealer(keys.controlSend),
			opener: new ControlOpener(keys.controlReceive),
			fileBase: keys.fileBase,
			announced: new Set(),
			stream: null,
			controlCount: 0
		};
		this.#attachment = attachment;
		// A half-received manifest can't be continued on a new attachment: the sender sends it again.
		if (this.#batch?.phase === 'collecting') this.#batch = null;
		transport.listen({
			message: (frame) => this.#receive(frame, attachment),
			drain: () => undefined,
			close: () => {
				if (generation === this.#generation) this.detach();
			}
		});
	}

	/** Stops using the current transport. Frames from it that weren't processed yet are discarded. */
	detach(): void {
		if (!this.#attachment) return;
		this.#unhook();
		this.#emitter.emit({ type: 'detached' });
	}

	/** Cancels the running batch: the file in progress is removed, completed files stay. */
	cancel(): void {
		const batch = this.#batch;
		if (!batch || !isRunning(batch.phase)) return;
		this.#endBatch(batch, 'cancelled', 'cancelled');
		this.#sendControl({ type: 'cancel', transferId: batch.transferId, reason: 'cancelled' });
		this.#emitter.emit({ type: 'cancelled', by: 'local' });
	}

	snapshot(): SessionSnapshot<ReceiverPhase> {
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
				error
			};
		}
		const files: FileProgress[] = batch.files.map((file) => ({
			name: file.entry.name,
			storedName: file.storedName,
			size: file.entry.size,
			confirmedBytes: file.confirmedBytes,
			state: file.state
		}));
		return {
			phase: this.#fatal ? 'failed' : batch.phase,
			attached: this.#attachment !== null,
			transferId: toBase64Url(batch.transferId),
			files,
			totalBytes: batch.totalBytes,
			confirmedBytes: files.reduce((sum, file) => sum + file.confirmedBytes, 0),
			error
		};
	}

	// --- Inbound frames, strictly one at a time. ---

	#receive(frame: Uint8Array, attachment: Attachment): void {
		if (this.#flooded || this.#fatal) return;
		// The host enforces the flow-control window instead of trusting the sender with it (§11). An honest
		// sender never has more than WINDOW_BYTES of plaintext unacknowledged, and the host acks only what
		// it wrote, so what waits here is at most one window plus 30 bytes of framing per chunk. That holds
		// across a reconnection too: frames from a detached transport are already queued when the new
		// one's resume arrives behind them, and the sender sends no data on the new one until resume-from,
		// which the host only answers once everything queued before it was dropped. Twice the window leaves
		// a wide margin; past it the sender is ignoring acks, and holding its frames would only grow this
		// tab's memory until it crashed.
		if (this.#backlog + frame.length > MAX_BACKLOG_BYTES) {
			this.#flooded = true;
			// Behind the step in progress, so the abort never overlaps a write (the sink contract). The
			// frames queued meanwhile see #flooded and are dropped unread.
			this.#inbox = this.#inbox.then(() =>
				this.#fail(new CoreError('limit-exceeded', 'more data than the flow-control window allows'))
			);
			return;
		}
		this.#queued++;
		this.#backlog += frame.length;
		this.#inbox = this.#inbox.then(async () => {
			this.#queued--;
			try {
				await this.#process(frame, attachment);
			} finally {
				this.#backlog -= frame.length;
			}
		});
	}

	async #process(frame: Uint8Array, attachment: Attachment): Promise<void> {
		if (this.#flooded || this.#superseded(attachment) || this.#fatal) return;
		try {
			const bytes =
				frame.buffer instanceof ArrayBuffer
					? (frame as Uint8Array<ArrayBuffer>)
					: new Uint8Array(frame);
			if (bytes[0] === FRAME_CONTROL) {
				const message = decodeControl(await attachment.opener.open(bytes));
				attachment.controlCount++;
				if (this.#superseded(attachment)) return;
				await this.#handleControl(attachment, message);
			} else if (bytes[0] === FRAME_DATA) {
				await this.#handleData(attachment, bytes);
			} else {
				throw new CoreError('bad-frame', 'unknown frame kind');
			}
		} catch (error) {
			if (!this.#superseded(attachment)) await this.#fail(asCoreError(error, 'bad-frame'));
		}
	}

	/**
	 * Frames that arrived before a transport closed are still handled (they are authentic, and a channel
	 * delivers what was sent before it closed), unless a newer attachment has taken over: from then on only
	 * the sender's resume on it counts.
	 */
	#superseded(attachment: Attachment): boolean {
		return this.#attachment !== null && this.#attachment !== attachment;
	}

	async #handleControl(attachment: Attachment, message: ControlMessage): Promise<void> {
		switch (message.type) {
			case 'manifest':
				return this.#handleManifest(attachment, message);
			case 'resume':
				if (attachment.controlCount !== 1)
					throw new CoreError('unexpected-message', 'resume must come first');
				return this.#handleResume(attachment, message.transferId);
			case 'cancel':
				return this.#handleCancel(message.transferId, message.reason);
			default:
				throw new CoreError('unexpected-message', `${message.type} from the sender`);
		}
	}

	async #handleManifest(
		attachment: Attachment,
		message: Extract<ControlMessage, { type: 'manifest' }>
	): Promise<void> {
		let batch = this.#batch;
		const continuing =
			batch?.phase === 'collecting' && equalBytes(batch.transferId, message.transferId);
		if (continuing && batch) {
			if (message.firstIndex !== batch.files.length || message.fileCount !== batch.fileCount) {
				throw new CoreError('unexpected-message', 'manifest part out of order');
			}
		} else {
			if (batch?.phase === 'collecting')
				throw new CoreError('unexpected-message', 'interleaved manifests');
			if (message.firstIndex !== 0)
				throw new CoreError('unexpected-message', 'manifest must start at file 0');
			const id = toBase64Url(message.transferId);
			if (attachment.announced.has(id))
				throw new CoreError('unexpected-message', 'transfer id announced twice');
			attachment.announced.add(id);
			// A new batch while one is incomplete: drop only the file in progress, keep the completed ones.
			if (batch && isRunning(batch.phase)) await this.#endBatch(batch, 'cancelled', 'cancelled');
			batch = {
				transferId: message.transferId,
				fileCount: message.fileCount,
				files: [],
				totalBytes: 0,
				phase: 'collecting',
				current: 0,
				written: 0,
				writer: null,
				unacked: 0,
				cancelReason: null,
				error: null
			};
			this.#batch = batch;
			attachment.stream = null;
		}
		for (const entry of message.entries) {
			batch.totalBytes += entry.size;
			if (batch.totalBytes > MAX_BATCH_BYTES) throw new CoreError('limit-exceeded', 'batch size');
			batch.files.push({ entry, storedName: null, confirmedBytes: 0, state: 'waiting' });
		}
		if (batch.files.length < batch.fileCount) return;

		batch.phase = 'checking';
		this.#emitter.emit({
			type: 'manifest',
			transferId: toBase64Url(batch.transferId),
			files: batch.files.map(({ entry }) => ({ ...entry }))
		});
		let check;
		try {
			check = await this.#sink.check({ fileCount: batch.fileCount, totalBytes: batch.totalBytes });
		} catch (error) {
			return this.#sinkFailed(batch, error);
		}
		if (this.#batch !== batch || batch.phase !== 'checking') return;
		if (check.ok) {
			batch.phase = 'receiving';
			this.#sendOn(attachment, { type: 'ready', transferId: batch.transferId });
		} else {
			batch.phase = 'refused';
			batch.error = 'refused';
			this.#sendOn(attachment, {
				type: 'refuse',
				transferId: batch.transferId,
				reason: 'storage-full',
				available: check.availableBytes
			});
			this.#emitter.emit({ type: 'failed', code: 'refused', fatal: false });
		}
	}

	#handleResume(attachment: Attachment, transferId: Bytes): void {
		const batch = this.#batch;
		if (batch && equalBytes(batch.transferId, transferId)) {
			if (batch.phase === 'receiving') {
				attachment.stream = null;
				this.#sendOn(attachment, {
					type: 'resume-from',
					transferId,
					fileIndex: batch.current,
					chunkIndex: batch.written
				});
				this.#emitter.emit({
					type: 'resumed',
					fileIndex: batch.current,
					chunkIndex: batch.written
				});
				return;
			}
			if (batch.phase === 'done')
				return this.#sendOn(attachment, { type: 'batch-done', transferId });
			if (batch.cancelReason)
				return this.#sendOn(attachment, { type: 'cancel', transferId, reason: batch.cancelReason });
		}
		const outcome = this.#history.get(toBase64Url(transferId));
		if (outcome?.kind === 'done')
			return this.#sendOn(attachment, { type: 'batch-done', transferId });
		if (outcome?.kind === 'cancel')
			return this.#sendOn(attachment, { type: 'cancel', transferId, reason: outcome.reason });
		this.#sendOn(attachment, { type: 'unknown-transfer', transferId });
	}

	async #handleCancel(transferId: Bytes, reason: CancelReason): Promise<void> {
		if (reason === 'protocol') throw new CoreError('peer-error', 'the sender failed closed');
		const batch = this.#batch;
		if (!batch || !equalBytes(batch.transferId, transferId) || !isRunning(batch.phase)) return;
		if (reason === 'cancelled') {
			await this.#endBatch(batch, 'cancelled', 'cancelled');
			this.#emitter.emit({ type: 'cancelled', by: 'peer' });
		} else {
			const code: CoreErrorCode = reason === 'source-error' ? 'source-error' : 'peer-error';
			await this.#endBatch(batch, 'failed', reason, code);
			this.#emitter.emit({ type: 'failed', code, fatal: false });
		}
	}

	async #handleData(attachment: Attachment, frame: Bytes): Promise<void> {
		const batch = this.#batch;
		if (!batch) throw new CoreError('unexpected-message', 'data without a batch');
		// Chunks still in flight after a cancel or a storage failure are dropped unread.
		if (batch.phase === 'cancelled' || batch.phase === 'failed') return;
		if (batch.phase !== 'receiving') throw new CoreError('unexpected-message', 'data before ready');
		const file = batch.files[batch.current];
		if (!file) throw new CoreError('size-exceeded', 'data after the last file');

		let stream = attachment.stream;
		if (!stream || stream.fileIndex !== batch.current) {
			const key = await importFileKey(
				attachment.fileBase,
				batch.transferId,
				batch.current,
				'decrypt'
			);
			stream = new StreamOpener(key, batch.current, file.entry.size, batch.written);
			attachment.stream = stream;
		}
		const { chunkIndex, last, plaintext } = await stream.open(frame);
		const length = plaintext.length;

		try {
			if (!batch.writer) {
				const writer = await this.#sink.create({ name: file.entry.name, size: file.entry.size });
				if (this.#batch !== batch || batch.phase !== 'receiving') {
					// Cancelled while the file was being created: it never gets a byte.
					await writer.abort().catch(() => undefined);
					return;
				}
				batch.writer = writer;
				file.storedName = writer.name;
				file.state = 'active';
			}
			if (length > 0) await batch.writer.write(chunkIndex * CHUNK_BYTES, plaintext);
		} catch (error) {
			return this.#sinkFailed(batch, error);
		}
		if (this.#batch !== batch || batch.phase !== 'receiving') return;
		batch.written++;
		batch.unacked += length;
		file.confirmedBytes += length;

		if (last) {
			const writer = batch.writer;
			try {
				await writer.close();
			} catch (error) {
				return this.#sinkFailed(batch, error);
			}
			closedWriters.add(writer);
			file.state = 'done';
			// Cancelled while closing: the file is complete all the same, and stays.
			if (this.#batch !== batch || batch.phase !== 'receiving') return;
			batch.writer = null;
			const fileIndex = batch.current++;
			batch.written = 0;
			batch.unacked = 0;
			attachment.stream = null;
			this.#sendOn(attachment, { type: 'file-done', transferId: batch.transferId, fileIndex });
			this.#emitter.emit({ type: 'file-done', index: fileIndex });
			this.#emitProgress(batch);
			if (batch.current === batch.fileCount) {
				batch.phase = 'done';
				this.#remember(batch.transferId, { kind: 'done' });
				this.#sendOn(attachment, { type: 'batch-done', transferId: batch.transferId });
				this.#emitter.emit({ type: 'batch-done' });
			}
			return;
		}
		if (batch.unacked >= ACK_INTERVAL_BYTES || this.#queued === 0) {
			batch.unacked = 0;
			this.#sendOn(attachment, {
				type: 'ack',
				transferId: batch.transferId,
				fileIndex: batch.current,
				chunks: batch.written
			});
		}
		this.#emitProgress(batch);
	}

	#emitProgress(batch: Batch): void {
		let confirmed = 0;
		for (const file of batch.files) confirmed += file.confirmedBytes;
		this.#emitter.emit({
			type: 'progress',
			confirmedBytes: confirmed,
			totalBytes: batch.totalBytes
		});
	}

	/** Ends a running batch: aborts the file in progress (completed files stay) and remembers the outcome. */
	async #endBatch(
		batch: Batch,
		phase: 'cancelled' | 'failed',
		reason: CancelReason,
		code: CoreErrorCode = reason === 'cancelled' ? 'cancelled' : 'io'
	): Promise<void> {
		if (!isRunning(batch.phase)) return;
		batch.phase = phase;
		batch.cancelReason = reason;
		batch.error = code;
		this.#remember(batch.transferId, { kind: 'cancel', reason });
		const writer = batch.writer;
		batch.writer = null;
		for (const file of batch.files) if (file.state !== 'done') file.state = 'aborted';
		if (writer) {
			// Queued behind any write or close in progress, so abort never overlaps one (the sink contract),
			// and skipped if that close completed the file.
			const abort = () =>
				closedWriters.has(writer) ? undefined : writer.abort().catch(() => undefined);
			this.#inbox = this.#inbox.then(abort);
		}
	}

	async #sinkFailed(batch: Batch, error: unknown): Promise<void> {
		const code: 'storage-full' | 'permission-lost' | 'io' =
			error instanceof SinkError ? error.code : 'io';
		if (!isRunning(batch.phase)) return;
		await this.#endBatch(batch, 'failed', code, code);
		this.#sendControl({ type: 'cancel', transferId: batch.transferId, reason: code });
		this.#emitter.emit({ type: 'failed', code, fatal: false });
	}

	#remember(transferId: Bytes, outcome: Outcome): void {
		const id = toBase64Url(transferId);
		this.#history.delete(id);
		this.#history.set(id, outcome);
		if (this.#history.size > HISTORY) this.#history.delete(this.#history.keys().next().value!);
	}

	// --- Outbound control messages, in call order. ---

	/**
	 * Sends only if `attachment` is still the current one. After an await the transport may have changed,
	 * and the first message on a new one must answer the sender's resume, not continue the old stream.
	 */
	#sendOn(attachment: Attachment, message: ControlMessage): void {
		if (this.#attachment === attachment) this.#sendControl(message);
	}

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
				try {
					attachment.transport.send(frame);
				} catch {
					if (this.#attachment === attachment) this.detach();
				}
			})
			.catch((error: unknown) => {
				void this.#fail(asCoreError(error, 'bad-message'));
			});
	}

	/** A protocol violation: fail closed, abort the file in progress, close the transport. */
	async #fail(error: CoreError): Promise<void> {
		if (this.#fatal) return;
		this.#fatal = error;
		const attachment = this.#attachment;
		const batch = this.#batch;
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
		if (batch && isRunning(batch.phase)) {
			batch.phase = 'failed';
			batch.error = error.code;
			const writer = batch.writer;
			batch.writer = null;
			for (const file of batch.files) if (file.state !== 'done') file.state = 'aborted';
			// We are inside the inbox step, after any write finished, so aborting now can't overlap one.
			await writer?.abort().catch(() => undefined);
		}
		this.#emitter.emit({ type: 'failed', code: error.code, fatal: true });
	}

	#unhook(): void {
		const attachment = this.#attachment;
		this.#generation++;
		this.#attachment = null;
		attachment?.transport.listen(null);
	}
}

function isRunning(phase: ReceiverPhase): boolean {
	return phase === 'collecting' || phase === 'checking' || phase === 'receiving';
}
