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
			limitReached: false,
			notAdded: null
		});
	});

	it('says how many files of a pick didn’t fit', () => {
		expect(pickView(picked, 3)).toMatchObject({ notAdded: { count: 3, max: MAX_FILES } });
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

	it('show only the first file not yet done as active, as the host does', () => {
		// Core marks a file active once its first chunk is sent, which can be inside the flow-control window
		// while the file before it still waits for its receipt.
		const three: Picked[] = [...picked, { id: 'f2', name: 'three.bin', size: 2_000 }];
		const ahead = snapshot({
			files: [
				{ name: 'one.pdf', storedName: null, size: 1_000, confirmedBytes: 400, state: 'active' },
				{ name: 'two.jpg', storedName: null, size: 3_000, confirmedBytes: 0, state: 'active' },
				{ name: 'three.bin', storedName: null, size: 2_000, confirmedBytes: 0, state: 'active' }
			]
		});
		expect(sendRows(three, ahead).map((row) => row.state)).toEqual(['active', 'queued', 'queued']);
		const later = snapshot({
			files: [
				{ name: 'one.pdf', storedName: null, size: 1_000, confirmedBytes: 1_000, state: 'done' },
				{ name: 'two.jpg', storedName: null, size: 3_000, confirmedBytes: 0, state: 'active' },
				{ name: 'three.bin', storedName: null, size: 2_000, confirmedBytes: 0, state: 'active' }
			]
		});
		expect(sendRows(three, later).map((row) => row.state)).toEqual(['done', 'active', 'queued']);
	});

	it('keep a stopped batch’s later files cancelled, not queued', () => {
		const stopped = snapshot({
			phase: 'cancelled',
			files: [
				{ name: 'one.pdf', storedName: null, size: 1_000, confirmedBytes: 200, state: 'aborted' },
				{ name: 'two.jpg', storedName: null, size: 3_000, confirmedBytes: 0, state: 'aborted' }
			]
		});
		expect(sendRows(picked, stopped).map((row) => row.state)).toEqual(['cancelled', 'cancelled']);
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
			bytesPerSecond: 250,
			notice: null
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
			bytesPerSecond: 2_500,
			notice: { kind: 'offline' }
		});
		expect(fast.screen === 'transfer' && fast.stats.secondsLeft).toBe(1);
		expect(fast.screen === 'transfer' && fast.notice).toEqual({ kind: 'offline' });
	});
});

describe('the send page from a real transfer', () => {
	it('never shows two files in progress, while core sends ahead into the next one', async () => {
		const sender = new SenderSession();
		const receiver = new ReceiverSession(new MemorySink());
		await connect(sender, receiver);
		// Small files fit the flow-control window together, so core starts each before the last one's receipt.
		const files = [
			{ name: 'a.bin', size: 100_000 },
			{ name: 'b.bin', size: 100_000 },
			{ name: 'c.bin', size: 300_000 }
		];
		const batch: Picked[] = files.map((file, i) => ({ id: `f${i}`, ...file }));
		let coreAhead = false;
		// Collected rather than thrown: the session catches what its listeners throw.
		const wrong: string[] = [];
		const check = () => {
			const snap = sender.snapshot();
			if (snap.files.filter((file) => file.state === 'active').length > 1) coreAhead = true;
			const rows = sendRows(batch, snap);
			const active = rows.flatMap((row, i) => (row.state === 'active' ? [i] : []));
			const firstUndone = rows.findIndex((row) => row.state !== 'done');
			if (active.length > 1 || (active.length === 1 && active[0] !== firstUndone)) {
				wrong.push(`sender: ${rows.map((row) => row.state).join(' ')}`);
			}
			// The host's rows follow the same rule: it writes one file at a time.
			const host = receiver.snapshot().files.map((file) => file.state);
			const hostFirstUndone = host.findIndex((state) => state !== 'done');
			if (host.some((state, i) => state === 'active' && i !== hostFirstUndone)) {
				wrong.push(`host: ${host.join(' ')}`);
			}
		};
		sender.on(check);
		receiver.on(check);
		const done = nextEvent(sender, 'batch-done');
		sender.start(patternSource(files));
		check();
		await done;
		await settle();
		expect(coreAhead).toBe(true);
		expect(wrong).toEqual([]);
	});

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
			bytesPerSecond: null,
			notice: null
		});
		expect(view.screen === 'transfer' && view.phase).toBe('delivered');
		expect(view.screen === 'transfer' && view.files.every((row) => row.state === 'done')).toBe(
			true
		);
	});
});
