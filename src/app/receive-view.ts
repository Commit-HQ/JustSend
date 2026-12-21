// The receive page's view, derived from core's snapshot and the state of the connection. Pure.

import type { FileState, ReceiverPhase, SessionSnapshot } from '../core';
import { sanitizeName } from '../files/names';
import type { FileRow, Problem, ReceivePhase, ReceiveView, StorageKind } from '../ui/view';
import { secondsLeft } from './speed';

/**
 * - idle: no direct connection, and none being made.
 * - connecting: a first connection with this sender is being made.
 * - open: the data channel is up.
 * - reconnecting: a connection that worked dropped, and a new one is being made.
 */
export type Connection = 'idle' | 'connecting' | 'open' | 'reconnecting';

export interface HostBatch {
	/** Numbers the batches of a page, so every row has an id of its own. */
	readonly seq: number;
	readonly snapshot: SessionSnapshot<ReceiverPhase>;
	/** storedNames() of the batch's files, worked out once: the page redraws with every chunk. */
	readonly names: readonly string[];
}

export interface HostSessionState {
	link: string;
	expiresAt: number;
	storage: StorageKind;
	folderName: string | null;
	connection: Connection;
	notice: Problem | null;
	/** Rows of the batches before the current one, as they ended. */
	earlier: readonly FileRow[];
	batch: HostBatch | null;
	/** Ids of the rows the person saved (browser storage). */
	saved: ReadonlySet<string>;
	bytesPerSecond: number | null;
	/** The keep-the-screen-on switch, or null where the browser can't keep the screen on. */
	keepAwake: { on: boolean; refused: boolean } | null;
}

const RUNNING: readonly ReceiverPhase[] = ['collecting', 'checking', 'receiving'];

export function isReceiving(batch: HostBatch | null): boolean {
	return batch !== null && RUNNING.includes(batch.snapshot.phase);
}

/** A file's row state, from its own state and how its batch ended. */
export function rowState(state: FileState, batchPhase: string): FileRow['state'] {
	switch (state) {
		case 'done':
			return 'done';
		case 'active':
			return 'active';
		case 'aborted':
			return batchPhase === 'cancelled' ? 'cancelled' : 'failed';
		case 'waiting':
			// A batch that ended before reaching this file.
			if (batchPhase === 'cancelled') return 'cancelled';
			if (batchPhase === 'failed' || batchPhase === 'refused') return 'failed';
			return 'queued';
	}
}

/** The sanitized names a batch's files will be stored under, until each has the one it was stored under. */
export function storedNames(files: readonly { readonly name: string }[]): string[] {
	return files.map((file) => sanitizeName(file.name));
}

/** The current batch's rows. Names are the sanitized ones the files are (or will be) stored under. */
export function hostBatchRows(
	batch: HostBatch,
	storage: StorageKind,
	saved: ReadonlySet<string>
): FileRow[] {
	return batch.snapshot.files.map((file, index) => {
		const id = `${batch.seq}:${index}`;
		const row: FileRow = {
			id,
			name: file.storedName ?? batch.names[index] ?? sanitizeName(file.name),
			size: file.size,
			confirmed: file.confirmedBytes,
			state: rowState(file.state, batch.snapshot.phase)
		};
		if (storage === 'browser') row.saved = saved.has(id);
		return row;
	});
}

function hostRows(state: HostSessionState, batchRows: readonly FileRow[]): FileRow[] {
	const earlier =
		state.storage === 'browser'
			? state.earlier.map((row) => ({ ...row, saved: state.saved.has(row.id) }))
			: state.earlier;
	return [...earlier, ...batchRows];
}

export function hostPhase(state: Pick<HostSessionState, 'batch' | 'connection'>): ReceivePhase {
	const { batch, connection } = state;
	if (isReceiving(batch)) {
		if (connection === 'open') return 'receiving';
		// Given up on reconnecting: the batch waits in case the sender comes back, but nothing is happening.
		return connection === 'idle' ? 'waiting' : 'reconnecting';
	}
	if (batch) return batch.snapshot.phase === 'done' ? 'received' : 'waiting';
	return connection === 'idle' ? 'waiting' : 'connecting';
}

/** `batchRows`: the current batch's rows, for a caller that has them already. */
export function hostSessionView(
	state: HostSessionState,
	batchRows: readonly FileRow[] = state.batch
		? hostBatchRows(state.batch, state.storage, state.saved)
		: []
): ReceiveView {
	const phase = hostPhase(state);
	const snapshot = state.batch?.snapshot;
	const stats =
		snapshot && isReceiving(state.batch)
			? {
					totalBytes: snapshot.totalBytes,
					confirmedBytes: snapshot.confirmedBytes,
					bytesPerSecond: state.bytesPerSecond,
					secondsLeft: secondsLeft(
						snapshot.totalBytes - snapshot.confirmedBytes,
						state.bytesPerSecond
					)
				}
			: null;
	return {
		screen: 'session',
		link: state.link,
		expiresAt: state.expiresAt,
		storage: state.storage,
		folderName: state.folderName,
		phase,
		files: hostRows(state, batchRows),
		stats,
		notice: state.notice,
		keepAwake: state.keepAwake
	};
}
