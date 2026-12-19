// How fast Node encrypts and decrypts file chunks, end to end through STREAM framing. It only reports the
// number (and checks a very low floor, so a broken hot path shows up); it isn't a benchmark suite.
import { expect, it } from 'vitest';
import { CHUNK_BYTES } from './limits';
import { ReceiverSession } from './receiver';
import { SenderSession } from './sender';
import { StreamOpener, importFileKey, sealChunk } from './stream';
import { MemorySink, connect, handshake, nextEvent, patternSource } from './testing';

const MIB = 1024 * 1024;

it('reports STREAM encrypt + decrypt throughput', async () => {
	const { sender, host } = await handshake();
	const transferId = new Uint8Array(16);
	const size = 64 * MIB;
	const chunk = new Uint8Array(CHUNK_BYTES).fill(7);
	const encryptKey = await importFileKey(sender.keys.fileBase, transferId, 0, 'encrypt');
	const opener = new StreamOpener(
		await importFileKey(host.keys.fileBase, transferId, 0, 'decrypt'),
		0,
		size
	);
	const chunks = Math.ceil(size / CHUNK_BYTES);
	const start = performance.now();
	for (let i = 0; i < chunks; i++) {
		const last = i === chunks - 1;
		const plaintext = last ? chunk.subarray(0, size - i * CHUNK_BYTES) : chunk;
		await opener.open(await sealChunk(encryptKey, 0, i, last, plaintext));
	}
	const seconds = (performance.now() - start) / 1000;
	const rate = size / MIB / seconds;
	console.log(
		`STREAM encrypt + decrypt in Node: ${rate.toFixed(0)} MiB/s (64 MiB in ${(seconds * 1000).toFixed(0)} ms)`
	);
	expect(opener.done).toBe(true);
	expect(rate).toBeGreaterThan(20);
});

it('reports whole-session throughput over the in-memory transport', async () => {
	const s = new SenderSession();
	const r = new ReceiverSession(new MemorySink());
	await connect(s, r);
	const size = 64 * MIB;
	const done = nextEvent(s, 'batch-done');
	const start = performance.now();
	s.start(patternSource([{ name: 'a', size }]));
	await done;
	const seconds = (performance.now() - start) / 1000;
	console.log(
		`Session (read, encrypt, frame, decrypt, write, ack) in Node: ${(size / MIB / seconds).toFixed(0)} MiB/s`
	);
	expect(s.snapshot().confirmedBytes).toBe(size);
});
