import { describe, expect, it } from 'vitest';
import { CHUNK_BYTES } from './limits';
import { ReceiverSession } from './receiver';
import { SenderSession, type Source } from './sender';
import {
	MemorySink,
	bytesSource,
	connect,
	nextEvent,
	patternBytes,
	patternSource,
	randomInt,
	recordEvents,
	seededRandom,
	settle
} from './testing';

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	return Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
}

async function sourceHashes(source: Source): Promise<string[]> {
	return Promise.all(
		source.files.map(async (f, i) =>
			sha256((await source.read(i, 0, f.size)) as Uint8Array<ArrayBuffer>)
		)
	);
}

/**
 * Runs a batch through connections that each die after a planned number of frames, reconnecting with a
 * fresh handshake every time, until the sender has its batch-done receipt.
 */
async function transferThroughDisconnects(source: Source, plan: number[], sink = new MemorySink()) {
	const sender = new SenderSession();
	const receiver = new ReceiverSession(sink);
	const senderEvents = recordEvents(sender);
	const receiverEvents = recordEvents(receiver);
	let connections = 0;
	const reconnect = () => {
		connections++;
		const after = plan.shift();
		return connect(sender, receiver, after === undefined ? {} : { disconnectAfter: after });
	};
	await reconnect();
	const done = nextEvent(sender, 'batch-done');
	sender.start(source);
	for (;;) {
		const detached = nextEvent(sender, 'detached');
		const outcome = await Promise.race([done, detached]);
		if (outcome.type === 'failed') throw new Error(`failed: ${outcome.code}`);
		if (outcome.type === 'batch-done') break;
		await reconnect();
	}
	await settle();
	return { sender, receiver, sink, senderEvents, receiverEvents, connections };
}

const files = [
	{ name: 'empty', size: 0 },
	{ name: 'small.txt', size: 1000 },
	{ name: 'several-mib.bin', size: 3 * 1024 * 1024 + 17 },
	{ name: 'exact.bin', size: 4 * CHUNK_BYTES },
	{ name: 'also-empty', size: 0 },
	{ name: 'tail.bin', size: CHUNK_BYTES + 1 }
];
const source = patternSource(files);
const expected = await sourceHashes(source);
// About how many frames one clean run takes, so disconnects land everywhere in it.
const frames = files.reduce((n, f) => n + Math.max(1, Math.ceil(f.size / CHUNK_BYTES)), 0) * 2;

describe('resuming after the connection drops', () => {
	it('ends with byte-identical files, whatever frame the connection dies at', async () => {
		const random = seededRandom(20261219);
		for (let run = 0; run < 30; run++) {
			const plan = Array.from({ length: randomInt(random, 1, 3) }, () =>
				randomInt(random, 1, frames)
			);
			const label = `run ${run}, disconnects after ${plan.join(', ')} frames`;
			const { sink, sender, receiver, connections } = await transferThroughDisconnects(source, [
				...plan
			]);
			expect(sink.violations, label).toEqual([]);
			const completed = sink.completed();
			expect(completed.size, label).toBe(files.length);
			const got = await Promise.all(
				files.map((f) => sha256(completed.get(f.name) as Uint8Array<ArrayBuffer>))
			);
			expect(got, label).toEqual(expected);
			expect(sender.snapshot().confirmedBytes, label).toBe(sender.snapshot().totalBytes);
			expect(receiver.snapshot().phase, label).toBe('done');
			expect(connections, label).toBeGreaterThanOrEqual(1);
		}
	});

	it('picks up exactly where the receiver says, re-sending only what was not acknowledged', async () => {
		const sink = new MemorySink();
		const sender = new SenderSession();
		const receiver = new ReceiverSession(sink);
		const data = patternBytes(9, 0, 40 * CHUNK_BYTES);
		const first = await connect(sender, receiver);
		const resumed = nextEvent(receiver, 'resumed');
		sender.start(bytesSource([{ name: 'big', data }]));
		// Let some of it through, then cut the connection.
		while (sink.totalWritten < 10 * CHUNK_BYTES) await settle(1);
		first.disconnect();
		await settle();
		const writtenBefore = sink.totalWritten;
		expect(writtenBefore % CHUNK_BYTES).toBe(0);
		const done = nextEvent(sender, 'batch-done');
		await connect(sender, receiver);
		expect(await resumed).toEqual({
			type: 'resumed',
			fileIndex: 0,
			chunkIndex: writtenBefore / CHUNK_BYTES
		});
		await done;
		await settle();
		// Nothing was written twice: the receiver knew what it had.
		expect(sink.totalWritten).toBe(data.length);
		expect(sink.completed().get('big')).toEqual(data);
		expect(sink.log.filter((l) => l.startsWith('create'))).toEqual(['create big']);
	});

	it('answers a resume for a finished batch with its batch-done receipt', async () => {
		const sink = new MemorySink();
		const sender = new SenderSession();
		const receiver = new ReceiverSession(sink);
		// Drop everything the receiver sends after its ready, then disconnect: the sender never saw receipts.
		let readySeen = false;
		const link = await connect(sender, receiver, {
			intercept: (frame, context) => {
				if (context.direction !== 'b-to-a') return [frame];
				if (readySeen) return [];
				readySeen = true;
				return [frame];
			}
		});
		sender.start(bytesSource([{ name: 'a', data: new Uint8Array(100) }]));
		await settle(10);
		expect(receiver.snapshot().phase).toBe('done');
		expect(sender.snapshot().phase).toBe('finishing');
		link.disconnect();
		const events = recordEvents(sender);
		const done = nextEvent(sender, 'batch-done');
		await connect(sender, receiver);
		await done;
		expect(events.map((e) => e.type)).toEqual(['file-done', 'batch-done']);
	});

	it('fails the batch when the receiver no longer knows it', async () => {
		const sender = new SenderSession();
		const receiver = new ReceiverSession(
			new MemorySink({ beforeWrite: () => new Promise(() => undefined) })
		);
		const link = await connect(sender, receiver);
		const ready = nextEvent(sender, 'ready');
		sender.start(bytesSource([{ name: 'a', data: patternBytes(1, 0, 3 * CHUNK_BYTES) }]));
		await ready;
		link.disconnect();
		// The host reloaded its page: a new receiver, with no memory of the batch.
		const failed = nextEvent(sender, 'failed');
		await connect(sender, new ReceiverSession(new MemorySink()));
		expect(await failed).toEqual({ type: 'failed', code: 'unknown-transfer', fatal: false });
		expect(sender.snapshot().phase).toBe('failed');
	});

	it('sends the manifest again if the connection died before ready', async () => {
		const sink = new MemorySink();
		const sender = new SenderSession();
		const receiver = new ReceiverSession(sink);
		// Deliver the manifest, then die before the ready gets back.
		await connect(sender, receiver, { disconnectAfter: 1 });
		sender.start(bytesSource([{ name: 'a', data: new Uint8Array(10) }]));
		await nextEvent(sender, 'detached');
		const done = nextEvent(sender, 'batch-done');
		await connect(sender, receiver);
		expect((await done).type).toBe('batch-done');
		expect(sink.completed().get('a')).toEqual(new Uint8Array(10));
	});

	it('delivers a cancel made while disconnected', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const sink = new MemorySink({
			beforeWrite: (f, offset) => (offset > 0 ? gate : Promise.resolve())
		});
		const sender = new SenderSession();
		const receiver = new ReceiverSession(sink);
		const link = await connect(sender, receiver);
		const ready = nextEvent(sender, 'ready');
		sender.start(bytesSource([{ name: 'a', data: patternBytes(1, 0, 3 * CHUNK_BYTES) }]));
		await ready;
		await settle();
		link.disconnect();
		sender.cancel();
		const cancelled = nextEvent(receiver, 'cancelled');
		await connect(sender, receiver);
		release();
		expect(await cancelled).toEqual({ type: 'cancelled', by: 'peer' });
		await settle();
		expect(sink.files[0]!.state).toBe('aborted');
		expect(sink.violations).toEqual([]);
	});

	it('drops only the file in progress when a fresh manifest replaces an incomplete batch', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const sink = new MemorySink({
			beforeWrite: (f) => (f.name === 'second' ? gate : Promise.resolve())
		});
		const receiver = new ReceiverSession(sink);
		const oldSender = new SenderSession();
		const link = await connect(oldSender, receiver);
		const firstDone = nextEvent(oldSender, 'file-done');
		oldSender.start(
			bytesSource([
				{ name: 'first', data: new Uint8Array(10) },
				{ name: 'second', data: patternBytes(1, 0, 2 * CHUNK_BYTES) }
			])
		);
		await firstDone;
		await settle();
		link.disconnect();
		// The sender's page reloaded: a new session, a new batch.
		const newSender = new SenderSession();
		await connect(newSender, receiver);
		const done = nextEvent(newSender, 'batch-done');
		newSender.start(bytesSource([{ name: 'third', data: new Uint8Array(5) }]));
		release();
		await done;
		await settle();
		expect(Object.fromEntries(sink.files.map((f) => [f.name, f.state]))).toEqual({
			first: 'closed',
			second: 'aborted',
			third: 'closed'
		});
		expect(sink.violations).toEqual([]);
	});
});
