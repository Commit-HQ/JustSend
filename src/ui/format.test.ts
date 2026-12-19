import { describe, expect, it } from 'vitest';
import {
	formatBytes,
	formatClock,
	formatExpiry,
	formatRetryAfter,
	formatSpeed,
	formatTimeLeft,
	nextUtcMidnight,
	percent
} from './format';

const en = { locale: 'en-GB', timeZone: 'Europe/Zagreb' };

describe('formatBytes', () => {
	it('uses decimal units like the operating system', () => {
		expect(formatBytes(0, en)).toBe('0 B');
		expect(formatBytes(999, en)).toBe('999 B');
		expect(formatBytes(1000, en)).toBe('1 KB');
		expect(formatBytes(980_000, en)).toBe('980 KB');
		expect(formatBytes(1_234_567, en)).toBe('1.2 MB');
		expect(formatBytes(42_400_000, en)).toBe('42 MB');
		expect(formatBytes(1_200_000_000, en)).toBe('1.2 GB');
		expect(formatBytes(3.4e12, en)).toBe('3.4 TB');
	});

	it('never shows "1000 KB"', () => {
		expect(formatBytes(999_600, en)).toBe('1 MB');
		expect(formatBytes(999_999_999, en)).toBe('1 GB');
	});

	it('rounds to a whole number from 10', () => {
		expect(formatBytes(9_940, en)).toBe('9.9 KB');
		expect(formatBytes(9_960, en)).toBe('10 KB');
		expect(formatBytes(12_345, en)).toBe('12 KB');
	});

	it('treats nonsense as nothing', () => {
		expect(formatBytes(-5, en)).toBe('0 B');
		expect(formatBytes(Number.NaN, en)).toBe('0 B');
	});

	it('writes decimals the way the locale does', () => {
		expect(formatBytes(1_200_000_000, { locale: 'hr' })).toBe('1,2 GB');
	});
});

describe('formatSpeed', () => {
	it('is bytes per second', () => {
		expect(formatSpeed(42_000_000, en)).toBe('42 MB/s');
		expect(formatSpeed(850_000, en)).toBe('850 KB/s');
	});
});

describe('formatTimeLeft', () => {
	it('is plain and approximate', () => {
		expect(formatTimeLeft(null)).toBe('');
		expect(formatTimeLeft(5)).toBe('less than a minute');
		expect(formatTimeLeft(70)).toBe('about a minute');
		expect(formatTimeLeft(185)).toBe('about 3 minutes');
		expect(formatTimeLeft(54 * 60)).toBe('about 54 minutes');
		expect(formatTimeLeft(58 * 60)).toBe('about an hour');
		expect(formatTimeLeft(2.2 * 3600)).toBe('about 2 hours');
		expect(formatTimeLeft(80 * 3600)).toBe('about 3 days');
	});

	it('has nothing to say about nonsense', () => {
		expect(formatTimeLeft(-1)).toBe('');
		expect(formatTimeLeft(Number.POSITIVE_INFINITY)).toBe('');
	});
});

describe('percent', () => {
	it('rounds down and only reaches 100 when done', () => {
		expect(percent(0, 0)).toBe(0);
		expect(percent(1, 3)).toBe(33);
		expect(percent(999, 1000)).toBe(99);
		expect(percent(1000, 1000)).toBe(100);
		expect(percent(2000, 1000)).toBe(100);
	});
});

describe('times', () => {
	// 19 December 2026, 12:00 in Zagreb (UTC+1).
	const noon = Date.UTC(2026, 11, 19, 11, 0);

	it('formats the clock as the locale does', () => {
		expect(formatClock(noon, en)).toBe('12:00');
		expect(formatClock(noon, { locale: 'en-US', timeZone: 'America/New_York' })).toBe('6:00 AM');
	});

	it('says until when a link works', () => {
		expect(formatExpiry(noon + 2 * 3600_000 + 5 * 60_000, noon, en)).toBe('Link works until 14:05');
		expect(formatExpiry(noon + 26 * 3600_000 + 5 * 60_000, noon, en)).toBe(
			'Link works until 14:05 tomorrow'
		);
		expect(formatExpiry(noon + 50 * 3600_000, noon, en)).toBe(
			'Link works until 14:00 on Monday 21 December'
		);
		expect(formatExpiry(noon - 1, noon, en)).toBe('This link has expired');
	});

	it('finds the next 00:00 UTC', () => {
		expect(nextUtcMidnight(noon)).toBe(Date.UTC(2026, 11, 20));
		expect(nextUtcMidnight(Date.UTC(2026, 11, 31, 23, 59))).toBe(Date.UTC(2027, 0, 1));
		expect(nextUtcMidnight(Date.UTC(2026, 11, 20))).toBe(Date.UTC(2026, 11, 21));
	});

	it('says when to try again, in local time', () => {
		const reset = nextUtcMidnight(noon);
		expect(formatRetryAfter(reset, noon, en)).toBe('Try again after 01:00 tomorrow');
		expect(
			formatRetryAfter(reset, noon, { locale: 'en-US', timeZone: 'America/Los_Angeles' })
		).toBe('Try again after 4:00 PM');
		expect(formatRetryAfter(noon - 1, noon, en)).toBe('Try again now');
	});
});
