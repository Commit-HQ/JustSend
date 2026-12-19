// The send page's view, derived from the picked files, core's snapshot and the connection. Pure.

import { MAX_FILES, type SenderPhase, type SenderSnapshot } from '../core';
import type { FileRow, Problem, SendPhase, SendView, TransferStats } from '../ui/view';
import type { Connection } from './receive-view';
import { rowState } from './receive-view';
import { secondsLeft } from './speed';

/** A file the person picked, with the id its row keeps for the page's life. */
export interface Picked {
	readonly id: string;
	readonly name: string;
	readonly size: number;
}

export interface TransferState {
	/** The files of the current batch, in manifest order. */
	batch: readonly Picked[];
	snapshot: SenderSnapshot | null;
	connection: Connection;
	/** The host's socket is in the room. */
	hostPresent: boolean;
	bytesPerSecond: number | null;
	/** Something the person should know while the transfer goes on, such as being offline. */
	notice: Problem | null;
}

const RUNNING: readonly SenderPhase[] = ['announcing', 'sending', 'finishing'];

export function isSending(snapshot: SenderSnapshot | null): boolean {
	return snapshot !== null && RUNNING.includes(snapshot.phase);
}

/** `notAdded`: how many files of the last pick didn't fit in the transfer. */
export function pickView(picked: readonly Picked[], notAdded = 0): SendView {
	return {
		screen: 'pick',
		files: picked.map((file) => ({
			id: file.id,
			name: file.name,
			size: file.size,
			confirmed: 0,
			state: 'queued'
		})),
		totalBytes: picked.reduce((sum, file) => sum + file.size, 0),
		limitReached: picked.length >= MAX_FILES,
		notAdded: notAdded > 0 ? { count: notAdded, max: MAX_FILES } : null
	};
}

/**
 * Rows for the batch: `done` only on the file's receipt, which is all core's `done` state means.
 *
 * Core calls a file `active` as soon as its first chunk goes out, which can be while the file before it is
 * still unacknowledged inside the flow-control window. Only the first file not yet done is shown active,
 * as the host shows it (it writes one file at a time); the ones after it stay queued until then.
 */
export function sendRows(batch: readonly Picked[], snapshot: SenderSnapshot | null): FileRow[] {
	const files = snapshot?.files ?? [];
	const current = files.findIndex((progress) => progress.state !== 'done');
	return batch.map((file, index) => {
		const progress = files[index];
		let state: FileRow['state'] =
			progress && snapshot ? rowState(progress.state, snapshot.phase) : 'queued';
		if (state === 'active' && index !== current) state = 'queued';
		return {
			id: file.id,
			name: file.name,
			size: file.size,
			confirmed: progress?.confirmedBytes ?? 0,
			state
		};
	});
}

export function sendPhase(
	state: Pick<TransferState, 'snapshot' | 'connection' | 'hostPresent'>
): SendPhase {
	// Delivered only on the batch-done receipt.
	if (state.snapshot?.phase === 'done') return 'delivered';
	if (state.connection === 'open') return 'sending';
	if (state.connection === 'reconnecting') return 'reconnecting';
	if (!state.hostPresent) return 'waiting-for-recipient';
	return 'connecting';
}

export function transferView(state: TransferState): SendView {
	const totalBytes =
		state.snapshot?.totalBytes ?? state.batch.reduce((sum, file) => sum + file.size, 0);
	const confirmedBytes = state.snapshot?.confirmedBytes ?? 0;
	const stats: TransferStats = {
		totalBytes,
		confirmedBytes,
		bytesPerSecond: state.bytesPerSecond,
		secondsLeft: secondsLeft(totalBytes - confirmedBytes, state.bytesPerSecond)
	};
	return {
		screen: 'transfer',
		phase: sendPhase(state),
		files: sendRows(state.batch, state.snapshot),
		stats,
		notice: state.notice
	};
}

export function problemView(
	problem: Problem,
	canRetry: boolean,
	batch: readonly Picked[],
	snapshot: SenderSnapshot | null
): SendView {
	return { screen: 'problem', problem, canRetry, files: sendRows(batch, snapshot) };
}
