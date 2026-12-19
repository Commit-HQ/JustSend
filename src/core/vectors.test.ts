// JustSend's own known-answer vectors (docs/protocol.md §15). Every value is regenerated from the fixed
// inputs and compared with src/core/vectors/v1.json, which a second implementation can use as-is.
// After a deliberate protocol change: UPDATE_VECTORS=1 npx vitest run --project src src/core/vectors.test.ts
import { writeFileSync } from 'node:fs';
import { CipherSuite, ExportOnly, HkdfSha256 } from '@hpke/core';
import { XWing } from '@hpke/hybridkem-x-wing';
import { describe, expect, it } from 'vitest';
import { fromBase64Url, fromHex, toBase64Url, toHex } from './encoding';
import { ControlSealer, encodeControl } from './frames';
import {
	EXPORTER_CONTEXT,
	HostHandshake,
	SenderHandshake,
	createHostIdentity,
	deriveKeyMaterial,
	hpkeInfo
} from './handshake';
import { CHUNK_BYTES } from './limits';
import { formatLink } from './link';
import { deriveFileKeyBytes, importFileKey, sealChunk } from './stream';
import stored from './vectors/v1.json';

const fill = (length: number, start: number) =>
	Uint8Array.from({ length }, (_, i) => (start + i) & 255);

const inputs = {
	xwingSeed: toHex(fill(32, 0x00)),
	secret: toHex(fill(16, 0xa0)),
	origin: 'https://justsend.example',
	hostNonce: toHex(fill(32, 0x40)),
	eseed: toHex(fill(64, 0x80)),
	transferId: toHex(fill(16, 0xc0)),
	fileSize: CHUNK_BYTES + 100,
	fileContent: 'byte i is i mod 251',
	fileName: 'hello.txt',
	fileType: 'text/plain',
	fileLastModified: 1766102400000,
	signalPayload: '{"kind":"offer","sdp":"v=0"}'
};

function bytesOf(b64: string): Uint8Array<ArrayBuffer> {
	const decoded = fromBase64Url(b64);
	if (!decoded.ok) throw new Error('bad base64url');
	return decoded.bytes;
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

async function generate() {
	const identity = await createHostIdentity({
		seed: fromHex(inputs.xwingSeed),
		secret: fromHex(inputs.secret)
	});
	const nonce = fromHex(inputs.hostNonce);
	const hostSide = new HostHandshake(identity);
	const senderSide = new SenderHandshake(identity.link);
	const hello = hostSide.hello({ nonce });
	const init = await senderSide.receiveHello(hello, { eseed: fromHex(inputs.eseed) });
	const { accept, session: host } = await hostSide.receiveInit(init);
	const sender = await senderSide.receiveAccept(accept);

	const initBytes = bytesOf(init);
	const enc = initBytes.slice(36, 36 + 1120);
	const initBody = initBytes.slice(0, initBytes.length - 32);
	const info = hpkeInfo(identity.link.pin, nonce);
	const suite = new CipherSuite({
		kem: new XWing(),
		kdf: new HkdfSha256(),
		aead: new ExportOnly()
	});
	const recipient = await suite.createRecipientContext({
		recipientKey: identity.privateKey,
		enc,
		info
	});
	const exported = new Uint8Array(await recipient.export(EXPORTER_CONTEXT, 32));
	const material = await deriveKeyMaterial(
		bytesOf(hello),
		initBody,
		identity.link.secret,
		exported
	);

	const payload = new TextEncoder().encode(inputs.signalPayload);
	const signal = await sender.signal.seal(payload);

	const transferId = fromHex(inputs.transferId);
	const manifest = encodeControl({
		type: 'manifest',
		transferId,
		fileCount: 2,
		firstIndex: 0,
		entries: [
			{
				size: inputs.fileSize,
				lastModified: inputs.fileLastModified,
				name: inputs.fileName,
				type: inputs.fileType
			},
			{ size: 0, lastModified: 0, name: 'empty', type: '' }
		]
	});
	const manifestFrame = await new ControlSealer(sender.keys.controlSend).seal(manifest);

	const content = Uint8Array.from({ length: inputs.fileSize }, (_, i) => i % 251);
	const fileKey = await importFileKey(sender.keys.fileBase, transferId, 0, 'encrypt');
	const first = await sealChunk(fileKey, 0, 0, false, content.subarray(0, CHUNK_BYTES));
	const last = await sealChunk(fileKey, 0, 1, true, content.subarray(CHUNK_BYTES));
	const emptyKey = await importFileKey(sender.keys.fileBase, transferId, 1, 'encrypt');
	const empty = await sealChunk(emptyKey, 1, 0, true, new Uint8Array(0));

	expect(host.transcriptHash).toEqual(material.transcriptHash);
	return {
		description:
			'JustSend protocol v1 known-answer vectors (docs/protocol.md §15). Hex unless the name ends in B64 or is the link or room id.',
		inputs,
		publicKey: toHex(identity.publicKey),
		pin: toHex(identity.link.pin),
		roomId: identity.roomId,
		link: formatLink(inputs.origin, identity.link),
		hpkeInfo: toHex(info),
		exporterContext: toHex(EXPORTER_CONTEXT),
		exported: toHex(exported),
		helloB64: hello,
		initB64: init,
		acceptB64: accept,
		enc: toHex(enc),
		transcriptHash: toHex(material.transcriptHash),
		session: toHex(material.session),
		keys: {
			senderConfirm: toHex(material.senderConfirm),
			hostConfirm: toHex(material.hostConfirm),
			signalS2H: toHex(material.signalS2H),
			signalH2S: toHex(material.signalH2S),
			controlS2H: toHex(material.controlS2H),
			controlH2S: toHex(material.controlH2S),
			fileBase: toHex(material.fileBase),
			verificationCode: toHex(material.verificationCode)
		},
		signal: { payload: toHex(payload), counter: 0, direction: 'sender to host', dataB64: signal },
		manifest: {
			plaintext: toHex(manifest),
			frame: toHex(manifestFrame),
			counter: 0,
			direction: 'sender to host'
		},
		file: {
			fileIndex: 0,
			fileKey: toHex(await deriveFileKeyBytes(sender.keys.fileBase, transferId, 0)),
			firstFrameLength: first.length,
			firstFrameHead: toHex(first.subarray(0, 64)),
			firstFrameTail: toHex(first.subarray(first.length - 16)),
			firstFrameSha256: await sha256(first),
			lastFrame: toHex(last)
		},
		emptyFile: {
			fileIndex: 1,
			fileKey: toHex(await deriveFileKeyBytes(sender.keys.fileBase, transferId, 1)),
			frame: toHex(empty)
		}
	};
}

describe("JustSend's own vectors", () => {
	it('regenerate exactly from their inputs', async () => {
		const generated = await generate();
		if (process.env.UPDATE_VECTORS === '1') {
			writeFileSync(
				new URL('./vectors/v1.json', import.meta.url),
				JSON.stringify(generated, null, '\t') + '\n'
			);
		}
		expect(generated).toEqual(stored);
	});

	it('are deterministic', async () => {
		expect(await generate()).toEqual(await generate());
	});

	it('describe a link a browser can parse', () => {
		expect(stored.link).toMatch(
			/^https:\/\/justsend\.example\/to#v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/
		);
		expect(stored.roomId).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(toBase64Url(fromHex(stored.pin))).toBe(stored.link.split('#')[1]!.split('.')[1]);
	});
});
