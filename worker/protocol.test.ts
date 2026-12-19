import { describe, expect, it } from 'vitest';
import {
	LIMITS,
	countFrame,
	frameBytes,
	iceServers,
	isRoomId,
	nextAlarm,
	parseHostFrame,
	parseIceServers,
	parseSenderFrame,
	sha256,
	type RoomRow
} from './protocol';

const token = 'A'.repeat(43);

describe('room ids', () => {
	it('are 22 base64url characters', () => {
		expect(isRoomId('abcdefghijklmnopqrstu_')).toBe(true);
		expect(isRoomId('abcdefghijklmnopqrstu')).toBe(false);
		expect(isRoomId('abcdefghijklmnopqrstu_-')).toBe(false);
		expect(isRoomId('abcdefghijklmnopqrstu+')).toBe(false);
	});
});

describe("a host's frames", () => {
	it('must start with a claim carrying a 43-character token', () => {
		expect(parseHostFrame(JSON.stringify({ type: 'claim', token }), false)).toEqual({
			ok: true,
			frame: { type: 'claim', token }
		});
		expect(parseHostFrame(JSON.stringify({ type: 'claim', token: 'short' }), false).ok).toBe(false);
		expect(parseHostFrame(JSON.stringify({ type: 'close' }), false).ok).toBe(false);
	});

	it('never claim twice', () => {
		expect(parseHostFrame(JSON.stringify({ type: 'claim', token }), true).ok).toBe(false);
	});

	it('address signals and kicks to a peer id', () => {
		expect(
			parseHostFrame(JSON.stringify({ type: 'signal', to: 'k3J9xQ2a', data: 'x' }), true)
		).toEqual({
			ok: true,
			frame: { type: 'signal', to: 'k3J9xQ2a', data: 'x' }
		});
		expect(parseHostFrame(JSON.stringify({ type: 'signal', to: 'nope', data: 'x' }), true).ok).toBe(
			false
		);
		expect(
			parseHostFrame(JSON.stringify({ type: 'signal', to: 'k3J9xQ2a', data: 1 }), true).ok
		).toBe(false);
		expect(parseHostFrame(JSON.stringify({ type: 'kick', peer: 'k3J9xQ2a' }), true).ok).toBe(true);
		expect(parseHostFrame(JSON.stringify({ type: 'close', extra: true }), true).ok).toBe(true);
	});

	it('refuse data over 60,000 characters', () => {
		const data = 'x'.repeat(LIMITS.dataChars);
		expect(parseHostFrame(JSON.stringify({ type: 'signal', to: 'k3J9xQ2a', data }), true).ok).toBe(
			true
		);
		expect(
			parseHostFrame(JSON.stringify({ type: 'signal', to: 'k3J9xQ2a', data: `${data}x` }), true).ok
		).toBe(false);
	});

	it('refuse anything that is not a JSON object with a string type', () => {
		for (const text of ['', 'ping', '[]', 'null', '"claim"', '{"type":1}', '{"kind":"claim"}']) {
			expect(parseHostFrame(text, false).ok).toBe(false);
		}
		expect(parseHostFrame('{"type":"dance"}', true).ok).toBe(false);
	});
});

describe("a sender's frames", () => {
	it('must start with a join carrying a token', () => {
		expect(parseSenderFrame(JSON.stringify({ type: 'join', token }), false).ok).toBe(true);
		expect(parseSenderFrame(JSON.stringify({ type: 'join' }), false).ok).toBe(false);
		expect(parseSenderFrame(JSON.stringify({ type: 'signal', data: 'x' }), false).ok).toBe(false);
		expect(parseSenderFrame(JSON.stringify({ type: 'join', token }), true).ok).toBe(false);
	});

	it('signal the host and report one of two events', () => {
		expect(parseSenderFrame(JSON.stringify({ type: 'signal', data: 'x' }), true).ok).toBe(true);
		expect(parseSenderFrame(JSON.stringify({ type: 'report', event: 'ice-ok' }), true).ok).toBe(
			true
		);
		expect(parseSenderFrame(JSON.stringify({ type: 'report', event: 'ice-failed' }), true).ok).toBe(
			true
		);
		expect(parseSenderFrame(JSON.stringify({ type: 'report', event: 'other' }), true).ok).toBe(
			false
		);
		expect(parseSenderFrame(JSON.stringify({ type: 'kick', peer: 'k3J9xQ2a' }), true).ok).toBe(
			false
		);
	});
});

describe('frame sizes', () => {
	it('count UTF-8 bytes', () => {
		expect(frameBytes('abc')).toBe(3);
		expect(frameBytes('é'.repeat(30_000))).toBe(60_000);
		expect(frameBytes('€'.repeat(22_000))).toBe(66_000);
	});
});

describe('frame counting', () => {
	const start = { windowStart: 0, inWindow: 0, total: 0 };

	it('allows 120 frames a minute and refuses the 121st', () => {
		let count = start;
		for (let i = 0; i < LIMITS.framesPerMinute; i++) count = countFrame(count, 1_000)!;
		expect(count.inWindow).toBe(120);
		expect(countFrame(count, 59_999)).toBeNull();
		expect(countFrame(count, 60_000)).toEqual({ windowStart: 60_000, inWindow: 1, total: 121 });
	});

	it('allows 2,000 frames in all', () => {
		let count = { windowStart: 0, inWindow: 0, total: LIMITS.framesTotal - 1 };
		count = countFrame(count, 0)!;
		expect(count.total).toBe(2_000);
		expect(countFrame(count, 120_000)).toBeNull();
	});
});

describe("the Room's alarm", () => {
	const row: RoomRow = {
		tokenHash: 'h',
		createdAt: 0,
		expiresAt: 1_000_000_000,
		hostAwaySince: null
	};
	const away: RoomRow = { ...row, hostAwaySince: 1_000 };
	const grace = 1_000 + LIMITS.hostGraceMs;

	it('rings at the hard end while the host is here', () => {
		expect(nextAlarm(row, null, false)).toBe(row.expiresAt);
		expect(nextAlarm(row, grace, true)).toBe(row.expiresAt);
	});

	it('rings at the end of the grace period while a sender waits for the host', () => {
		expect(nextAlarm(away, row.expiresAt, true)).toBe(grace);
	});

	it('stays where it is when the host is away and nobody waits', () => {
		expect(nextAlarm(away, row.expiresAt, false)).toBe(row.expiresAt);
		expect(nextAlarm(away, grace, false)).toBe(grace);
		expect(nextAlarm(away, null, false)).toBe(row.expiresAt);
	});

	it('never rings after the hard end', () => {
		const late: RoomRow = { ...row, hostAwaySince: row.expiresAt - 1 };
		expect(nextAlarm(late, null, true)).toBe(row.expiresAt);
	});
});

describe('helpers', () => {
	it('hash to 43 base64url characters', async () => {
		expect(await sha256(token)).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(await sha256(token)).toBe(await sha256(token));
	});

	it('accept only a JSON array of ICE servers', () => {
		expect(parseIceServers('[]')).toEqual([]);
		expect(iceServers('[{"urls":"stun:x"}]')).toEqual([{ urls: 'stun:x' }]);
		expect(() => parseIceServers('{}')).toThrow(TypeError);
		expect(() => parseIceServers('nope')).toThrow();
	});
});
