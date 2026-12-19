// What each thing that can go wrong means for the person, on each page. Pure, so every mapping is tested.

import type { CoreErrorCode } from '../core';
import type { Health, SignalingEnd } from '../net';
import { nextUtcMidnight } from '../ui/format';
import type { Problem } from '../ui/view';

const busyToday = (now: number): Problem => ({
	kind: 'busy-today',
	resetsAt: nextUtcMidnight(now)
});

/** The sender's signaling stopped for good. */
export function senderProblemForEnd(end: SignalingEnd, now: number = Date.now()): Problem {
	switch (end.kind) {
		case 'error':
			switch (end.code) {
				case 'no-host':
				case 'host-gone':
					return { kind: 'link-ended' };
				case 'busy':
					return { kind: 'link-busy' };
				case 'expired':
					return { kind: 'expired' };
				case 'capacity':
					return busyToday(now);
				case 'rate-limited':
					// The client reconnects after one by itself, so this is only a fallback: not "busy today",
					// which would send the person away until tomorrow for a pause of seconds.
					return { kind: 'server-unreachable' };
				default:
					return { kind: 'failed', detail: `room error: ${end.code}` };
			}
		case 'closed':
			switch (end.code) {
				case 4000:
					return { kind: 'stopped', by: 'them' };
				case 4002:
					return { kind: 'link-ended' };
				case 4003:
					return { kind: 'expired' };
				default:
					return { kind: 'failed', detail: `room closed the socket: ${end.code}` };
			}
		case 'unavailable':
			return unavailable(end.health, now);
	}
}

/** The host's signaling stopped for good: the link has ended. */
export function hostProblemForEnd(end: SignalingEnd, now: number = Date.now()): Problem {
	switch (end.kind) {
		case 'error':
			switch (end.code) {
				case 'expired':
					return { kind: 'expired' };
				case 'capacity':
					return busyToday(now);
				case 'rate-limited':
					return { kind: 'server-unreachable' };
				default:
					// host-gone, room-taken, and the codes a host shouldn't get at all.
					return { kind: 'failed', detail: `room error: ${end.code}` };
			}
		case 'closed':
			switch (end.code) {
				case 4000:
					return { kind: 'stopped', by: 'you' };
				case 4003:
					return { kind: 'expired' };
				default:
					return { kind: 'failed', detail: `room closed the socket: ${end.code}` };
			}
		case 'unavailable':
			return unavailable(end.health, now);
	}
}

function unavailable(health: 'busy' | 'offline' | 'failed', now: number): Problem {
	switch (health) {
		case 'busy':
			return busyToday(now);
		case 'offline':
			return { kind: 'offline' };
		case 'failed':
			return { kind: 'failed', detail: 'the signaling server could not be reached' };
	}
}

/** A batch or session failure from core, on either page. `cancelled` is reported apart, as `stopped`. */
export function problemForFailure(code: CoreErrorCode): Problem {
	switch (code) {
		case 'refused':
		case 'storage-full':
			return { kind: 'storage-full' };
		case 'permission-lost':
			return { kind: 'permission-lost' };
		case 'pin-mismatch':
			return {
				kind: 'link-ended',
				detail:
					'pin-mismatch: the key in the room is not this link’s, so someone else may have claimed an ended room'
			};
		default:
			return { kind: 'failed', detail: code };
	}
}

/** Problems the send page offers "Try again" for: the same files, once the cause may have gone away. */
export function senderCanRetry(problem: Problem): boolean {
	switch (problem.kind) {
		case 'cant-connect':
		case 'busy-today':
		case 'offline':
		case 'server-unreachable':
		case 'not-answering':
		case 'link-busy':
		case 'storage-full':
		case 'permission-lost':
		case 'failed':
			return true;
		default:
			return false;
	}
}

/** Notices about the connection, which a connection that works again makes obsolete. */
export function isConnectionNotice(problem: Problem | null): boolean {
	return (
		problem !== null &&
		(problem.kind === 'cant-connect' ||
			problem.kind === 'offline' ||
			problem.kind === 'server-unreachable' ||
			(problem.kind === 'failed' && problem.detail === CONNECTION_LOST))
	);
}

/**
 * The notice while the socket to the Room keeps failing to reconnect. With a direct connection open, files
 * keep moving whatever the cause; without one, being offline is the likelier cause, and the person can do
 * something about it.
 */
export function noticeForRetrying(health: Health, channelOpen: boolean): Problem {
	return health === 'offline' && !channelOpen
		? { kind: 'offline' }
		: { kind: 'server-unreachable' };
}

/**
 * A notice as the page shows it: an unreachable server's says whether a direct connection is open, which
 * can change while the notice stays.
 */
export function noticeForView(notice: Problem | null, channelOpen: boolean): Problem | null {
	return notice?.kind === 'server-unreachable'
		? { kind: 'server-unreachable', channelOpen }
		: notice;
}

/** The developer detail of a connection that dropped and didn't come back in time. */
export const CONNECTION_LOST = 'connection lost';
