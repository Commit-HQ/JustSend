import { describe, expect, it } from 'vitest';
import { parseServerFrame } from './frames';

const parse = (frame: unknown) => parseServerFrame(JSON.stringify(frame));

describe('the Room’s frames', () => {
	it('parse claimed and joined, keeping only what RTCPeerConnection reads of the ICE servers', () => {
		expect(
			parse({
				type: 'claimed',
				iceServers: [
					{ urls: 'stun:stun.cloudflare.com:3478', extra: 1 },
					{ urls: ['turn:a', 'turn:b'], username: 'u', credential: 'c' },
					{ urls: 42 },
					'nonsense'
				],
				expiresAt: 1766160000000,
				peer: null
			})
		).toEqual({
			type: 'claimed',
			iceServers: [
				{ urls: 'stun:stun.cloudflare.com:3478' },
				{ urls: ['turn:a', 'turn:b'], username: 'u', credential: 'c' }
			],
			expiresAt: 1766160000000,
			peer: null,
			returning: false
		});
		// A sender back on a new connection while the host was away; `returning` without a peer means nothing.
		expect(
			parse({ type: 'claimed', iceServers: [], expiresAt: 1, peer: 'k3J9xQ2a', returning: true })
		).toMatchObject({ peer: 'k3J9xQ2a', returning: true });
		expect(
			parse({ type: 'claimed', iceServers: [], expiresAt: 1, peer: null, returning: true })
		).toMatchObject({ peer: null, returning: false });
		expect(
			parse({ type: 'claimed', iceServers: [], expiresAt: 1, peer: 'k3J9xQ2a', returning: 'yes' })
		).toMatchObject({ returning: false });
		expect(
			parse({ type: 'joined', peerId: 'k3J9xQ2a', iceServers: [], hostPresent: false })
		).toEqual({ type: 'joined', peerId: 'k3J9xQ2a', iceServers: [], hostPresent: false });
	});

	it('parse the comings and goings, signals and errors', () => {
		expect(parse({ type: 'peer-joined', peer: 'k3J9xQ2a' })).toEqual({
			type: 'peer-joined',
			peer: 'k3J9xQ2a',
			returning: false
		});
		expect(parse({ type: 'peer-joined', peer: 'k3J9xQ2a', returning: true })).toEqual({
			type: 'peer-joined',
			peer: 'k3J9xQ2a',
			returning: true
		});
		// Only a literal true counts.
		expect(parse({ type: 'peer-joined', peer: 'k3J9xQ2a', returning: 'yes' })).toMatchObject({
			returning: false
		});
		expect(parse({ type: 'peer-left', peer: 'k3J9xQ2a' })?.type).toBe('peer-left');
		expect(parse({ type: 'signal', from: 'host', data: 'AQE' })).toEqual({
			type: 'signal',
			from: 'host',
			data: 'AQE'
		});
		expect(parse({ type: 'host-left' })).toEqual({ type: 'host-left' });
		expect(parse({ type: 'host-back' })).toEqual({ type: 'host-back' });
		expect(parse({ type: 'error', code: 'busy', message: 'x' })).toEqual({
			type: 'error',
			code: 'busy'
		});
	});

	it('ignore anything the contract doesn’t define, without throwing', () => {
		for (const text of ['pong', '', '{', '[]', 'null', '"claimed"']) {
			expect(parseServerFrame(text)).toBeNull();
		}
		const bad = [
			{ type: 'claimed', iceServers: [], expiresAt: 'soon', peer: null },
			{ type: 'claimed', iceServers: [], expiresAt: 1, peer: 'not-8' },
			{ type: 'joined', peerId: 'k3J9xQ2a', iceServers: {}, hostPresent: true },
			{ type: 'joined', peerId: 'k3J9xQ2a', iceServers: [], hostPresent: 'yes' },
			{ type: 'peer-joined', peer: '../../..' },
			{ type: 'signal', from: 'host', data: 7 },
			{ type: 'error', code: 'made-up' },
			{ type: 'surprise' }
		];
		for (const frame of bad) expect(parse(frame), JSON.stringify(frame)).toBeNull();
	});
});
