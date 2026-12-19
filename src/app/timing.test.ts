import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Timeout } from './timing';

describe('a Timeout', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('runs once, and is pending only until it does', () => {
		const timeout = new Timeout();
		const run = vi.fn();
		timeout.set(1_000, run);
		expect(timeout.pending).toBe(true);
		vi.advanceTimersByTime(999);
		expect(run).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(run).toHaveBeenCalledTimes(1);
		expect(timeout.pending).toBe(false);
		vi.advanceTimersByTime(10_000);
		expect(run).toHaveBeenCalledTimes(1);
	});

	it('never runs once cleared', () => {
		const timeout = new Timeout();
		const run = vi.fn();
		timeout.set(1_000, run);
		timeout.clear();
		expect(timeout.pending).toBe(false);
		vi.advanceTimersByTime(10_000);
		expect(run).not.toHaveBeenCalled();
	});

	it('replaces what was pending when set again', () => {
		const timeout = new Timeout();
		const first = vi.fn();
		const second = vi.fn();
		timeout.set(1_000, first);
		timeout.set(2_000, second);
		vi.advanceTimersByTime(10_000);
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledTimes(1);
	});

	it('is no longer pending while it runs, so it can set itself again', () => {
		const timeout = new Timeout();
		const seen: boolean[] = [];
		const run = () => {
			seen.push(timeout.pending);
			if (seen.length < 3) timeout.set(1_000, run);
		};
		timeout.set(1_000, run);
		vi.advanceTimersByTime(10_000);
		expect(seen).toEqual([false, false, false]);
		expect(timeout.pending).toBe(false);
	});
});
