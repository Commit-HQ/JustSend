import { describe, expect, it } from 'vitest';
import { flipBit } from './testing';
import { fromBase64Url, randomBytes, toBase64Url } from './encoding';
import { CoreError } from './errors';
import { createHostIdentity, HostHandshake, SenderHandshake } from './handshake';
import { pinFor, roomIdFor } from './link';
import { roomMessageType } from './room';

const identity = await createHostIdentity();

/** Re-encodes a Room message after changing its bytes. */
function mutate(data: string, change: (bytes: Uint8Array) => void): string {
	const decoded = fromBase64Url(data);
	if (!decoded.ok) throw new Error('bad test input');
	change(decoded.bytes);
	return toBase64Url(decoded.bytes);
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return 'ok';
	} catch (error) {
		expect(error).toBeInstanceOf(CoreError);
		return (error as CoreError).code;
	}
}

async function seal(session: { signal: { seal(p: Uint8Array): Promise<string> } }) {
	return session.signal.seal(new TextEncoder().encode('{"kind":"offer"}'));
}

describe('the host identity', () => {
	it('has a pin over its key and a room id over pin and secret', async () => {
		expect(identity.publicKey.length).toBe(1216);
		expect(identity.link.pin).toEqual(await pinFor(identity.publicKey));
		expect(identity.link.secret.length).toBe(16);
		expect(identity.roomId).toBe(await roomIdFor(identity.link));
	});

	it('is new every time', async () => {
		const other = await createHostIdentity();
		expect(other.publicKey).not.toEqual(identity.publicKey);
		expect(other.link.secret).not.toEqual(identity.link.secret);
	});
});

describe('the handshake', () => {
	it('establishes matching sessions on both sides', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const hello = host.hello();
		expect(roomMessageType(hello)).toBe('hello');
		const init = await sender.receiveHello(hello);
		expect(roomMessageType(init)).toBe('init');
		const { accept, session: hostSession } = await host.receiveInit(init);
		expect(roomMessageType(accept)).toBe('accept');
		const senderSession = await sender.receiveAccept(accept);
		expect(senderSession.transcriptHash).toEqual(hostSession.transcriptHash);
		expect(hostSession.role).toBe('host');
		expect(senderSession.role).toBe('sender');
		// The signal keys agree in both directions.
		const fromSender = await seal(senderSession);
		expect(roomMessageType(fromSender)).toBe('signal');
		expect(new TextDecoder().decode(await hostSession.signal.open(fromSender))).toBe(
			'{"kind":"offer"}'
		);
		const fromHost = await seal(hostSession);
		expect(await senderSession.signal.open(fromHost)).toEqual(
			new TextEncoder().encode('{"kind":"offer"}')
		);
		// Fits the Room's 60,000 characters easily.
		expect(hello.length).toBeLessThan(2000);
		expect(init.length).toBeLessThan(2000);
	});

	it('aborts when the hello carries a key other than the pinned one (the server swapped it)', async () => {
		const impostor = await createHostIdentity();
		const sender = new SenderHandshake(identity.link);
		expect(await codeOf(sender.receiveHello(new HostHandshake(impostor).hello()))).toBe(
			'pin-mismatch'
		);
		// Same for a hello whose key was altered in transit.
		const hello = mutate(new HostHandshake(identity).hello(), (b) => flipBit(b, 100, 1));
		expect(await codeOf(sender.receiveHello(hello))).toBe('pin-mismatch');
	});

	it("fails confirmation for someone who has the key but not the link's secret (the server itself)", async () => {
		const host = new HostHandshake(identity);
		const attacker = new SenderHandshake({ pin: identity.link.pin, secret: randomBytes(16) });
		const init = await attacker.receiveHello(host.hello());
		expect(await codeOf(host.receiveInit(init))).toBe('confirmation-failed');
	});

	it('rejects an init replayed against a fresh hello', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const recorded = await sender.receiveHello(host.hello());
		await host.receiveInit(recorded);
		host.hello();
		expect(await codeOf(host.receiveInit(recorded))).toBe('stale-handshake');
		// Even with the new nonce pasted in, the transcript and HPKE info no longer match.
		const fresh = new HostHandshake(identity);
		const freshHello = fromBase64Url(fresh.hello());
		if (!freshHello.ok) throw new Error();
		const forged = mutate(recorded, (b) => b.set(freshHello.bytes.subarray(4, 36), 4));
		expect(await codeOf(fresh.receiveInit(forged))).toBe('confirmation-failed');
	});

	it('rejects a tampered enc, confirmation, flag or extension without saying more', async () => {
		for (const change of [
			(b: Uint8Array) => flipBit(b, 40, 1), // enc, ML-KEM part
			(b: Uint8Array) => flipBit(b, 1150, 1), // enc, X25519 part
			(b: Uint8Array) => flipBit(b, b.length - 1, 1), // confirmation
			(b: Uint8Array) => flipBit(b, 3, 1) // flags
		]) {
			const host = new HostHandshake(identity);
			const sender = new SenderHandshake(identity.link);
			const init = await sender.receiveHello(host.hello());
			expect(await codeOf(host.receiveInit(mutate(init, change)))).toBe('confirmation-failed');
		}
	});

	it('rejects a hello whose nonce or flags were changed in transit', async () => {
		for (const offset of [2, 10]) {
			const host = new HostHandshake(identity);
			const sender = new SenderHandshake(identity.link);
			const hello = host.hello();
			const init = await sender.receiveHello(mutate(hello, (b) => flipBit(b, offset, 1)));
			expect(['stale-handshake', 'confirmation-failed']).toContain(
				await codeOf(host.receiveInit(init))
			);
		}
	});

	it('lets the host check the accept is not forged', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const { accept } = await host.receiveInit(await sender.receiveHello(host.hello()));
		expect(await codeOf(sender.receiveAccept(mutate(accept, (b) => flipBit(b, 5, 1))))).toBe(
			'confirmation-failed'
		);
		// A forged accept doesn't stop the real one from working.
		expect(await codeOf(sender.receiveAccept(accept))).toBe('ok');
		expect(await codeOf(sender.receiveAccept(accept))).toBe('unexpected-message');
	});

	it('accepts only one init per hello', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const hello = host.hello();
		const init = await sender.receiveHello(hello);
		await host.receiveInit(init);
		expect(await codeOf(host.receiveInit(init))).toBe('unexpected-message');
	});

	it('restarts whenever the host sends a new hello, with completely fresh keys', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const first = await sender.receiveHello(host.hello());
		const second = await sender.receiveHello(host.hello());
		expect(await codeOf(host.receiveInit(first))).toBe('stale-handshake');
		const a = await host.receiveInit(second);
		const sa = await sender.receiveAccept(a.accept);
		const third = await sender.receiveHello(host.hello());
		const b = await host.receiveInit(third);
		const sb = await sender.receiveAccept(b.accept);
		expect(sb.transcriptHash).not.toEqual(sa.transcriptHash);
		// A signal from the old session doesn't open under the new one.
		expect(await codeOf(sb.signal.open(await seal(sa)))).toBe('auth-failed');
	});

	it('abandons a hello that is overtaken while it is being processed', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const older = sender.receiveHello(host.hello());
		const newer = sender.receiveHello(host.hello());
		expect(await codeOf(older)).toBe('stale-handshake');
		const { accept } = await host.receiveInit(await newer);
		expect(await codeOf(sender.receiveAccept(accept))).toBe('ok');
	});

	it('gives typed errors for garbage, wrong types and other versions', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const hello = host.hello();
		expect(await codeOf(sender.receiveHello('not base64!'))).toBe('bad-message');
		expect(await codeOf(sender.receiveHello(''))).toBe('bad-message');
		expect(await codeOf(sender.receiveHello('A'.repeat(60_001)))).toBe('bad-message');
		expect(await codeOf(sender.receiveHello(mutate(hello, (b) => (b[0] = 2))))).toBe(
			'unsupported-version'
		);
		expect(await codeOf(sender.receiveHello(mutate(hello, (b) => (b[1] = 9))))).toBe('bad-message');
		expect(await codeOf(sender.receiveHello(hello.slice(0, -4)))).toBe('bad-message');
		expect(await codeOf(sender.receiveAccept(hello))).toBe('unexpected-message');
		expect(await codeOf(host.receiveInit(hello))).toBe('unexpected-message');
		expect(
			await codeOf(new HostHandshake(identity).receiveInit(await sender.receiveHello(hello)))
		).toBe('unexpected-message');
		expect(roomMessageType('garbage')).toBeNull();
	});

	it('ignores unknown extensions, but binds them into the transcript', async () => {
		const host = new HostHandshake(identity);
		const sender = new SenderHandshake(identity.link);
		const hello = mutate(host.hello(), () => undefined);
		const withExtension = (() => {
			const decoded = fromBase64Url(hello);
			if (!decoded.ok) throw new Error();
			const bytes = new Uint8Array(decoded.bytes.length + 3);
			bytes.set(decoded.bytes);
			bytes[1253] = 3;
			bytes.set([7, 7, 7], 1254);
			return toBase64Url(bytes);
		})();
		// The sender accepts it, but the host's transcript has no extension, so confirmation fails.
		const init = await sender.receiveHello(withExtension);
		expect(await codeOf(host.receiveInit(init))).toBe('confirmation-failed');
	});
});
