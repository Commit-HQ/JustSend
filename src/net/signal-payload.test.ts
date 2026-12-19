import { describe, expect, it } from 'vitest';
import { decodeSignal, encodeSignal, type SignalPayload } from './signal-payload';
import { checkHealth } from './health';

describe('signal payloads', () => {
	it('round-trip every kind', () => {
		const payloads: SignalPayload[] = [
			{ kind: 'description', type: 'offer', sdp: 'v=0\r\n' },
			{ kind: 'description', type: 'answer', sdp: 'v=0\r\n' },
			{
				kind: 'candidate',
				candidate: 'candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host',
				sdpMid: '0',
				sdpMLineIndex: 0,
				usernameFragment: 'abcd'
			},
			{
				kind: 'candidate',
				candidate: 'candidate:1',
				sdpMid: null,
				sdpMLineIndex: null,
				usernameFragment: null
			},
			{ kind: 'end-of-candidates' }
		];
		for (const payload of payloads) expect(decodeSignal(encodeSignal(payload))).toEqual(payload);
	});

	it('are null when malformed, never an exception', () => {
		const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
		for (const value of [
			null,
			[],
			{ kind: 'description', type: 'pranswer', sdp: '' },
			{ kind: 'description', type: 'offer' },
			{ kind: 'candidate', candidate: 1 },
			{ kind: 'candidate', candidate: 'c', sdpMLineIndex: -1 },
			{ kind: 'candidate', candidate: 'c', sdpMid: 5 },
			{ kind: 'nope' }
		]) {
			expect(decodeSignal(encode(value)), JSON.stringify(value)).toBeNull();
		}
		expect(decodeSignal(new Uint8Array([0xff, 0xfe]))).toBeNull();
		expect(decodeSignal(new TextEncoder().encode('{'))).toBeNull();
	});
});

describe('the health check', () => {
	const answer = (status: number) => () => Promise.resolve(new Response(null, { status }));

	it('tells busy today from offline from up', async () => {
		expect(await checkHealth(answer(204))).toBe('ok');
		expect(await checkHealth(answer(503))).toBe('busy');
		expect(await checkHealth(answer(429))).toBe('busy');
		expect(await checkHealth(answer(500))).toBe('ok');
		expect(await checkHealth(() => Promise.reject(new TypeError('Failed to fetch')))).toBe(
			'offline'
		);
	});

	it('asks /api/health without caching or credentials', async () => {
		let asked: [string, RequestInit | undefined] | null = null;
		await checkHealth((input, init) => {
			asked = [input, init];
			return Promise.resolve(new Response(null, { status: 204 }));
		});
		expect(asked).toEqual(['/api/health', { cache: 'no-store', credentials: 'omit' }]);
	});
});
