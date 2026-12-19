import { describe, expect, it } from 'vitest';
import { codeFor, toSinkError } from './errors';
import { SinkError } from '../core/sink';
import { checkQuota, safetyMargin } from './quota';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

describe('checkQuota', () => {
	it('allows a batch that fits with the margin to spare', () => {
		expect(checkQuota(1 * GiB, { quota: 10 * GiB, usage: 0 })).toEqual({ ok: true });
	});

	it('refuses a batch that does not fit and says how much does', () => {
		const result = checkQuota(10 * GiB, { quota: 10 * GiB, usage: 1 * GiB });
		expect(result).toEqual({
			ok: false,
			reason: 'storage-full',
			availableBytes: 9 * GiB - safetyMargin(10 * GiB)
		});
	});

	it('keeps at least 64 MiB, or 1% of a large quota, free', () => {
		expect(safetyMargin(1 * GiB)).toBe(64 * MiB);
		expect(safetyMargin(100 * GiB)).toBe(1 * GiB);
		expect(checkQuota(1 * GiB - 64 * MiB, { quota: 1 * GiB, usage: 0 })).toEqual({ ok: true });
		expect(checkQuota(1 * GiB - 64 * MiB + 1, { quota: 1 * GiB, usage: 0 }).ok).toBe(false);
	});

	it('never reports negative room', () => {
		expect(checkQuota(1, { quota: 100 * MiB, usage: 99 * MiB })).toEqual({
			ok: false,
			reason: 'storage-full',
			availableBytes: 0
		});
	});

	it('allows anything when the browser gives no estimate', () => {
		expect(checkQuota(Number.MAX_SAFE_INTEGER, null)).toEqual({ ok: true });
		expect(checkQuota(Number.MAX_SAFE_INTEGER, {})).toEqual({ ok: true });
	});

	it('treats a missing usage as none', () => {
		expect(checkQuota(1 * GiB, { quota: 2 * GiB })).toEqual({ ok: true });
	});
});

describe('storage errors', () => {
	it.each([
		['QuotaExceededError', 'storage-full'],
		['NotAllowedError', 'permission-lost'],
		['SecurityError', 'permission-lost'],
		['NotFoundError', 'io'],
		['InvalidStateError', 'io'],
		['TypeError', 'io']
	])('%s means %s', (name, code) => {
		expect(codeFor(name)).toBe(code);
		const error = toSinkError(new DOMException('it broke', name), 'Writing a.txt');
		expect(error).toBeInstanceOf(SinkError);
		expect(error.code).toBe(code);
		expect(error.message).toBe(`Writing a.txt: ${name}: it broke`);
	});

	it('passes a SinkError through unchanged', () => {
		const original = new SinkError('storage-full', 'full');
		expect(toSinkError(original, 'Writing')).toBe(original);
	});

	it('wraps things that are not errors', () => {
		expect(toSinkError('weird', 'Writing').code).toBe('io');
	});
});
