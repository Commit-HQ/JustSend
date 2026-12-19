// The building blocks against their published known-answer vectors: X-Wing itself, HPKE's key schedule and
// exporter with X-Wing, and HPKE's export-only mode. JustSend's own vectors are in vectors.test.ts.
import {
	type AeadInterface,
	CipherSuite,
	DhkemX25519HkdfSha256,
	ExportOnly,
	HkdfSha256
} from '@hpke/core';
import { XWing } from '@hpke/hybridkem-x-wing';
import { describe, expect, it } from 'vitest';
import { copyBytes, fromHex, toHex } from './encoding';
import hpkePq from './vectors/hpke-pq-05-xwing.json';
import rfc9180 from './vectors/rfc9180-export-only.json';
import xwingDraft from './vectors/xwing-draft-11.json';

describe('X-Wing (draft-connolly-cfrg-xwing-kem-11, Appendix C)', () => {
	it.each(xwingDraft.vectors.map((v, i) => [i, v] as const))('matches vector %i', async (_, v) => {
		const kem = new XWing();
		const pair = await kem.generateKeyPairDerand(fromHex(v.seed));
		expect(toHex(new Uint8Array(await kem.serializePrivateKey(pair.privateKey)))).toBe(v.sk);
		expect(toHex(new Uint8Array(await kem.serializePublicKey(pair.publicKey)))).toBe(v.pk);
		const { enc, sharedSecret } = await kem.encap({
			recipientPublicKey: pair.publicKey,
			ekm: fromHex(v.eseed).buffer
		});
		expect(toHex(new Uint8Array(enc))).toBe(v.ct);
		expect(toHex(new Uint8Array(sharedSecret))).toBe(v.ss);
		const decapsulated = await kem.decap({
			enc: fromHex(v.ct).buffer,
			recipientKey: pair.privateKey
		});
		expect(toHex(new Uint8Array(decapsulated))).toBe(v.ss);
	});
});

describe('HPKE with X-Wing (draft-ietf-hpke-pq-05, Appendix A.5)', () => {
	// The vector's AEAD is ChaCha20Poly1305, which @hpke/core doesn't ship. Its id only enters the suite id
	// of the key schedule, which is what we check (with the exporter), so a stand-in with the same id and
	// sizes is enough. It never encrypts.
	// (Its context is created eagerly but never used.)
	const chachaIdOnly: AeadInterface = {
		id: 0x0003,
		keySize: 32,
		nonceSize: 12,
		tagSize: 16,
		createEncryptionContext: () => ({
			seal: () => Promise.reject(new Error('not used')),
			open: () => Promise.reject(new Error('not used'))
		})
	};
	const v = hpkePq.vector;

	it('has the suite id of kem 0x647a', () => {
		expect(v.kem_id).toBe(0x647a);
		expect(v.suite_id).toBe('48504b45647a00010003');
	});

	it('derives the published enc, shared secret and exports', async () => {
		const suite = new CipherSuite({ kem: new XWing(), kdf: new HkdfSha256(), aead: chachaIdOnly });
		const kem = suite.kem as XWing;
		// The private key is the 32-byte X-Wing seed, as JustSend uses it (§4.3).
		const pair = await kem.generateKeyPairDerand(fromHex(v.skRm));
		expect(toHex(new Uint8Array(await kem.serializePublicKey(pair.publicKey)))).toBe(v.pkRm);
		const sender = await suite.createSenderContext({
			recipientPublicKey: pair.publicKey,
			info: fromHex(v.info),
			ekm: fromHex(v.ikmE).buffer
		});
		expect(toHex(new Uint8Array(sender.enc))).toBe(v.enc);
		const recipient = await suite.createRecipientContext({
			recipientKey: pair.privateKey,
			enc: sender.enc,
			info: fromHex(v.info)
		});
		for (const e of v.exports) {
			expect(toHex(new Uint8Array(await sender.export(fromHex(e.exporter_context), e.L)))).toBe(
				e.exported_value
			);
			expect(toHex(new Uint8Array(await recipient.export(fromHex(e.exporter_context), e.L)))).toBe(
				e.exported_value
			);
		}
	});

	it("doesn't use HPKE DeriveKeyPair, whose X-Wing definition changed between drafts", async () => {
		// @hpke/hybridkem-x-wing 0.7.1 derives SHAKE256(ikm, 32), the X-Wing draft's older rule; hpke-pq-05
		// uses a labeled derivation. JustSend never calls it, so the difference can't matter.
		const pair = await new XWing().deriveKeyPair(fromHex(v.ikmR));
		const sk = toHex(new Uint8Array(await new XWing().serializePrivateKey(pair.privateKey)));
		expect(sk).not.toBe(v.skRm);
	});
});

describe('HPKE export-only mode (RFC 9180, Appendix A.7.1)', () => {
	const v = rfc9180.vector;

	it('exports the published values', async () => {
		const suite = new CipherSuite({
			kem: new DhkemX25519HkdfSha256(),
			kdf: new HkdfSha256(),
			aead: new ExportOnly()
		});
		const pair = await suite.kem.deriveKeyPair(fromHex(v.ikmR).buffer);
		expect(toHex(new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey)))).toBe(v.pkRm);
		const sender = await suite.createSenderContext({
			recipientPublicKey: pair.publicKey,
			info: fromHex(v.info),
			ekm: await suite.kem.deriveKeyPair(fromHex(v.ikmE).buffer)
		});
		expect(toHex(new Uint8Array(sender.enc))).toBe(v.enc);
		const recipient = await suite.createRecipientContext({
			recipientKey: pair,
			enc: sender.enc,
			info: fromHex(v.info)
		});
		for (const e of v.exports) {
			expect(toHex(new Uint8Array(await sender.export(fromHex(e.exporter_context), e.L)))).toBe(
				e.exported_value
			);
			expect(toHex(new Uint8Array(await recipient.export(fromHex(e.exporter_context), e.L)))).toBe(
				e.exported_value
			);
		}
	});

	it('works with X-Wing, and refuses to encrypt', async () => {
		const suite = new CipherSuite({
			kem: new XWing(),
			kdf: new HkdfSha256(),
			aead: new ExportOnly()
		});
		const pair = await suite.kem.generateKeyPair();
		const sender = await suite.createSenderContext({ recipientPublicKey: pair.publicKey });
		const recipient = await suite.createRecipientContext({
			recipientKey: pair.privateKey,
			enc: sender.enc
		});
		const context = copyBytes(new Uint8Array([1, 2, 3]));
		expect(await sender.export(context, 32)).toEqual(await recipient.export(context, 32));
		await expect(sender.seal(new Uint8Array(1))).rejects.toThrow();
	});
});
