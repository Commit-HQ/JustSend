// What the sender and receiver sessions share: events, progress, and the one-use rule for keys.
import type { CoreErrorCode } from './errors';
import { CoreError } from './errors';
import type { Role, SessionKeys } from './handshake';

export type FileState = 'waiting' | 'active' | 'done' | 'aborted';

export interface FileProgress {
	/** The raw name the sender announced. Untrusted: display it with textContent only. */
	readonly name: string;
	/** On the receiver, the sanitized name the sink stored the file under, once it exists. */
	readonly storedName: string | null;
	readonly size: number;
	/** Sender: bytes the receiver acknowledged. Receiver: bytes written to the sink. */
	readonly confirmedBytes: number;
	readonly state: FileState;
}

export interface SessionSnapshot<Phase extends string> {
	readonly phase: Phase;
	readonly attached: boolean;
	/** base64url, or null before the first batch. */
	readonly transferId: string | null;
	readonly files: readonly FileProgress[];
	readonly totalBytes: number;
	readonly confirmedBytes: number;
	/** Why the batch or session failed, if it did. */
	readonly error: CoreErrorCode | null;
}

export interface AnnouncedFile {
	readonly name: string;
	readonly size: number;
	readonly type: string;
	/** ms since the epoch, or 0 if unknown. */
	readonly lastModified: number;
}

export type SessionEvent =
	/** Receiver: a complete manifest arrived. */
	| { type: 'manifest'; transferId: string; files: readonly AnnouncedFile[] }
	/** Sender: the receiver accepted the batch. */
	| { type: 'ready' }
	/** Sender: the receiver's storage can't hold the batch. */
	| { type: 'refused'; availableBytes: number | null }
	/** Confirmed bytes changed. */
	| { type: 'progress'; confirmedBytes: number; totalBytes: number }
	/** A file is complete in the receiver's storage. On the sender this is the "Delivered" receipt. */
	| { type: 'file-done'; index: number }
	/** Every file of the batch is complete. */
	| { type: 'batch-done' }
	| { type: 'cancelled'; by: 'local' | 'peer' }
	/** `fatal`: the whole session failed closed and can't be resumed. Otherwise only the batch failed. */
	| { type: 'failed'; code: CoreErrorCode; fatal: boolean }
	/** The transport went away. Run a new handshake and attach again to resume. */
	| { type: 'detached' }
	/** A new attachment picked the batch up at this point. */
	| { type: 'resumed'; fileIndex: number; chunkIndex: number };

export type SessionListener = (event: SessionEvent) => void;

export class Emitter {
	readonly #listeners = new Set<SessionListener>();

	on(listener: SessionListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: SessionEvent): void {
		for (const listener of [...this.#listeners]) {
			try {
				listener(event);
			} catch (error) {
				// A listener's bug mustn't corrupt the session's state; surface it without unwinding us.
				queueMicrotask(() => {
					throw error;
				});
			}
		}
	}
}

const usedKeys = new WeakSet<SessionKeys>();

/** Every attachment needs keys from a fresh handshake: reusing them would reuse AES-GCM nonces. */
export function claimKeys(keys: SessionKeys, role: Role): void {
	if (keys.role !== role)
		throw new CoreError('invalid-argument', `these keys are for the ${keys.role}`);
	if (usedKeys.has(keys))
		throw new CoreError('keys-reused', 'run a new handshake for every attachment');
	usedKeys.add(keys);
}
