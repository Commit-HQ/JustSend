// The post-quantum handshake through the Room (docs/protocol.md §4 and §5): pure message-in, message-out
// state machines for the host and the sender. The app layer moves the strings.
import { CipherSuite, ExportOnly, HkdfSha256 } from '@hpke/core';
import { XWing } from '@hpke/hybridkem-x-wing';
import { type Bytes, concat, copyBytes, equalBytes, randomBytes, viewOf } from './encoding';
import { CoreError, asCoreError } from './errors';
import {
	encodeLabeled,
	importAesKey,
	importHkdfKey,
	importHmacKey,
	kdf,
	kdfFromKey,
	labeledHash
} from './kdf';
import { type LinkParts, pinFor, roomIdFor } from './link';
import {
	CONFIRM_BYTES,
	MAX_EXTENSION_BYTES,
	NONCE_BYTES,
	PROTOCOL_VERSION,
	SECRET_BYTES,
	XWING_ENC_BYTES,
	XWING_ESEED_BYTES,
	XWING_PUBLIC_KEY_BYTES,
	XWING_SEED_BYTES
} from './limits';
import {
	MESSAGE_ACCEPT,
	MESSAGE_HELLO,
	MESSAGE_INIT,
	decodeRoomData,
	encodeRoomData
} from './room';
import { type SignalChannel, createSignalChannel } from './signal';

export type Role = 'host' | 'sender';

const HELLO_FIXED_BYTES = 4 + NONCE_BYTES + XWING_PUBLIC_KEY_BYTES + 2; // 1254
const INIT_FIXED_BYTES = 4 + NONCE_BYTES + XWING_ENC_BYTES + 2; // 1158, before extensions and confirmation
const ACCEPT_BYTES = 2 + CONFIRM_BYTES;

let xwing: XWing | undefined;
let suite: CipherSuite | undefined;

function hpke(): { kem: XWing; suite: CipherSuite } {
	xwing ??= new XWing();
	suite ??= new CipherSuite({ kem: xwing, kdf: new HkdfSha256(), aead: new ExportOnly() });
	return { kem: xwing, suite };
}

/** The HPKE exporter context, encode("export"). */
export const EXPORTER_CONTEXT = encodeLabeled('export');

/** HPKE `info`: encode("hpke info", [version], pin, nonce). */
export function hpkeInfo(pin: Uint8Array, nonce: Uint8Array): Bytes {
	return encodeLabeled('hpke info', new Uint8Array([PROTOCOL_VERSION]), pin, nonce);
}

// --- The host's identity: one key pair and one secret per link. ---

export interface HostIdentity {
	/** The 1,216-byte X-Wing public key. */
	readonly publicKey: Bytes;
	/** The X-Wing private key. Keep it in memory only. */
	readonly privateKey: CryptoKey;
	readonly link: LinkParts;
	/** The 22-character room id the server sees. */
	readonly roomId: string;
}

/**
 * Makes a new link identity. `seed` (the X-Wing private key, 32 bytes) and `secret` (16 bytes) are for
 * test vectors only; leave them out to use fresh random bytes.
 */
export async function createHostIdentity(options?: {
	seed?: Uint8Array;
	secret?: Uint8Array;
}): Promise<HostIdentity> {
	const seed = copyBytes(options?.seed ?? randomBytes(XWING_SEED_BYTES));
	const secret = copyBytes(options?.secret ?? randomBytes(SECRET_BYTES));
	if (seed.length !== XWING_SEED_BYTES || secret.length !== SECRET_BYTES) {
		throw new CoreError('invalid-argument', 'seed must be 32 bytes and secret 16');
	}
	const { kem } = hpke();
	// generateKeyPairDerand reads seed.buffer whole, so the seed must own an exactly sized buffer (copyBytes).
	// The private key then keeps a view of that buffer: don't wipe it.
	const pair = await kem.generateKeyPairDerand(seed);
	const publicKey = new Uint8Array(await kem.serializePublicKey(pair.publicKey));
	const link: LinkParts = { pin: await pinFor(publicKey), secret };
	return { publicKey, privateKey: pair.privateKey, link, roomId: await roomIdFor(link) };
}

// --- Messages. ---

interface Hello {
	flags: number;
	nonce: Bytes;
	publicKey: Bytes;
	extensions: Bytes;
}

interface Init {
	flags: number;
	nonce: Bytes;
	enc: Bytes;
	extensions: Bytes;
	body: Bytes;
	confirm: Bytes;
}

export function encodeHello(nonce: Uint8Array, publicKey: Uint8Array): Bytes {
	const out = new Uint8Array(HELLO_FIXED_BYTES);
	out[0] = PROTOCOL_VERSION;
	out[1] = MESSAGE_HELLO;
	// flags (2 bytes) and extension length (2 bytes) stay 0 in v1.
	out.set(nonce, 4);
	out.set(publicKey, 4 + NONCE_BYTES);
	return out;
}

function parseHello(message: Bytes): Hello {
	if (message[1] !== MESSAGE_HELLO) throw new CoreError('unexpected-message', 'expected hello');
	if (message.length < HELLO_FIXED_BYTES) throw new CoreError('bad-message', 'hello too short');
	const view = viewOf(message);
	const extLength = view.getUint16(HELLO_FIXED_BYTES - 2);
	if (extLength > MAX_EXTENSION_BYTES || message.length !== HELLO_FIXED_BYTES + extLength) {
		throw new CoreError('bad-message', 'hello length');
	}
	return {
		flags: view.getUint16(2),
		nonce: message.subarray(4, 4 + NONCE_BYTES),
		publicKey: message.subarray(4 + NONCE_BYTES, 4 + NONCE_BYTES + XWING_PUBLIC_KEY_BYTES),
		extensions: message.subarray(HELLO_FIXED_BYTES)
	};
}

function encodeInitBody(nonce: Uint8Array, enc: Uint8Array): Bytes {
	const out = new Uint8Array(INIT_FIXED_BYTES);
	out[0] = PROTOCOL_VERSION;
	out[1] = MESSAGE_INIT;
	out.set(nonce, 4);
	out.set(enc, 4 + NONCE_BYTES);
	return out;
}

function parseInit(message: Bytes): Init {
	if (message[1] !== MESSAGE_INIT) throw new CoreError('unexpected-message', 'expected init');
	if (message.length < INIT_FIXED_BYTES + CONFIRM_BYTES)
		throw new CoreError('bad-message', 'init too short');
	const view = viewOf(message);
	const extLength = view.getUint16(INIT_FIXED_BYTES - 2);
	if (
		extLength > MAX_EXTENSION_BYTES ||
		message.length !== INIT_FIXED_BYTES + extLength + CONFIRM_BYTES
	) {
		throw new CoreError('bad-message', 'init length');
	}
	const bodyEnd = INIT_FIXED_BYTES + extLength;
	return {
		flags: view.getUint16(2),
		nonce: message.subarray(4, 4 + NONCE_BYTES),
		enc: message.subarray(4 + NONCE_BYTES, 4 + NONCE_BYTES + XWING_ENC_BYTES),
		extensions: message.subarray(INIT_FIXED_BYTES, bodyEnd),
		body: message.subarray(0, bodyEnd),
		confirm: message.subarray(bodyEnd)
	};
}

function parseAccept(message: Bytes): Bytes {
	if (message[1] !== MESSAGE_ACCEPT) throw new CoreError('unexpected-message', 'expected accept');
	if (message.length !== ACCEPT_BYTES) throw new CoreError('bad-message', 'accept length');
	return message.subarray(2);
}

// --- The key schedule (§5). ---

/** Every secret of one handshake, as raw bytes. Only test vectors should look at these. */
export interface KeyMaterial {
	transcriptHash: Bytes;
	session: Bytes;
	senderConfirm: Bytes;
	hostConfirm: Bytes;
	signalS2H: Bytes;
	signalH2S: Bytes;
	controlS2H: Bytes;
	controlH2S: Bytes;
	fileBase: Bytes;
	verificationCode: Bytes;
}

export async function deriveKeyMaterial(
	hello: Uint8Array,
	initBody: Uint8Array,
	secret: Uint8Array<ArrayBuffer>,
	exported: Uint8Array<ArrayBuffer>
): Promise<KeyMaterial> {
	const transcriptHash = await labeledHash('transcript', hello, initBody);
	const session = await kdf(secret, exported, 'session', transcriptHash);
	const base = await importHkdfKey(session);
	const sub = (purpose: string) => kdfFromKey(base, purpose);
	const [
		senderConfirm,
		hostConfirm,
		signalS2H,
		signalH2S,
		controlS2H,
		controlH2S,
		fileBase,
		verificationCode
	] = await Promise.all([
		sub('sender confirm'),
		sub('host confirm'),
		sub('signal s2h'),
		sub('signal h2s'),
		sub('control s2h'),
		sub('control h2s'),
		sub('file base'),
		sub('verification code')
	]);
	return {
		transcriptHash,
		session,
		senderConfirm,
		hostConfirm,
		signalS2H,
		signalH2S,
		controlS2H,
		controlH2S,
		fileBase,
		verificationCode
	};
}

/** The keys a transfer session needs for one data channel attachment. Use them for one attachment only. */
export interface SessionKeys {
	readonly role: Role;
	readonly controlSend: CryptoKey;
	readonly controlReceive: CryptoKey;
	/** HKDF base for the file keys. */
	readonly fileBase: CryptoKey;
}

/** The outcome of a successful handshake. */
export interface EstablishedSession {
	readonly role: Role;
	/** Hand these to the sender or receiver session with attach(). */
	readonly keys: SessionKeys;
	/** Seals and opens the WebRTC setup messages. */
	readonly signal: SignalChannel;
	/** Public: identifies this handshake (for logs and tests), reveals nothing secret. */
	readonly transcriptHash: Bytes;
}

async function establish(material: KeyMaterial, role: Role): Promise<EstablishedSession> {
	const host = role === 'host';
	const [signalSend, signalReceive, controlSend, controlReceive, fileBase] = await Promise.all([
		importAesKey(host ? material.signalH2S : material.signalS2H, 'encrypt'),
		importAesKey(host ? material.signalS2H : material.signalH2S, 'decrypt'),
		importAesKey(host ? material.controlH2S : material.controlS2H, 'encrypt'),
		importAesKey(host ? material.controlS2H : material.controlH2S, 'decrypt'),
		importHkdfKey(material.fileBase)
	]);
	const transcriptHash = material.transcriptHash;
	wipe(material);
	return {
		role,
		keys: { role, controlSend, controlReceive, fileBase },
		signal: createSignalChannel(signalSend, signalReceive),
		transcriptHash
	};
}

/** Best effort: JavaScript can't guarantee a secret leaves memory, but it needn't linger in these arrays. */
function wipe(material: KeyMaterial): void {
	for (const [name, value] of Object.entries(material))
		if (name !== 'transcriptHash') value.fill(0);
}

async function confirmation(raw: Bytes, transcriptHash: Bytes): Promise<Bytes> {
	const key = await importHmacKey(raw, 'sign');
	return new Uint8Array(await crypto.subtle.sign('HMAC', key, transcriptHash));
}

/** Constant-time: WebCrypto's HMAC verify compares the tags. */
async function verifyConfirmation(raw: Bytes, transcriptHash: Bytes, tag: Bytes): Promise<boolean> {
	const key = await importHmacKey(raw, 'verify');
	return crypto.subtle.verify('HMAC', key, tag, transcriptHash);
}

// --- The host's half. ---

interface HostPending {
	nonce: Bytes;
	hello: Bytes;
	established: boolean;
}

/**
 * The host's handshake. Call hello() to start (or restart) a handshake, send the string to the sender, and
 * pass the sender's init to receiveInit().
 */
export class HostHandshake {
	readonly #identity: HostIdentity;
	#pending: HostPending | null = null;

	constructor(identity: HostIdentity) {
		this.#identity = identity;
	}

	/**
	 * Starts a new handshake with a fresh nonce, abandoning any earlier one. `nonce` is for test vectors
	 * only.
	 */
	hello(options?: { nonce?: Uint8Array }): string {
		const nonce = copyBytes(options?.nonce ?? randomBytes(NONCE_BYTES));
		if (nonce.length !== NONCE_BYTES)
			throw new CoreError('invalid-argument', 'nonce must be 32 bytes');
		const hello = encodeHello(nonce, this.#identity.publicKey);
		this.#pending = { nonce, hello, established: false };
		return encodeRoomData(hello);
	}

	/**
	 * Checks the sender's init. On success returns the accept string to send and the established session.
	 * Throws CoreError: `stale-handshake` (an init for an older hello: ignore it), `confirmation-failed`
	 * (kick that peer), `unexpected-message`, `bad-message` or `unsupported-version`.
	 */
	async receiveInit(data: string): Promise<{ accept: string; session: EstablishedSession }> {
		try {
			return await this.#receiveInit(data);
		} catch (error) {
			throw asCoreError(error, 'confirmation-failed');
		}
	}

	async #receiveInit(data: string): Promise<{ accept: string; session: EstablishedSession }> {
		const pending = this.#pending;
		const init = parseInit(decodeRoomData(data));
		if (pending === null) throw new CoreError('unexpected-message', 'no hello sent');
		if (!equalBytes(init.nonce, pending.nonce)) throw new CoreError('stale-handshake');
		if (pending.established) throw new CoreError('unexpected-message', 'already established');

		const { suite } = hpke();
		const info = hpkeInfo(this.#identity.link.pin, pending.nonce);
		let exported: Bytes;
		try {
			const context = await suite.createRecipientContext({
				recipientKey: this.#identity.privateKey,
				enc: copyBytes(init.enc),
				info
			});
			exported = new Uint8Array(await context.export(EXPORTER_CONTEXT, 32));
		} catch (error) {
			// The same error as a wrong confirmation, so a failed decapsulation reveals nothing more.
			throw new CoreError('confirmation-failed', undefined, { cause: error });
		}
		const material = await deriveKeyMaterial(
			pending.hello,
			init.body,
			this.#identity.link.secret,
			exported
		);
		exported.fill(0);
		if (
			!(await verifyConfirmation(
				material.senderConfirm,
				material.transcriptHash,
				copyBytes(init.confirm)
			))
		) {
			wipe(material);
			throw new CoreError('confirmation-failed');
		}
		if (this.#pending !== pending)
			throw new CoreError('stale-handshake', 'a newer hello was sent meanwhile');
		if (pending.established) throw new CoreError('unexpected-message', 'already established');
		pending.established = true;
		const hostConfirm = await confirmation(material.hostConfirm, material.transcriptHash);
		const accept = new Uint8Array(ACCEPT_BYTES);
		accept[0] = PROTOCOL_VERSION;
		accept[1] = MESSAGE_ACCEPT;
		accept.set(hostConfirm, 2);
		return { accept: encodeRoomData(accept), session: await establish(material, 'host') };
	}
}

// --- The sender's half. ---

interface SenderPending {
	material: KeyMaterial;
}

/**
 * The sender's handshake. Pass every hello to receiveHello() and send back the init it returns; pass the
 * accept to receiveAccept().
 */
export class SenderHandshake {
	readonly #link: LinkParts;
	#pending: SenderPending | null = null;
	#epoch = 0;

	constructor(link: LinkParts) {
		this.#link = { pin: copyBytes(link.pin), secret: copyBytes(link.secret) };
	}

	/**
	 * Answers a hello with an init string, abandoning any older handshake. `eseed` (64 bytes of
	 * encapsulation randomness) is for test vectors only. Throws CoreError: `pin-mismatch` (the key isn't
	 * the link's: the server may be attacking), `stale-handshake` (a newer hello arrived meanwhile),
	 * `bad-message`, `unexpected-message` or `unsupported-version`.
	 */
	async receiveHello(data: string, options?: { eseed?: Uint8Array }): Promise<string> {
		const epoch = ++this.#epoch;
		this.#pending = null;
		try {
			return await this.#receiveHello(data, epoch, options?.eseed);
		} catch (error) {
			throw asCoreError(error, 'bad-message');
		}
	}

	async #receiveHello(data: string, epoch: number, eseed: Uint8Array | undefined): Promise<string> {
		const helloBytes = decodeRoomData(data);
		const hello = parseHello(helloBytes);
		if (!equalBytes(await pinFor(hello.publicKey), this.#link.pin))
			throw new CoreError('pin-mismatch');
		if (eseed !== undefined && eseed.length !== XWING_ESEED_BYTES) {
			throw new CoreError('invalid-argument', 'eseed must be 64 bytes');
		}

		const { kem, suite } = hpke();
		let enc: Bytes;
		let exported: Bytes;
		try {
			const recipientPublicKey = await kem.deserializePublicKey(hello.publicKey);
			const context = await suite.createSenderContext({
				recipientPublicKey,
				info: hpkeInfo(this.#link.pin, hello.nonce),
				...(eseed === undefined ? {} : { ekm: copyBytes(eseed).buffer })
			});
			enc = new Uint8Array(context.enc);
			exported = new Uint8Array(await context.export(EXPORTER_CONTEXT, 32));
		} catch (error) {
			// Only a key that matches the pin gets here, so this is a host sending a malformed key.
			throw new CoreError('bad-message', 'encapsulation failed', { cause: error });
		}
		const body = encodeInitBody(hello.nonce, enc);
		const material = await deriveKeyMaterial(helloBytes, body, this.#link.secret, exported);
		exported.fill(0);
		const confirm = await confirmation(material.senderConfirm, material.transcriptHash);
		if (epoch !== this.#epoch) {
			wipe(material);
			throw new CoreError('stale-handshake', 'a newer hello arrived meanwhile');
		}
		this.#pending = { material };
		return encodeRoomData(concat(body, confirm));
	}

	/**
	 * Checks the host's accept and returns the established session. Throws CoreError:
	 * `confirmation-failed`, `unexpected-message`, `bad-message` or `unsupported-version`.
	 */
	async receiveAccept(data: string): Promise<EstablishedSession> {
		try {
			const tag = parseAccept(decodeRoomData(data));
			const pending = this.#pending;
			if (pending === null) throw new CoreError('unexpected-message', 'no handshake in progress');
			const { material } = pending;
			if (
				!(await verifyConfirmation(material.hostConfirm, material.transcriptHash, copyBytes(tag)))
			) {
				throw new CoreError('confirmation-failed');
			}
			if (this.#pending !== pending) throw new CoreError('stale-handshake');
			this.#pending = null;
			return await establish(material, 'sender');
		} catch (error) {
			throw asCoreError(error, 'confirmation-failed');
		}
	}
}
