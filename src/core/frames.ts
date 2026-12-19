// Data channel frames and the control messages inside them (docs/protocol.md §7 and §9).
import { type Bytes, counterNonce, fromUtf8, readU64, utf8, viewOf, writeU64 } from './encoding';
import { CoreError } from './errors';
import {
	CONTROL_HEADER_BYTES,
	MAX_CONTROL_MESSAGE_BYTES,
	MAX_FILES,
	MAX_FRAME_BYTES,
	MAX_NAME_BYTES,
	TAG_BYTES,
	TRANSFER_ID_BYTES
} from './limits';

export const FRAME_CONTROL = 0x01;
export const FRAME_DATA = 0x02;

// --- Control messages. ---

export interface ManifestEntry {
	size: number;
	/** Milliseconds since the Unix epoch; 0 means unknown. */
	lastModified: number;
	/** Raw and untrusted. */
	name: string;
	/** Raw and untrusted; may be empty. */
	type: string;
}

export const CANCEL_REASONS = [
	'cancelled',
	'storage-full',
	'permission-lost',
	'io',
	'protocol',
	'source-error'
] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

export type ControlMessage =
	| {
			type: 'manifest';
			transferId: Bytes;
			fileCount: number;
			firstIndex: number;
			entries: ManifestEntry[];
	  }
	| { type: 'ready'; transferId: Bytes }
	| { type: 'refuse'; transferId: Bytes; reason: 'storage-full'; available: number | null }
	| { type: 'ack'; transferId: Bytes; fileIndex: number; chunks: number }
	| { type: 'file-done'; transferId: Bytes; fileIndex: number }
	| { type: 'batch-done'; transferId: Bytes }
	| { type: 'resume'; transferId: Bytes }
	| { type: 'resume-from'; transferId: Bytes; fileIndex: number; chunkIndex: number }
	| { type: 'unknown-transfer'; transferId: Bytes }
	| { type: 'cancel'; transferId: Bytes; reason: CancelReason };

const TYPE_CODES = {
	manifest: 0x01,
	ready: 0x02,
	refuse: 0x03,
	ack: 0x04,
	'file-done': 0x05,
	'batch-done': 0x06,
	resume: 0x07,
	'resume-from': 0x08,
	'unknown-transfer': 0x09,
	cancel: 0x0a
} as const satisfies Record<ControlMessage['type'], number>;

/** Bytes an entry takes in a manifest part, for filling parts greedily. */
export function manifestEntryBytes(entry: { name: Uint8Array; type: Uint8Array }): number {
	return 8 + 8 + 2 + entry.name.length + 1 + entry.type.length;
}

/** Bytes of a manifest part before its entries: type, transfer id, file count, first index, entry count. */
export const MANIFEST_HEADER_BYTES = 1 + TRANSFER_ID_BYTES + 4 + 4 + 2;

const UNKNOWN_AVAILABLE_HI = 0xffffffff;

class Writer {
	readonly bytes: Bytes;
	readonly view: DataView;
	offset = 0;

	constructor(length: number) {
		this.bytes = new Uint8Array(length);
		this.view = new DataView(this.bytes.buffer);
	}

	u8(value: number): this {
		this.view.setUint8(this.offset, value);
		this.offset += 1;
		return this;
	}

	u16(value: number): this {
		this.view.setUint16(this.offset, value);
		this.offset += 2;
		return this;
	}

	u32(value: number): this {
		this.view.setUint32(this.offset, value);
		this.offset += 4;
		return this;
	}

	u64(value: number): this {
		writeU64(this.view, this.offset, value);
		this.offset += 8;
		return this;
	}

	raw(value: Uint8Array): this {
		this.bytes.set(value, this.offset);
		this.offset += value.length;
		return this;
	}
}

export function encodeControl(message: ControlMessage): Bytes {
	const code = TYPE_CODES[message.type];
	const head = 1 + TRANSFER_ID_BYTES;
	switch (message.type) {
		case 'manifest': {
			const encoded = message.entries.map((e) => ({
				...e,
				nameBytes: utf8(e.name),
				typeBytes: utf8(e.type)
			}));
			let length = MANIFEST_HEADER_BYTES;
			for (const e of encoded)
				length += manifestEntryBytes({ name: e.nameBytes, type: e.typeBytes });
			const w = new Writer(length)
				.u8(code)
				.raw(message.transferId)
				.u32(message.fileCount)
				.u32(message.firstIndex)
				.u16(encoded.length);
			for (const e of encoded) {
				w.u64(e.size).u64(e.lastModified).u16(e.nameBytes.length).raw(e.nameBytes);
				w.u8(e.typeBytes.length).raw(e.typeBytes);
			}
			return w.bytes;
		}
		case 'refuse': {
			const w = new Writer(head + 1 + 8).u8(code).raw(message.transferId).u8(1);
			if (message.available === null) w.u32(UNKNOWN_AVAILABLE_HI).u32(UNKNOWN_AVAILABLE_HI);
			else w.u64(message.available);
			return w.bytes;
		}
		case 'ack':
			return new Writer(head + 12)
				.u8(code)
				.raw(message.transferId)
				.u32(message.fileIndex)
				.u64(message.chunks).bytes;
		case 'file-done':
			return new Writer(head + 4).u8(code).raw(message.transferId).u32(message.fileIndex).bytes;
		case 'resume-from':
			return new Writer(head + 12)
				.u8(code)
				.raw(message.transferId)
				.u32(message.fileIndex)
				.u64(message.chunkIndex).bytes;
		case 'cancel':
			return new Writer(head + 1)
				.u8(code)
				.raw(message.transferId)
				.u8(CANCEL_REASONS.indexOf(message.reason)).bytes;
		case 'ready':
		case 'batch-done':
		case 'resume':
		case 'unknown-transfer':
			return new Writer(head).u8(code).raw(message.transferId).bytes;
	}
}

class Reader {
	readonly view: DataView;
	offset = 0;

	constructor(readonly bytes: Bytes) {
		this.view = viewOf(bytes);
	}

	need(length: number): void {
		if (this.offset + length > this.bytes.length)
			throw new CoreError('bad-message', 'truncated control message');
	}

	u8(): number {
		this.need(1);
		return this.view.getUint8(this.offset++);
	}

	u16(): number {
		this.need(2);
		const value = this.view.getUint16(this.offset);
		this.offset += 2;
		return value;
	}

	u32(): number {
		this.need(4);
		const value = this.view.getUint32(this.offset);
		this.offset += 4;
		return value;
	}

	u64(): number {
		this.need(8);
		const value = readU64(this.view, this.offset);
		if (value === null) throw new CoreError('limit-exceeded', 'u64 above 2^53 - 1');
		this.offset += 8;
		return value;
	}

	raw(length: number): Bytes {
		this.need(length);
		const value = this.bytes.slice(this.offset, this.offset + length);
		this.offset += length;
		return value;
	}

	text(length: number): string {
		this.need(length);
		const value = fromUtf8(this.bytes.subarray(this.offset, this.offset + length));
		if (value === null) throw new CoreError('bad-message', 'invalid UTF-8');
		this.offset += length;
		return value;
	}

	end(): void {
		if (this.offset !== this.bytes.length) throw new CoreError('bad-message', 'trailing bytes');
	}
}

/** Parses a control message and checks every per-message limit. Throws CoreError. */
export function decodeControl(bytes: Bytes): ControlMessage {
	const r = new Reader(bytes);
	const code = r.u8();
	const transferId = r.raw(TRANSFER_ID_BYTES);
	let message: ControlMessage;
	switch (code) {
		case TYPE_CODES.manifest: {
			const fileCount = r.u32();
			const firstIndex = r.u32();
			const entryCount = r.u16();
			if (fileCount < 1 || fileCount > MAX_FILES)
				throw new CoreError('limit-exceeded', 'file count');
			if (entryCount < 1 || firstIndex + entryCount > fileCount) {
				throw new CoreError('bad-message', 'manifest part out of range');
			}
			const entries: ManifestEntry[] = [];
			for (let i = 0; i < entryCount; i++) {
				const size = r.u64();
				const lastModified = r.u64();
				const nameLength = r.u16();
				if (nameLength < 1 || nameLength > MAX_NAME_BYTES)
					throw new CoreError('limit-exceeded', 'name length');
				const name = r.text(nameLength);
				const type = r.text(r.u8());
				entries.push({ size, lastModified, name, type });
			}
			message = { type: 'manifest', transferId, fileCount, firstIndex, entries };
			break;
		}
		case TYPE_CODES.ready:
			message = { type: 'ready', transferId };
			break;
		case TYPE_CODES.refuse: {
			const reason = r.u8();
			if (reason !== 1) throw new CoreError('bad-message', 'refuse reason');
			r.need(8);
			const unknown =
				r.view.getUint32(r.offset) === UNKNOWN_AVAILABLE_HI &&
				r.view.getUint32(r.offset + 4) === UNKNOWN_AVAILABLE_HI;
			let available: number | null = null;
			if (unknown) r.offset += 8;
			else available = r.u64();
			message = { type: 'refuse', transferId, reason: 'storage-full', available };
			break;
		}
		case TYPE_CODES.ack:
			message = { type: 'ack', transferId, fileIndex: r.u32(), chunks: r.u64() };
			break;
		case TYPE_CODES['file-done']:
			message = { type: 'file-done', transferId, fileIndex: r.u32() };
			break;
		case TYPE_CODES['batch-done']:
			message = { type: 'batch-done', transferId };
			break;
		case TYPE_CODES.resume:
			message = { type: 'resume', transferId };
			break;
		case TYPE_CODES['resume-from']:
			message = { type: 'resume-from', transferId, fileIndex: r.u32(), chunkIndex: r.u64() };
			break;
		case TYPE_CODES['unknown-transfer']:
			message = { type: 'unknown-transfer', transferId };
			break;
		case TYPE_CODES.cancel: {
			const reason = CANCEL_REASONS[r.u8()] ?? 'protocol';
			message = { type: 'cancel', transferId, reason };
			break;
		}
		default:
			throw new CoreError('bad-message', 'unknown control message type');
	}
	r.end();
	return message;
}

// --- Control frames: one direction's counter and key. ---

/** Seals outgoing control messages under one key with counters 0, 1, 2, … */
export class ControlSealer {
	#counter = 0;

	constructor(readonly key: CryptoKey) {}

	/** Not reentrant on purpose: callers serialize sends, so counters match the order frames go out. */
	async seal(message: Bytes): Promise<Bytes> {
		if (message.length < 1 || message.length > MAX_CONTROL_MESSAGE_BYTES) {
			throw new CoreError('limit-exceeded', 'control message size');
		}
		const counter = this.#counter++;
		const header = new Uint8Array(CONTROL_HEADER_BYTES);
		header[0] = FRAME_CONTROL;
		writeU64(viewOf(header), 1, counter);
		const sealed = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: counterNonce(counter), additionalData: header },
			this.key,
			message
		);
		const frame = new Uint8Array(CONTROL_HEADER_BYTES + sealed.byteLength);
		frame.set(header);
		frame.set(new Uint8Array(sealed), CONTROL_HEADER_BYTES);
		return frame;
	}
}

/** Opens incoming control frames, accepting only the exact next counter. */
export class ControlOpener {
	#counter = 0;

	constructor(readonly key: CryptoKey) {}

	async open(frame: Bytes): Promise<Bytes> {
		if (frame.length > MAX_FRAME_BYTES || frame.length < CONTROL_HEADER_BYTES + TAG_BYTES + 1) {
			throw new CoreError('bad-frame', 'control frame length');
		}
		const counter = readU64(viewOf(frame), 1);
		if (counter === null) throw new CoreError('bad-frame', 'counter out of range');
		if (counter < this.#counter) throw new CoreError('replayed');
		if (counter > this.#counter) throw new CoreError('out-of-order');
		let plain: ArrayBuffer;
		try {
			plain = await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv: counterNonce(counter),
					additionalData: frame.subarray(0, CONTROL_HEADER_BYTES)
				},
				this.key,
				frame.subarray(CONTROL_HEADER_BYTES)
			);
		} catch (error) {
			throw new CoreError('auth-failed', undefined, { cause: error });
		}
		this.#counter++;
		return new Uint8Array(plain);
	}
}
