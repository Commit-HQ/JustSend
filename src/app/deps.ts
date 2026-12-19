// What the page controllers take from the browser, in one place: the Room, the direct connection, the
// page's address and its guard. The browser's versions are below; the controllers' tests pass fakes, so
// the rules about when to connect, wait, retry and give up run in Node.

import {
	checkHealth,
	PeerLink,
	roomUrl,
	SignalingClient,
	type PeerLinkOptions,
	type SignalingEvent
} from '../net';
import { backoffDelay, SOCKET_BACKOFF } from './backoff';
import { createPageGuard, type PageGuard } from './guard';

/** The part of SignalingClient the controllers use. */
export interface Signaling {
	readonly ready: boolean;
	readonly done: boolean;
	start(): void;
	send(frame: object): boolean;
	rejoin(): void;
	close(): void;
	waitToSend(frames: number, limit: number): number;
}

/** The part of PeerLink the controllers use. */
export interface Link {
	readonly open: boolean;
	receive(data: string): void;
	close(): void;
	closeWhenSent(maxMs: number): void;
}

export interface RoomSeat {
	roomId: string;
	role: 'host' | 'sender';
	/** The same for every reconnection of this page (docs/signaling.md). */
	token: string;
}

export interface PageDeps {
	guard: PageGuard;
	/** The page's own address: the send page reads the link from `hash`, the receive page makes it with `origin`. */
	location: { readonly hash: string; readonly origin: string };
	signaling(seat: RoomSeat, listener: (event: SignalingEvent) => void): Signaling;
	peerLink(options: PeerLinkOptions): Link;
}

export function browserPageDeps(): PageDeps {
	return {
		guard: createPageGuard(),
		location,
		signaling: (seat, listener) =>
			new SignalingClient(
				{
					url: roomUrl(location, seat.roomId, seat.role),
					role: seat.role,
					token: seat.token,
					createSocket: (url) => new WebSocket(url),
					checkHealth: () => checkHealth(),
					retryDelay: (attempt) => backoffDelay(attempt, SOCKET_BACKOFF)
				},
				listener
			),
		peerLink: (options) => new PeerLink(options)
	};
}
