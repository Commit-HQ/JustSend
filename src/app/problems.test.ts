import { describe, expect, it } from 'vitest';
import type { CoreErrorCode } from '../core';
import type { RoomErrorCode, SignalingEnd } from '../net';
import type { Problem } from '../ui/view';
import {
	CONNECTION_LOST,
	hostProblemForEnd,
	isConnectionNotice,
	noticeForRetrying,
	problemForFailure,
	senderCanRetry,
	senderProblemForEnd
} from './problems';

const NOW = Date.UTC(2026, 11, 19, 15, 30);
const MIDNIGHT = Date.UTC(2026, 11, 20);
const error = (code: RoomErrorCode): SignalingEnd => ({ kind: 'error', code });
const closed = (code: number): SignalingEnd => ({ kind: 'closed', code });

describe('the sender’s problems from the Room', () => {
	const cases: [SignalingEnd, Problem][] = [
		[error('no-host'), { kind: 'link-ended' }],
		[error('busy'), { kind: 'link-busy' }],
		[error('expired'), { kind: 'expired' }],
		[error('host-gone'), { kind: 'link-ended' }],
		[error('capacity'), { kind: 'busy-today', resetsAt: MIDNIGHT }],
		[error('rate-limited'), { kind: 'server-unreachable' }],
		[closed(4000), { kind: 'stopped', by: 'them' }],
		[closed(4002), { kind: 'link-ended' }],
		[closed(4003), { kind: 'expired' }],
		[
			{ kind: 'unavailable', health: 'busy' },
			{ kind: 'busy-today', resetsAt: MIDNIGHT }
		],
		[{ kind: 'unavailable', health: 'offline' }, { kind: 'offline' }]
	];
	for (const [end, problem] of cases) {
		it(`${JSON.stringify(end)} is ${problem.kind}`, () => {
			expect(senderProblemForEnd(end, NOW)).toEqual(problem);
		});
	}

	it('says something went wrong, with a detail, for what shouldn’t happen', () => {
		for (const end of [error('bad-message'), closed(4001), closed(4004)]) {
			const problem = senderProblemForEnd(end, NOW);
			expect(problem.kind).toBe('failed');
			expect(problem.kind === 'failed' && problem.detail).toBeTruthy();
		}
		expect(senderProblemForEnd({ kind: 'unavailable', health: 'failed' }, NOW).kind).toBe('failed');
	});
});

describe('the host’s problems from the Room', () => {
	it('maps the room’s end to why the link ended', () => {
		expect(hostProblemForEnd(error('expired'), NOW)).toEqual({ kind: 'expired' });
		expect(hostProblemForEnd(closed(4003), NOW)).toEqual({ kind: 'expired' });
		expect(hostProblemForEnd(error('capacity'), NOW)).toEqual({
			kind: 'busy-today',
			resetsAt: MIDNIGHT
		});
		expect(hostProblemForEnd(error('rate-limited'), NOW)).toEqual({ kind: 'server-unreachable' });
		expect(hostProblemForEnd(error('host-gone'), NOW).kind).toBe('failed');
		expect(hostProblemForEnd(error('room-taken'), NOW).kind).toBe('failed');
		expect(hostProblemForEnd(closed(4000), NOW)).toEqual({ kind: 'stopped', by: 'you' });
		expect(hostProblemForEnd({ kind: 'unavailable', health: 'offline' }, NOW)).toEqual({
			kind: 'offline'
		});
		expect(hostProblemForEnd({ kind: 'unavailable', health: 'busy' }, NOW).kind).toBe('busy-today');
	});
});

describe('problems from the transfer', () => {
	it('maps storage errors to what the person can do about them', () => {
		expect(problemForFailure('storage-full')).toEqual({ kind: 'storage-full' });
		expect(problemForFailure('refused')).toEqual({ kind: 'storage-full' });
		expect(problemForFailure('permission-lost')).toEqual({ kind: 'permission-lost' });
	});

	it('treats a key that isn’t the link’s as an ended link, with a detail for developers', () => {
		const problem = problemForFailure('pin-mismatch');
		expect(problem.kind).toBe('link-ended');
		expect(problem.kind === 'link-ended' && problem.detail).toContain('pin-mismatch');
	});

	it('keeps the code of anything else as the detail', () => {
		const codes: CoreErrorCode[] = ['auth-failed', 'peer-error', 'unknown-transfer', 'io'];
		for (const code of codes)
			expect(problemForFailure(code)).toEqual({ kind: 'failed', detail: code });
	});
});

describe('what can be retried', () => {
	it('offers Try again only where trying again can help', () => {
		const retry: Problem[] = [
			{ kind: 'cant-connect' },
			{ kind: 'busy-today', resetsAt: MIDNIGHT },
			{ kind: 'offline' },
			{ kind: 'server-unreachable' },
			{ kind: 'not-answering' },
			{ kind: 'link-busy' },
			{ kind: 'storage-full' },
			{ kind: 'permission-lost' },
			{ kind: 'failed' }
		];
		const final: Problem[] = [
			{ kind: 'link-invalid' },
			{ kind: 'link-ended' },
			{ kind: 'expired' },
			{ kind: 'stopped', by: 'you' },
			{ kind: 'stopped', by: 'them' },
			{ kind: 'unsupported', what: 'webrtc' }
		];
		for (const problem of retry) expect(senderCanRetry(problem), problem.kind).toBe(true);
		for (const problem of final) expect(senderCanRetry(problem), problem.kind).toBe(false);
	});

	it('knows which notices a working connection makes obsolete', () => {
		expect(isConnectionNotice({ kind: 'cant-connect' })).toBe(true);
		expect(isConnectionNotice({ kind: 'offline' })).toBe(true);
		expect(isConnectionNotice({ kind: 'server-unreachable' })).toBe(true);
		expect(isConnectionNotice({ kind: 'failed', detail: CONNECTION_LOST })).toBe(true);
		expect(isConnectionNotice({ kind: 'failed', detail: 'io' })).toBe(false);
		expect(isConnectionNotice({ kind: 'permission-lost' })).toBe(false);
		expect(isConnectionNotice(null)).toBe(false);
	});
});

describe('the notice while the Room can’t be reached', () => {
	it('says offline only when no direct connection carries the files', () => {
		expect(noticeForRetrying('offline', false)).toEqual({ kind: 'offline' });
		expect(noticeForRetrying('offline', true)).toEqual({ kind: 'server-unreachable' });
		for (const health of ['ok', 'busy'] as const) {
			expect(noticeForRetrying(health, false)).toEqual({ kind: 'server-unreachable' });
			expect(noticeForRetrying(health, true)).toEqual({ kind: 'server-unreachable' });
		}
	});
});
