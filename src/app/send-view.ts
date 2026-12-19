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
}

const RUNNING: readonly SenderPhase[] = ['announcing', 'sending', 'finishing'];

export function isSending(snapshot: SenderSnapshot | null): boolean {
	return snapshot !== null && RUNNING.includes(snapshot.phase);
}

export function pickView(picked: readonly Picked[]): SendView {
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
		limitReached: picked.length >= MAX_FILES
	};
}

/** Rows for the batch: `done` only on the file's receipt, which is all core's `done` state means. */
export function sendRows(batch: readonly Picked[], snapshot: SenderSnapshot | null): FileRow[] {
	return batch.map((file, index) => {
		const progress = snapshot?.files[index];
		return {
			id: file.id,
			name: file.name,
			size: file.size,
			confirmed: progress?.confirmedBytes ?? 0,
			state: progress && snapshot ? rowState(progress.state, snapshot.phase) : 'queued'
		};
	});
}

export function sendPhase(state: Omit<TransferState, 'batch' | 'bytesPerSecond'>): SendPhase {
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
		stats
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
