// The sessions under hostile and unlucky transports: tampering fails closed without a single
// unauthenticated byte reaching the sink, and slow storage keeps memory bounded on both sides.
import { describe, expect, it } from 'vitest';
import { CHUNK_BYTES, DATA_HEADER_BYTES, MAX_FRAME_BYTES, TAG_BYTES, WINDOW_BYTES } from './limits';
import { ReceiverSession } from './receiver';
import { SenderSession } from './sender';
import {
	type Intercept,
	MemorySink,
	bytesSource,
	connect,
	corruptFrame,
	dropFrame,
	duplicateFrame,
	extendFrame,
	nextEvent,
	patternBytes,
	patternSource,
	recordEvents,
	settle,
	swapWithNext,
	truncateFrame
} from './testing';

const files = [
	{ name: 'small', data: patternBytes(1, 0, 1000) },
	{ name: 'five-chunks', data: patternBytes(2, 0, 5 * CHUNK_BYTES - 3) },
	{ name: 'empty', data: new Uint8Array(0) }
];
// manifest + 1 + 5 + 1 data frames
const SENDER_FRAMES = 8;

async function runWith(intercept: Intercept) {
	const sink = new MemorySink();
	const sender = new SenderSession();
	const receiver = new ReceiverSession(sink);
	const senderEvents = recordEvents(sender);
	const receiverEvents = recordEvents(receiver);
	const link = await connect(sender, receiver, { intercept });
	sender.start(bytesSource(files));
	// Wait until nothing moves any more: no frames, no writes, no events.
	let last = '';
	for (let still = 0, round = 0; still < 3 && round < 500; round++) {
		await settle(1);
		const now = `${link.stats.delivered['a-to-b'].frames}/${link.stats.delivered['b-to-a'].frames}/${sink.log.length}/${senderEvents.length}/${receiverEvents.length}`;
		still = now === last ? still + 1 : 0;
		last = now;
	}
	return { sink, sender, receiver, senderEvents, receiverEvents };
}

/** Every byte that reached the sink is exactly the sender's byte at that offset. */
function expectOnlyAuthenticBytes(sink: MemorySink): void {
	expect(sink.violations).toEqual([]);
	for (const file of sink.files) {
		const source = files.find((f) => file.name === f.name);
		expect(source, file.name).toBeDefined();
		expect(file.data.subarray(0, file.written)).toEqual(source!.data.subarray(0, file.written));
		if (file.state === 'closed') expect(file.data).toEqual(source!.data);
	}
}

/** Receipts only for files that are really complete in the sink. */
function expectHonestReceipts(run: Awaited<ReturnType<typeof runWith>>): void {
	const completed = run.sink.completed();
	for (const event of run.senderEvents) {
		if (event.type === 'file-done')
			expect(completed.get(files[event.index]!.name)).toEqual(files[event.index]!.data);
		if (event.type === 'batch-done') expect(completed.size).toBe(files.length);
	}
}

const failedFatally = (events: { type: string; fatal?: boolean }[]) =>
	events.some((e) => e.type === 'failed' && e.fatal === true);

describe('a tampered transport', () => {
	it('delivers everything when nothing is tampered with', async () => {
		const run = await runWith((frame) => [frame]);
		expect(run.sender.snapshot().phase).toBe('done');
		expect(run.sink.completed().size).toBe(3);
		expect(run.sink.files).toHaveLength(3);
		expectOnlyAuthenticBytes(run.sink);
	});

	const faults: [string, (n: number) => Intercept][] = [
		['dropped', (n) => dropFrame(n)],
		['duplicated', (n) => duplicateFrame(n)],
		['swapped with the next', (n) => swapWithNext(n)],
		['cut by one byte', (n) => truncateFrame(n, 0)],
		['cut to its header', (n) => truncateFrame(n, DATA_HEADER_BYTES)],
		['cut to 3 bytes', (n) => truncateFrame(n, 3)],
		['extended by a byte', (n) => extendFrame(n, 1)],
		['flipped in its kind', (n) => corruptFrame(n, 0)],
		['flipped in its header', (n) => corruptFrame(n, 4)],
		['flipped in its ciphertext', (n) => corruptFrame(n, DATA_HEADER_BYTES + 2)],
		['flipped in its tag', (n) => corruptFrame(n, -1)]
	];

	for (const [what, fault] of faults) {
		it(`fails closed when a frame from the sender is ${what}`, async () => {
			for (let n = 0; n < SENDER_FRAMES; n++) {
				const label = `frame ${n} ${what}`;
				// "cut by one byte": derive the real length at the moment of sending.
				const intercept: Intercept =
					what === 'cut by one byte'
						? (frame, context) =>
								context.direction === 'a-to-b' && context.index === n
									? [frame.slice(0, frame.length - 1)]
									: [frame]
						: fault(n);
				const run = await runWith(intercept);
				expectOnlyAuthenticBytes(run.sink);
				expectHonestReceipts(run);
				// The manifest (frame 0) and the last chunk have nothing after them that could reveal the loss.
				const lost =
					(n === 0 || n === SENDER_FRAMES - 1) &&
					(what === 'dropped' || what === 'swapped with the next');
				if (lost) {
					// Nobody can notice the gap: it just never completes, and claims nothing.
					expect(run.sender.snapshot().phase, label).not.toBe('done');
					expect(['idle', 'receiving'], label).toContain(run.receiver.snapshot().phase);
				} else {
					expect(failedFatally(run.receiverEvents), label).toBe(true);
					expect(run.receiver.snapshot().phase, label).toBe('failed');
					// The file being received when it failed was removed.
					expect(
						run.sink.files.filter((f) => f.state === 'open'),
						label
					).toEqual([]);
				}
			}
		});
	}

	it('fails closed when a frame from the receiver is tampered with', async () => {
		for (let n = 0; n < 4; n++) {
			for (const offset of [0, 3, 12, -1]) {
				const run = await runWith(corruptFrame(n, offset, 'b-to-a'));
				const label = `receiver frame ${n}, byte ${offset}`;
				expect(failedFatally(run.senderEvents), label).toBe(true);
				expectOnlyAuthenticBytes(run.sink);
				expectHonestReceipts(run);
			}
		}
	});

	it('tells the other side why it stopped', async () => {
		const run = await runWith(corruptFrame(3, -1));
		expect(run.receiverEvents.find((e) => e.type === 'failed')).toEqual({
			type: 'failed',
			code: 'auth-failed',
			fatal: true
		});
		expect(run.senderEvents.find((e) => e.type === 'failed')).toEqual({
			type: 'failed',
			code: 'peer-error',
			fatal: true
		});
	});

	it('refuses to resume a session that failed closed', async () => {
		const run = await runWith(corruptFrame(2, -1));
		await expect(connect(run.sender, run.receiver)).rejects.toMatchObject({
			code: 'invalid-argument'
		});
	});
});

describe('flow control', () => {
	it('keeps unacknowledged bytes within the window, and the receiver within one window, with slow storage', async () => {
		const size = 24 * 1024 * 1024;
		let maxUnacknowledged = 0;
		let maxReceiverBacklog = 0;
		const sender = new SenderSession();
		let stats: { delivered: Record<'a-to-b', { bytes: number }> } | undefined;
		const sink = new MemorySink({
			beforeWrite: async () => {
				if (stats)
					maxReceiverBacklog = Math.max(
						maxReceiverBacklog,
						stats.delivered['a-to-b'].bytes - sink.totalWritten
					);
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
		});
		const receiver = new ReceiverSession(sink);
		const link = await connect(sender, receiver, {
			intercept: (frame) => {
				maxUnacknowledged = Math.max(maxUnacknowledged, sender.snapshot().unacknowledgedBytes);
				return [frame];
			}
		});
		stats = link.stats;
		const source = patternSource([{ name: 'big', size }]);
		const done = nextEvent(sender, 'batch-done');
		sender.start(source);
		expect((await done).type).toBe('batch-done');
		expect(sink.totalWritten).toBe(size);
		// The window is what held the sender back: it filled, and never overflowed.
		expect(maxUnacknowledged).toBeLessThanOrEqual(WINDOW_BYTES);
		expect(maxUnacknowledged).toBeGreaterThan(WINDOW_BYTES / 2);
		// What the receiver holds unwritten is bounded by the window plus frame overhead.
		const overhead = Math.ceil(WINDOW_BYTES / CHUNK_BYTES) * (DATA_HEADER_BYTES + TAG_BYTES);
		expect(maxReceiverBacklog).toBeLessThanOrEqual(WINDOW_BYTES + overhead + CHUNK_BYTES);
		// The sender reads ahead only one block, never the file.
		expect(source.bytesRead).toBe(size);
	});

	it("respects the transport's backpressure", async () => {
		const sender = new SenderSession({ highWaterMark: 512 * 1024 });
		const receiver = new ReceiverSession(new MemorySink());
		const link = await connect(sender, receiver, {
			lowWaterMark: 128 * 1024,
			schedule: (deliver) => setTimeout(deliver, 0)
		});
		const done = nextEvent(sender, 'batch-done');
		sender.start(patternSource([{ name: 'a', size: 8 * 1024 * 1024 }]));
		await done;
		expect(link.stats.maxBuffered['a-to-b']).toBeLessThanOrEqual(512 * 1024 + MAX_FRAME_BYTES);
		expect(link.stats.maxBuffered['a-to-b']).toBeGreaterThan(256 * 1024);
	});

	it('coalesces acks instead of sending one per chunk when frames queue up', async () => {
		const sender = new SenderSession();
		const sink = new MemorySink({
			beforeWrite: () => new Promise((resolve) => setTimeout(resolve, 0))
		});
		const receiver = new ReceiverSession(sink);
		const link = await connect(sender, receiver);
		const done = nextEvent(sender, 'batch-done');
		sender.start(patternSource([{ name: 'a', size: 8 * 1024 * 1024 }]));
		await done;
		const chunks = Math.ceil((8 * 1024 * 1024) / CHUNK_BYTES);
		expect(link.stats.sent['b-to-a'].frames).toBeLessThan(chunks / 4);
	});
});
