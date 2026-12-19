import { describe, expect, it } from 'vitest';
import { MAX_FILES, ReceiverSession, SenderSession, type SenderSnapshot } from '../core';
import { MemorySink, connect, nextEvent, patternSource, settle } from '../core/testing';
import type { Connection } from './receive-view';
import { pickView, problemView, sendPhase, sendRows, transferView, type Picked } from './send-view';

const picked: Picked[] = [
	{ id: 'f0', name: 'one.pdf', size: 1_000 },
	{ id: 'f1', name: 'two.jpg', size: 3_000 }
];

function snapshot(overrides: Partial<SenderSnapshot>): SenderSnapshot {
	return {
		phase: 'sending',
		attached: true,
		transferId: 'id',
		files: [
			{ name: 'one.pdf', storedName: null, size: 1_000, confirmedBytes: 1_000, state: 'done' },
			{ name: 'two.jpg', storedName: null, size: 3_000, confirmedBytes: 500, state: 'active' }
		],
		totalBytes: 4_000,
		confirmedBytes: 1_500,
		error: null,
		unacknowledgedBytes: 0,
		...overrides
	};
}

describe('the pick screen', () => {
	it('lists the picked files and their total', () => {
		const view = pickView(picked);
		expect(view).toEqual({
			screen: 'pick',
			files: [
				{ id: 'f0', name: 'one.pdf', size: 1_000, confirmed: 0, state: 'queued' },
				{ id: 'f1', name: 'two.jpg', size: 3_000, confirmed: 0, state: 'queued' }
			],
			totalBytes: 4_000,
			limitReached: false
		});
	});

	it('stops adding at the protocol’s limit', () => {
		const many = Array.from({ length: MAX_FILES }, (_, i) => ({
			id: `f${i}`,
			name: `${i}`,
			size: 1
		}));
		expect(pickView(many).screen === 'pick' && pickView(many)).toMatchObject({
			limitReached: true
		});
	});
});

describe('the send page’s phase', () => {
	const table: [SenderSnapshot | null, Connection, boolean, string][] = [
		[null, 'idle', true, 'connecting'],
		[null, 'idle', false, 'waiting-for-recipient'],
		[snapshot({ phase: 'announcing' }), 'connecting', true, 'connecting'],
		[snapshot({ phase: 'announcing' }), 'connecting', false, 'waiting-for-recipient'],
		[snapshot({}), 'open', true, 'sending'],
		[snapshot({}), 'reconnecting', true, 'reconnecting'],
		[snapshot({}), 'reconnecting', false, 'reconnecting'],
		// Delivered only on the batch-done receipt, never before.
		[snapshot({ phase: 'finishing' }), 'open', true, 'sending'],
		[snapshot({ phase: 'done' }), 'open', true, 'delivered'],
		[snapshot({ phase: 'done' }), 'idle', false, 'delivered']
	];
	for (const [snap, connection, hostPresent, phase] of table) {
		it(`is ${phase} with ${snap?.phase ?? 'nothing'}, ${connection}, host ${hostPresent ? 'here' : 'away'}`, () => {
			expect(sendPhase({ snapshot: snap, connection, hostPresent })).toBe(phase);
		});
	}
});

describe('the send page’s rows', () => {
	it('are done only with their receipt', () => {
		expect(sendRows(picked, snapshot({})).map((row) => [row.id, row.state, row.confirmed])).toEqual(
			[
				['f0', 'done', 1_000],
				['f1', 'active', 500]
			]
		);
	});

	it('are queued before the batch starts', () => {
		expect(sendRows(picked, null).map((row) => row.state)).toEqual(['queued', 'queued']);
	});

	it('show what a stopped batch didn’t deliver', () => {
		const stopped = snapshot({
			phase: 'cancelled',
			files: [
				{ name: 'one.pdf', storedName: null, size: 1_000, confirmedBytes: 1_000, state: 'done' },
				{ name: 'two.jpg', storedName: null, size: 3_000, confirmedBytes: 500, state: 'aborted' }
			]
		});
		const view = problemView({ kind: 'stopped', by: 'you' }, false, picked, stopped);
		expect(view.screen === 'problem' && view.files.map((row) => row.state)).toEqual([
			'done',
			'cancelled'
		]);
	});

	it('carry the totals, the speed and the time left', () => {
		const view = transferView({
			batch: picked,
			snapshot: snapshot({}),
			connection: 'open',
			hostPresent: true,
			bytesPerSecond: 250
		});
		expect(view.screen === 'transfer' && view.stats).toEqual({
			totalBytes: 4_000,
			confirmedBytes: 1_500,
			bytesPerSecond: 250,
			secondsLeft: null
		});
		const fast = transferView({
			batch: picked,
			snapshot: snapshot({}),
			connection: 'open',
			hostPresent: true,
			bytesPerSecond: 2_500
		});
		expect(fast.screen === 'transfer' && fast.stats.secondsLeft).toBe(1);
	});
});

describe('the send page from a real transfer', () => {
	it('says Delivered once the batch-done receipt arrives, with every row done', async () => {
		const sender = new SenderSession();
		const receiver = new ReceiverSession(new MemorySink());
		await connect(sender, receiver);
		const files = [
			{ name: 'a.bin', size: 150_000 },
			{ name: 'b.bin', size: 0 }
		];
		const batch: Picked[] = files.map((file, i) => ({ id: `f${i}`, ...file }));
		const done = nextEvent(sender, 'batch-done');
		sender.start(patternSource(files));
		expect(sendPhase({ snapshot: sender.snapshot(), connection: 'open', hostPresent: true })).toBe(
			'sending'
		);
		await done;
		await settle();
		const view = transferView({
			batch,
			snapshot: sender.snapshot(),
			connection: 'open',
			hostPresent: true,
			bytesPerSecond: null
		});
		expect(view.screen === 'transfer' && view.phase).toBe('delivered');
		expect(view.screen === 'transfer' && view.files.every((row) => row.state === 'done')).toBe(
			true
		);
	});
});
