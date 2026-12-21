import { describe, expect, it } from 'vitest';
import type { FileProgress, ReceiverPhase, SessionSnapshot } from '../core';
import { ReceiverSession, SenderSession } from '../core';
import { MemorySink, connect, nextEvent, patternSource, settle } from '../core/testing';
import {
	hostPhase,
	hostSessionView,
	rowState,
	storedNames,
	type Connection,
	type HostBatch,
	type HostSessionState
} from './receive-view';

function file(partial: Partial<FileProgress> & { name: string; size: number }): FileProgress {
	return { storedName: null, confirmedBytes: 0, state: 'waiting', ...partial };
}

function snapshot(phase: ReceiverPhase, files: FileProgress[]): SessionSnapshot<ReceiverPhase> {
	return {
		phase,
		transferId: 'id',
		files,
		totalBytes: files.reduce((sum, f) => sum + f.size, 0),
		confirmedBytes: files.reduce((sum, f) => sum + f.confirmedBytes, 0),
		error: null
	};
}

function state(overrides: Partial<HostSessionState> = {}): HostSessionState {
	return {
		link: 'https://justsend.example/to#v1.x.y',
		expiresAt: 1_000,
		storage: 'folder',
		folderName: 'JustSend 2026-12-19 14.05',
		connection: 'idle',
		notice: null,
		earlier: [],
		batch: null,
		saved: new Set(),
		bytesPerSecond: null,
		keepAwake: null,
		...overrides
	};
}

function batchOf(snapshot: SessionSnapshot<ReceiverPhase>): HostBatch {
	return { seq: 1, snapshot, names: storedNames(snapshot.files) };
}

const receiving = batchOf(
	snapshot('receiving', [
		file({ name: 'a.txt', size: 10, storedName: 'a.txt', confirmedBytes: 10, state: 'done' }),
		file({
			name: 'b:c.txt',
			size: 100,
			storedName: 'b_c.txt',
			confirmedBytes: 40,
			state: 'active'
		}),
		file({ name: 'd\u202Etxt.exe', size: 5 })
	])
);

describe('the receive page’s phase', () => {
	const table: [HostBatch | null, Connection, string][] = [
		[null, 'idle', 'waiting'],
		[null, 'connecting', 'connecting'],
		[null, 'reconnecting', 'connecting'],
		[null, 'open', 'connecting'],
		[receiving, 'open', 'receiving'],
		[receiving, 'reconnecting', 'reconnecting'],
		[receiving, 'connecting', 'reconnecting'],
		// Gave up reconnecting: the batch waits, but nothing happens.
		[receiving, 'idle', 'waiting'],
		[batchOf(snapshot('done', [])), 'open', 'received'],
		[batchOf(snapshot('done', [])), 'connecting', 'received'],
		[batchOf(snapshot('cancelled', [])), 'idle', 'waiting'],
		[batchOf(snapshot('failed', [])), 'open', 'waiting']
	];
	for (const [batch, connection, phase] of table) {
		it(`is ${phase} with ${batch?.snapshot.phase ?? 'no batch'} and ${connection}`, () => {
			expect(hostPhase({ batch, connection })).toBe(phase);
		});
	}
});

describe('the receive page’s rows', () => {
	it('show the stored, sanitized names, and sanitize names not stored yet the same way', () => {
		const view = hostSessionView(state({ batch: receiving, connection: 'open' }));
		if (view.screen !== 'session') throw new Error('not a session');
		expect(view.files.map((row) => [row.id, row.name, row.state, row.confirmed])).toEqual([
			['1:0', 'a.txt', 'done', 10],
			['1:1', 'b_c.txt', 'active', 40],
			['1:2', 'dtxt.exe', 'queued', 0]
		]);
		expect(view.stats).toEqual({
			totalBytes: 115,
			confirmedBytes: 50,
			bytesPerSecond: null,
			secondsLeft: null
		});
	});

	it('keep earlier batches, and say which stored files were saved', () => {
		const earlier = [{ id: '0:0', name: 'old.txt', size: 3, confirmed: 3, state: 'done' as const }];
		const view = hostSessionView(
			state({ storage: 'browser', earlier, batch: receiving, saved: new Set(['0:0']) })
		);
		if (view.screen !== 'session') throw new Error('not a session');
		expect(view.files.map((row) => [row.id, row.saved])).toEqual([
			['0:0', true],
			['1:0', false],
			['1:1', false],
			['1:2', false]
		]);
	});

	it('show what a cancelled or failed batch didn’t deliver', () => {
		expect(rowState('aborted', 'cancelled')).toBe('cancelled');
		expect(rowState('waiting', 'cancelled')).toBe('cancelled');
		expect(rowState('aborted', 'failed')).toBe('failed');
		expect(rowState('waiting', 'refused')).toBe('failed');
		expect(rowState('waiting', 'receiving')).toBe('queued');
		expect(rowState('done', 'failed')).toBe('done');
	});

	it('have no totals between batches', () => {
		const view = hostSessionView(
			state({ batch: batchOf(snapshot('done', [])), connection: 'open' })
		);
		expect(view.screen === 'session' && view.stats).toBeNull();
	});

	it('estimate the time left from the speed', () => {
		const view = hostSessionView(
			state({ batch: receiving, connection: 'open', bytesPerSecond: 13_000 })
		);
		expect(view.screen === 'session' && view.stats?.secondsLeft).toBeCloseTo(65 / 13_000);
	});
});

describe('the receive page from a real transfer', () => {
	it('goes from receiving to received as core reports it', async () => {
		const sink = new MemorySink();
		const sender = new SenderSession();
		const receiver = new ReceiverSession(sink);
		await connect(sender, receiver);
		const done = nextEvent(receiver, 'batch-done');
		sender.start(
			patternSource([
				{ name: 'x/y.bin', size: 200_000 },
				{ name: 'empty', size: 0 }
			])
		);
		await nextEvent(receiver, 'manifest');
		const during = hostPhase({
			batch: batchOf(receiver.snapshot()),
			connection: 'open'
		});
		expect(during).toBe('receiving');
		await done;
		await settle();
		const view = hostSessionView(
			state({ batch: batchOf(receiver.snapshot()), connection: 'open' })
		);
		if (view.screen !== 'session') throw new Error('not a session');
		expect(view.phase).toBe('received');
		expect(view.files.map((row) => [row.name, row.state])).toEqual([
			['x_y.bin', 'done'],
			['empty', 'done']
		]);
	});
});
