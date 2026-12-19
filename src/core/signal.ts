// Sealed signaling: WebRTC setup messages through the Room under the session's signal keys (§6).
import { type Bytes, counterNonce, readU64, viewOf, writeU64 } from './encoding';
import { CoreError, asCoreError } from './errors';
import { MAX_SIGNAL_PAYLOAD_BYTES, PROTOCOL_VERSION, TAG_BYTES } from './limits';
import { MESSAGE_SIGNAL, decodeRoomData, encodeRoomData } from './room';

const HEADER_BYTES = 10;

/** Seals and opens one direction pair of signal messages. Create it from an established session. */
export interface SignalChannel {
	/** Encrypts a payload of at most 44,000 bytes into a Room `data` string. */
	seal(payload: Uint8Array): Promise<string>;
	/**
	 * Decrypts the next message from the peer. Throws CoreError: `replayed`, `out-of-order`,
	 * `auth-failed`, `bad-message` or `unsupported-version`. A rejected message doesn't advance the counter.
	 */
	open(data: string): Promise<Bytes>;
}

export function createSignalChannel(sendKey: CryptoKey, receiveKey: CryptoKey): SignalChannel {
	let sendCounter = 0;
	let receiveCounter = 0;
	// Calls are chained so results come back in call order, whatever WebCrypto does underneath.
	let sendChain: Promise<unknown> = Promise.resolve();
	let receiveChain: Promise<unknown> = Promise.resolve();

	async function sealNow(payload: Uint8Array): Promise<string> {
		if (payload.length > MAX_SIGNAL_PAYLOAD_BYTES) {
			throw new CoreError('invalid-argument', 'signal payload too large');
		}
		const counter = sendCounter++;
		const header = new Uint8Array(HEADER_BYTES);
		header[0] = PROTOCOL_VERSION;
		header[1] = MESSAGE_SIGNAL;
		writeU64(viewOf(header), 2, counter);
		const sealed = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: counterNonce(counter), additionalData: header },
			sendKey,
			payload as Uint8Array<ArrayBuffer>
		);
		const message = new Uint8Array(HEADER_BYTES + sealed.byteLength);
		message.set(header);
		message.set(new Uint8Array(sealed), HEADER_BYTES);
		return encodeRoomData(message);
	}

	async function openNow(data: string): Promise<Bytes> {
		const message = decodeRoomData(data);
		if (message[1] !== MESSAGE_SIGNAL) throw new CoreError('unexpected-message', 'not a signal');
		if (message.length < HEADER_BYTES + TAG_BYTES) throw new CoreError('bad-message', 'too short');
		const counter = readU64(viewOf(message), 2);
		if (counter === null) throw new CoreError('bad-message', 'counter out of range');
		if (counter < receiveCounter) throw new CoreError('replayed');
		if (counter > receiveCounter) throw new CoreError('out-of-order');
		let plain: ArrayBuffer;
		try {
			plain = await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv: counterNonce(counter),
					additionalData: message.subarray(0, HEADER_BYTES)
				},
				receiveKey,
				message.subarray(HEADER_BYTES)
			);
		} catch (error) {
			throw new CoreError('auth-failed', undefined, { cause: error });
		}
		receiveCounter++;
		return new Uint8Array(plain);
	}

	return {
		seal(payload) {
			const result = sendChain.then(() => sealNow(payload));
			sendChain = result.catch(() => undefined);
			return result.catch((error: unknown) => {
				throw asCoreError(error, 'bad-message');
			});
		},
		open(data) {
			const result = receiveChain.then(() => openNow(data));
			receiveChain = result.catch(() => undefined);
			return result.catch((error: unknown) => {
				throw asCoreError(error, 'bad-message');
			});
		}
	};
}
