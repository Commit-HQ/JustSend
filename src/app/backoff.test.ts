import { describe, expect, it } from 'vitest';
import { backoffDelay, LINK_BACKOFF, SOCKET_BACKOFF } from './backoff';

const middle = () => 0.5;

describe('the backoff schedule', () => {
	it('doubles from the base up to the cap', () => {
		const waits = Array.from({ length: 8 }, (_, attempt) =>
			backoffDelay(attempt, SOCKET_BACKOFF, middle)
		);
		expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
	});

	it('spreads each wait by up to the jitter either way, and never past the cap', () => {
		expect(backoffDelay(0, SOCKET_BACKOFF, () => 0)).toBe(800);
		expect(backoffDelay(0, SOCKET_BACKOFF, () => 0.999_999)).toBe(1_200);
		expect(backoffDelay(20, SOCKET_BACKOFF, () => 0.999_999)).toBe(30_000);
		expect(backoffDelay(20, SOCKET_BACKOFF, () => 0)).toBe(24_000);
	});

	it('copes with nonsense attempts', () => {
		expect(backoffDelay(-3, LINK_BACKOFF, middle)).toBe(2_000);
		expect(backoffDelay(1e9, LINK_BACKOFF, middle)).toBe(20_000);
		expect(backoffDelay(2.7, LINK_BACKOFF, middle)).toBe(8_000);
	});

	it('keeps reconnection tries within about three minutes of each other at most', () => {
		for (let attempt = 0; attempt < 50; attempt++) {
			expect(backoffDelay(attempt, LINK_BACKOFF)).toBeLessThanOrEqual(20_000);
			expect(backoffDelay(attempt, SOCKET_BACKOFF)).toBeGreaterThan(0);
		}
	});
});
