import { describe, expect, it } from 'vitest';
import { CoreError } from './errors';
import { CHUNK_BYTES, MAX_FILES } from './limits';
import { ReceiverSession } from './receiver';
import { SenderSession, type SenderOptions } from './sender';
import { SinkError } from './sink';
import {
	MemorySink,
	bytesSource,
	connect,
	handshake,
	nextEvent,
	patternBytes,
	patternSource,
	recordEvents,
	settle
} from './testing';

function codeOf(run: () => unknown): string {
	try {
		run();
		return 'ok';
	} catch (error) {
		expect(error).toBeInstanceOf(CoreError);
		return (error as CoreError).code;
	}
}

async function setup(sink = new MemorySink(), options?: SenderOptions) {
	const sender = new SenderSession(options);
	const receiver = new ReceiverSession(sink);
	const link = await connect(sender, receiver);
	return { sender, receiver, sink, link };
}

describe('a transfer', () => {
	it('delivers one file and confirms every byte', async () => {
		const { sender, receiver, sink } = await setup();
		const data = patternBytes(7, 0, 3 * CHUNK_BYTES + 5);
		const senderEvents = recordEvents(sender);
		const receiverEvents = recordEvents(receiver);
		const done = nextEvent(sender, 'batch-done');
		sender.start(bytesSource([{ name: 'a.bin', data, type: 'application/octet-stream' }]));
		expect(await done).toEqual({ type: 'batch-done' });
		await settle();
		expect(sink.violations).toEqual([]);
		expect(sink.completed().get('a.bin')).toEqual(data);
		expect(sender.snapshot()).toMatchObject({
			phase: 'done',
			confirmedBytes: data.length,
			totalBytes: data.length,
			unacknowledgedBytes: 0,
			files: [{ name: 'a.bin', size: data.length, confirmedBytes: data.length, state: 'done' }]
		});
		expect(receiver.snapshot()).toMatchObject({
			phase: 'done',
			confirmedBytes: data.length,
			files: [{ name: 'a.bin', storedName: 'a.bin', state: 'done' }]
		});
		expect(senderEvents.map((e) => e.type)).toEqual(
			expect.arrayContaining(['ready', 'file-done', 'batch-done'])
		);
		expect(receiverEvents[0]).toEqual({
			type: 'manifest',
			transferId: sender.snapshot().transferId,
			files: [
				{ name: 'a.bin', size: data.length, type: 'application/octet-stream', lastModified: 0 }
			]
		});
	});

	it('delivers a batch with empty files, exact chunk multiples and a few MiB, in order', async () => {
		const { sender, receiver, sink } = await setup();
		const files = [
			{ name: 'empty-1', data: new Uint8Array(0) },
			{ name: 'big.bin', data: patternBytes(1, 0, 3 * 1024 * 1024 + 123) },
			{ name: 'exact.bin', data: patternBytes(2, 0, 2 * CHUNK_BYTES) },
			{ name: 'empty-2', data: new Uint8Array(0) },
			{ name: 'one-byte', data: new Uint8Array([42]) }
		];
		const fileDone: number[] = [];
		sender.on((e) => e.type === 'file-done' && fileDone.push(e.index));
		const done = nextEvent(sender, 'batch-done');
		sender.start(bytesSource(files));
		expect((await done).type).toBe('batch-done');
		await settle();
		expect(fileDone).toEqual([0, 1, 2, 3, 4]);
		expect(sink.violations).toEqual([]);
		for (const f of files) expect(sink.completed().get(f.name), f.name).toEqual(f.data);
		expect(receiver.snapshot().files.map((f) => f.state)).toEqual([
			'done',
			'done',
			'done',
			'done',
			'done'
		]);
	});

	it('sends several batches over one connection', async () => {
		const { sender, sink } = await setup();
		for (let batch = 0; batch < 3; batch++) {
			const done = nextEvent(sender, 'batch-done');
			sender.start(
				bytesSource([
					{ name: `batch-${batch}.txt`, data: patternBytes(batch, 0, 1000 * (batch + 1)) }
				])
			);
			expect((await done).type).toBe('batch-done');
		}
		expect([...sink.completed().keys()]).toEqual(['batch-0.txt', 'batch-1.txt', 'batch-2.txt']);
	});

	it('lets the sink de-duplicate names, and keeps raw names out of the protocol', async () => {
		const { sender, receiver, sink } = await setup();
		const done = nextEvent(sender, 'batch-done');
		sender.start(
			bytesSource([
				{ name: 'same.txt', data: new Uint8Array([1]) },
				{ name: 'same.txt', data: new Uint8Array([2]) },
				{ name: '../../etc/passwd', data: new Uint8Array([3]) }
			])
		);
		await done;
		expect([...sink.completed().keys()]).toEqual(['same.txt', 'same.txt (2)', '.._.._etc_passwd']);
		expect(receiver.snapshot().files.map((f) => [f.name, f.storedName])).toEqual([
			['same.txt', 'same.txt'],
			['same.txt', 'same.txt (2)'],
			['../../etc/passwd', '.._.._etc_passwd']
		]);
	});

	it('splits a large manifest into parts', async () => {
		const { sender, receiver, sink } = await setup();
		const files = Array.from({ length: MAX_FILES }, (_, i) => ({
			name: `${String(i).padStart(4, '0')}-${'n'.repeat(1000)}`,
			size: i % 7
		}));
		const done = nextEvent(sender, 'batch-done');
		sender.start(patternSource(files));
		expect((await done).type).toBe('batch-done');
		expect(sink.completed().size).toBe(MAX_FILES);
		expect(receiver.snapshot().files).toHaveLength(MAX_FILES);
	});
});

describe('the sender', () => {
	it('refuses to start a batch that breaks the limits', () => {
		const sender = new SenderSession();
		const file = (name: string, size = 1) => ({ name, size });
		const start = (files: { name: string; size: number; type?: string }[]) =>
			codeOf(() => sender.start(patternSource(files)));
		expect(start([])).toBe('limit-exceeded');
		expect(start(Array.from({ length: MAX_FILES + 1 }, (_, i) => file(`f${i}`)))).toBe(
			'limit-exceeded'
		);
		expect(start([file('')])).toBe('limit-exceeded');
		expect(start([file('x'.repeat(1025))])).toBe('limit-exceeded');
		expect(start([file('é'.repeat(513))])).toBe('limit-exceeded');
		expect(start([file('a', -1)])).toBe('limit-exceeded');
		expect(start([file('a', 1.5)])).toBe('limit-exceeded');
		expect(start([file('a', 2 ** 53)])).toBe('limit-exceeded');
		expect(start([file('a', 2 ** 52), file('b', 2 ** 52)])).toBe('limit-exceeded');
		expect(start([{ name: 'a', size: 1, type: 't'.repeat(256) }])).toBe('limit-exceeded');
		expect(start([file('a')])).toBe('ok');
		expect(start([file('b')])).toBe('invalid-argument');
	});

	it('needs fresh keys for every attachment, of the right role', async () => {
		const pair = await handshake();
		const sender = new SenderSession();
		const receiver = new ReceiverSession(new MemorySink());
		const { a, b } = (await import('./testing')).createTransportPair();
		expect(codeOf(() => sender.attach(a, pair.host.keys))).toBe('invalid-argument');
		expect(codeOf(() => receiver.attach(b, pair.sender.keys))).toBe('invalid-argument');
		sender.attach(a, pair.sender.keys);
		sender.detach();
		expect(codeOf(() => sender.attach(a, pair.sender.keys))).toBe('keys-reused');
	});

	it('shows nothing as delivered until a receipt arrives', async () => {
		const sink = new MemorySink();
		const sender = new SenderSession();
		const receiver = new ReceiverSession(sink);
		// Swallow every frame from the receiver after its ready: no acks, no receipts.
		let readySeen = false;
		await connect(sender, receiver, {
			intercept: (frame, context) => {
				if (context.direction === 'b-to-a') {
					if (readySeen) return [];
					readySeen = true;
				}
				return [frame];
			}
		});
		const data = patternBytes(1, 0, 5 * CHUNK_BYTES);
		const events = recordEvents(sender);
		sender.start(bytesSource([{ name: 'x', data }]));
		await settle(20);
		expect(sink.completed().get('x')).toEqual(data);
		expect(events.map((e) => e.type)).toEqual(['ready']);
		expect(sender.snapshot()).toMatchObject({ phase: 'finishing', confirmedBytes: 0 });
		expect(sender.snapshot().files[0]!.state).toBe('active');
	});
});

describe('refusal, cancel and errors', () => {
	it('reports a batch that does not fit, and creates nothing', async () => {
		const { sender, receiver, sink } = await setup(new MemorySink({ availableBytes: 100 }));
		const refused = nextEvent(sender, 'refused');
		sender.start(bytesSource([{ name: 'big', data: new Uint8Array(101) }]));
		expect(await refused).toEqual({ type: 'refused', availableBytes: 100 });
		expect(sender.snapshot()).toMatchObject({ phase: 'refused', error: 'refused' });
		await settle();
		expect(receiver.snapshot()).toMatchObject({ phase: 'refused', error: 'refused' });
		expect(sink.files).toEqual([]);
		// The connection stays usable.
		const done = nextEvent(sender, 'batch-done');
		sender.start(bytesSource([{ name: 'small', data: new Uint8Array(100) }]));
		expect((await done).type).toBe('batch-done');
	});

	it('lets the sender cancel: the file in progress goes, completed files stay', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const sink = new MemorySink({
			beforeWrite: (file) => (file.name === 'second' ? gate : Promise.resolve())
		});
		// A one-chunk window, so the sender can't have sent the whole file before it cancels. (The receiver
		// handles frames in order, so a cancel takes effect after the chunks sent before it.)
		const { sender, receiver } = await setup(sink, { windowBytes: CHUNK_BYTES });
		const firstDone = nextEvent(sender, 'file-done');
		sender.start(
			bytesSource([
				{ name: 'first', data: patternBytes(1, 0, 1000) },
				{ name: 'second', data: patternBytes(2, 0, 4 * CHUNK_BYTES) }
			])
		);
		await firstDone;
		await settle();
		const cancelled = nextEvent(receiver, 'cancelled');
		sender.cancel();
		expect(sender.snapshot().phase).toBe('cancelled');
		release();
		expect(await cancelled).toEqual({ type: 'cancelled', by: 'peer' });
		await settle();
		expect(sink.violations).toEqual([]);
		expect(sink.files.map((f) => [f.name, f.state])).toEqual([
			['first', 'closed'],
			['second', 'aborted']
		]);
		expect(receiver.snapshot().files.map((f) => f.state)).toEqual(['done', 'aborted']);
		expect(sender.snapshot().files.map((f) => f.state)).toEqual(['done', 'aborted']);
	});

	it('lets the receiver cancel', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const sink = new MemorySink({ beforeWrite: () => gate });
		const { sender, receiver } = await setup(sink);
		const ready = nextEvent(sender, 'ready');
		sender.start(bytesSource([{ name: 'a', data: patternBytes(1, 0, 4 * CHUNK_BYTES) }]));
		await ready;
		await settle();
		const cancelled = nextEvent(sender, 'cancelled');
		receiver.cancel();
		release();
		expect(await cancelled).toEqual({ type: 'cancelled', by: 'peer' });
		await settle();
		expect(sink.violations).toEqual([]);
		expect(sink.files[0]!.state).toBe('aborted');
		expect(receiver.snapshot().phase).toBe('cancelled');
	});

	it('keeps a file whose close was already under way when the receiver cancelled', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let closing: () => void = () => undefined;
		const closeStarted = new Promise<void>((resolve) => (closing = resolve));
		const sink = new MemorySink({
			beforeClose: () => {
				closing();
				return gate;
			}
		});
		const { sender, receiver } = await setup(sink);
		sender.start(bytesSource([{ name: 'a', data: new Uint8Array(10) }]));
		await closeStarted;
		receiver.cancel();
		release();
		await settle();
		expect(sink.files[0]!.state).toBe('closed');
		expect(sink.violations).toEqual([]);
		expect(receiver.snapshot().files[0]!.state).toBe('done');
	});

	it('removes a file that was still being created when the receiver cancelled', async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let creating: () => void = () => undefined;
		const createStarted = new Promise<void>((resolve) => (creating = resolve));
		const sink = new MemorySink({
			beforeCreate: () => {
				creating();
				return gate;
			}
		});
		const { sender, receiver } = await setup(sink);
		sender.start(bytesSource([{ name: 'a', data: new Uint8Array(10) }]));
		await createStarted;
		receiver.cancel();
		release();
		await settle();
		expect(sink.files.map((f) => f.state)).toEqual(['aborted']);
		expect(sink.violations).toEqual([]);
	});

	it.each(['storage-full', 'permission-lost', 'io'] as const)(
		'fails the batch on a %s storage error, and stays usable',
		async (code) => {
			const sink = new MemorySink({ failWrite: { code, atByte: 2 * CHUNK_BYTES } });
			const { sender, receiver } = await setup(sink);
			const senderFailed = nextEvent(sender, 'failed');
			const receiverFailed = nextEvent(receiver, 'failed');
			sender.start(bytesSource([{ name: 'a', data: patternBytes(1, 0, 5 * CHUNK_BYTES) }]));
			expect(await receiverFailed).toEqual({ type: 'failed', code, fatal: false });
			expect(await senderFailed).toEqual({ type: 'failed', code, fatal: false });
			await settle();
			expect(sink.files[0]!.state).toBe('aborted');
			expect(sink.violations).toEqual([]);
			const done = nextEvent(sender, 'batch-done');
			sender.start(bytesSource([{ name: 'b', data: new Uint8Array(10) }]));
			expect((await done).type).toBe('batch-done');
		}
	);

	it('maps any other storage rejection to io', async () => {
		const sink = new MemorySink({
			beforeWrite: () => Promise.reject(new Error('disk on fire'))
		});
		const { sender } = await setup(sink);
		const failed = nextEvent(sender, 'failed');
		sender.start(bytesSource([{ name: 'a', data: new Uint8Array(10) }]));
		expect(await failed).toEqual({ type: 'failed', code: 'io', fatal: false });
		expect(new SinkError('io', 'x').code).toBe('io');
	});

	it('fails the batch when the sender cannot read a file', async () => {
		const sink = new MemorySink();
		const sender = new SenderSession();
		const receiver = new ReceiverSession(sink);
		await connect(sender, receiver);
		const senderFailed = nextEvent(sender, 'failed');
		const receiverFailed = nextEvent(receiver, 'failed');
		sender.start({
			files: [{ name: 'gone', size: 10 }],
			read: () => Promise.reject(new Error('NotReadableError'))
		});
		expect(await senderFailed).toEqual({ type: 'failed', code: 'source-error', fatal: false });
		expect(await receiverFailed).toEqual({ type: 'failed', code: 'source-error', fatal: false });
	});

	it('treats a short read as a source error', async () => {
		const { sender } = await setup();
		const failed = nextEvent(sender, 'failed');
		sender.start({ files: [{ name: 'a', size: 10 }], read: async () => new Uint8Array(5) });
		expect(await failed).toMatchObject({ code: 'source-error' });
	});

	it('carries on with a new batch when a read from the cancelled one fails late', async () => {
		const { sender, sink } = await setup();
		let fail: (error: Error) => void = () => undefined;
		let reading = false;
		const ready = nextEvent(sender, 'ready');
		sender.start({
			files: [{ name: 'slow', size: 10 }],
			read: () => {
				reading = true;
				return new Promise((_, reject) => (fail = reject));
			}
		});
		await ready;
		while (!reading) await settle(1);
		// The sending loop is stuck in that read when the batch is cancelled and the next one starts.
		sender.cancel();
		const data = patternBytes(3, 0, 1000);
		const done = nextEvent(sender, 'batch-done');
		sender.start(bytesSource([{ name: 'next', data }]));
		await settle(20);
		// Only then does the old read give up: it must not take the new batch down with it, or stall it.
		fail(new Error('NotReadableError'));
		expect((await done).type).toBe('batch-done');
		expect(sink.completed().get('next')).toEqual(data);
	});
});
