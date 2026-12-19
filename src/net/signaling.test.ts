import { describe, expect, it } from 'vitest';
import type { Health } from './health';
import {
	type Clock,
	type SignalingEvent,
	type SignalingOptions,
	type SocketLike,
	newToken,
	roomUrl,
	SignalingClient
} from './signaling';

// Each event carries both fields, so one listener type fits every overload of SocketLike.
type Listener = (event: { data: unknown; code: number }) => void;

class FakeSocket implements SocketLike {
	readyState = 0;
	readonly sent: string[] = [];
	closedWith: number | null = null;
	readonly #listeners = new Map<string, Listener[]>();

	addEventListener(type: string, listener: Listener): void {
		this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
	}
	send(data: string): void {
		if (this.readyState !== 1) throw new Error('not open');
		this.sent.push(data);
	}
	close(code = 1005): void {
		this.closedWith = code;
		this.readyState = 3;
	}
	#fire(type: string, event: { data: unknown; code: number } = { data: undefined, code: 0 }): void {
		for (const listener of this.#listeners.get(type) ?? []) listener(event);
	}
	open(): void {
		this.readyState = 1;
		this.#fire('open');
	}
	receive(frame: object | string): void {
		this.#fire('message', {
			data: typeof frame === 'string' ? frame : JSON.stringify(frame),
			code: 0
		});
	}
	drop(code: number): void {
		this.readyState = 3;
		this.#fire('close', { data: undefined, code });
	}
}

class FakeClock implements Clock {
	#now = 0;
	#next = 1;
	readonly #timers = new Map<number, { at: number; run: () => void }>();
	now(): number {
		return this.#now;
	}
	setTimeout(run: () => void, ms: number): unknown {
		const id = this.#next++;
		this.#timers.set(id, { at: this.#now + ms, run });
		return id;
	}
	clearTimeout(id: unknown): void {
		this.#timers.delete(id as number);
	}
	advance(ms: number): void {
		const end = this.#now + ms;
		for (;;) {
			const due = [...this.#timers]
				.filter(([, t]) => t.at <= end)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			this.#timers.delete(due[0]);
			this.#now = due[1].at;
			due[1].run();
		}
		this.#now = end;
	}
}

const TOKEN = 'T'.repeat(43);
const claimed = { type: 'claimed', iceServers: [], expiresAt: 86_400_000, peer: null };
const joined = { type: 'joined', peerId: 'k3J9xQ2a', iceServers: [], hostPresent: true };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(overrides: Partial<SignalingOptions> = {}, health: Health = 'ok') {
	const sockets: FakeSocket[] = [];
	const events: SignalingEvent[] = [];
	const clock = new FakeClock();
	const healthChecks: number[] = [];
	const client = new SignalingClient(
		{
			url: 'wss://example/api/rooms/r?role=sender&v=1',
			role: 'sender',
			token: TOKEN,
			createSocket: () => {
				const socket = new FakeSocket();
				sockets.push(socket);
				return socket;
			},
			checkHealth: () => {
				healthChecks.push(clock.now());
				return Promise.resolve(health);
			},
			retryDelay: (attempt) => 1_000 * 2 ** attempt,
			clock,
			pingIntervalMs: 50_000,
			...overrides
		},
		(event) => events.push(event)
	);
	const latest = () => sockets.at(-1)!;
	return { client, sockets, events, clock, healthChecks, latest };
}

describe('the signaling client', () => {
	it('joins with the token, and says when the Room has answered', () => {
		const { client, latest, events } = setup();
		client.start();
		expect(client.ready).toBe(false);
		latest().open();
		expect(latest().sent).toEqual([JSON.stringify({ type: 'join', token: TOKEN })]);
		latest().receive(joined);
		expect(client.ready).toBe(true);
		expect(events).toEqual([{ type: 'ready', frame: joined, again: false }]);
	});

	it('claims as the host', () => {
		const { client, latest } = setup({ role: 'host' });
		client.start();
		latest().open();
		expect(JSON.parse(latest().sent[0]!)).toEqual({ type: 'claim', token: TOKEN });
	});

	it('passes other frames on, ignores what it doesn’t understand, and sends only when ready', () => {
		const { client, latest, events } = setup();
		client.start();
		latest().open();
		expect(client.send({ type: 'signal', data: 'x' })).toBe(false);
		latest().receive(joined);
		latest().receive({ type: 'signal', from: 'host', data: 'AQE' });
		latest().receive('pong');
		latest().receive('{"type":"mystery"}');
		expect(client.send({ type: 'signal', data: 'x' })).toBe(true);
		expect(events.slice(1)).toEqual([
			{ type: 'frame', frame: { type: 'signal', from: 'host', data: 'AQE' } }
		]);
		expect(latest().sent.at(-1)).toBe('{"type":"signal","data":"x"}');
	});

	it('reconnects with the same token after the network drops a ready socket', () => {
		const { client, sockets, latest, events, clock } = setup();
		client.start();
		latest().open();
		latest().receive(joined);
		latest().drop(1006);
		expect(events.at(-1)).toEqual({ type: 'down' });
		expect(client.ready).toBe(false);
		expect(sockets).toHaveLength(1);
		clock.advance(1_000);
		expect(sockets).toHaveLength(2);
		latest().open();
		expect(JSON.parse(latest().sent[0]!)).toEqual({ type: 'join', token: TOKEN });
		latest().receive(joined);
		expect(events.at(-1)).toEqual({ type: 'ready', frame: joined, again: true });
		// Ready again resets the backoff.
		latest().drop(1001);
		clock.advance(1_000);
		expect(sockets).toHaveLength(3);
	});

	it('never reconnects after 4000 to 4004', () => {
		for (const code of [4000, 4001, 4002, 4003, 4004]) {
			const { client, sockets, latest, events, clock } = setup();
			client.start();
			latest().open();
			latest().receive(joined);
			latest().drop(code);
			clock.advance(600_000);
			expect(sockets).toHaveLength(1);
			expect(events.at(-1)).toEqual({ type: 'ended', end: { kind: 'closed', code } });
			expect(client.done).toBe(true);
		}
	});

	it('ends on the Room’s error frame, and not again on the close after it', () => {
		const { client, latest, events, clock, sockets } = setup();
		client.start();
		latest().open();
		latest().receive({ type: 'error', code: 'busy', message: 'Someone else is sending.' });
		latest().drop(4002);
		clock.advance(600_000);
		expect(events).toEqual([{ type: 'ended', end: { kind: 'error', code: 'busy' } }]);
		expect(sockets).toHaveLength(1);
		expect(latest().closedWith).toBe(1000);
	});

	it('pings every interval and treats two silent intervals as a dead socket', () => {
		const { client, sockets, latest, events, clock } = setup();
		client.start();
		latest().open();
		latest().receive(joined);
		clock.advance(50_000);
		expect(latest().sent.at(-1)).toBe('ping');
		latest().receive('pong');
		clock.advance(50_000);
		clock.advance(50_000);
		expect(sockets).toHaveLength(1);
		// Nothing heard since the pong at 50 s: the check at 200 s finds more than two intervals of silence.
		clock.advance(50_000);
		expect(sockets[0]!.closedWith).toBe(1000);
		expect(events.at(-1)).toEqual({ type: 'down' });
		clock.advance(1_000);
		expect(sockets).toHaveLength(2);
	});

	it('asks /api/health when a first connection fails, and says busy today', async () => {
		const { client, latest, events, healthChecks } = setup({}, 'busy');
		client.start();
		latest().drop(1006);
		await flush();
		expect(healthChecks).toHaveLength(1);
		expect(events).toEqual([{ type: 'ended', end: { kind: 'unavailable', health: 'busy' } }]);
	});

	it('says offline when even the health check can’t be reached', async () => {
		const { client, latest, events } = setup({}, 'offline');
		client.start();
		latest().drop(1006);
		await flush();
		expect(events).toEqual([{ type: 'ended', end: { kind: 'unavailable', health: 'offline' } }]);
	});

	it('retries a first connection with backoff while the service is up, then fails', async () => {
		const { client, sockets, latest, events, clock } = setup({ firstAttempts: 2 });
		client.start();
		latest().drop(1006);
		await flush();
		expect(events).toEqual([{ type: 'retrying', health: 'ok' }]);
		clock.advance(999);
		expect(sockets).toHaveLength(1);
		clock.advance(1);
		expect(sockets).toHaveLength(2);
		latest().drop(1006);
		await flush();
		clock.advance(2_000);
		expect(sockets).toHaveLength(3);
		latest().drop(1006);
		await flush();
		expect(events.at(-1)).toEqual({
			type: 'ended',
			end: { kind: 'unavailable', health: 'failed' }
		});
	});

	it('keeps trying a reconnection, even offline, for the app to give up on', async () => {
		const { client, sockets, latest, events, clock } = setup({ firstAttempts: 1 }, 'offline');
		client.start();
		latest().open();
		latest().receive(joined);
		latest().drop(1006);
		for (let i = 0; i < 6; i++) {
			clock.advance(120_000);
			latest().drop(1006);
			await flush();
		}
		expect(sockets.length).toBeGreaterThan(5);
		expect(client.done).toBe(false);
		expect(events.at(-1)).toEqual({ type: 'retrying', health: 'offline' });
	});

	it('keeps trying on a busy day once in the room, about once a minute, without ending', async () => {
		const { client, sockets, latest, events, clock } = setup({ busyRetryMs: 60_000 }, 'busy');
		client.start();
		latest().open();
		latest().receive(joined);
		latest().drop(1006);
		expect(events.at(-1)).toEqual({ type: 'down' });
		clock.advance(1_000);
		latest().drop(1006);
		await flush();
		expect(events.at(-1)).toEqual({ type: 'retrying', health: 'busy' });
		expect(client.done).toBe(false);
		clock.advance(59_999);
		expect(sockets).toHaveLength(2);
		clock.advance(1);
		expect(sockets).toHaveLength(3);
		latest().open();
		latest().receive(joined);
		expect(events.at(-1)).toEqual({ type: 'ready', frame: joined, again: true });
	});

	it('reconnects with the same token after rate-limited, which ends only the socket', () => {
		const { client, sockets, latest, events, clock } = setup({ role: 'host' });
		client.start();
		latest().open();
		latest().receive(claimed);
		latest().receive({ type: 'error', code: 'rate-limited', message: 'too many frames' });
		expect(events.at(-1)).toEqual({ type: 'down' });
		expect(client.done).toBe(false);
		expect(sockets[0]!.closedWith).toBe(1000);
		// The Room's 4004 after the error belongs to a socket already let go.
		sockets[0]!.drop(4004);
		expect(client.done).toBe(false);
		clock.advance(1_000);
		expect(sockets).toHaveLength(2);
		latest().open();
		expect(JSON.parse(latest().sent[0]!)).toEqual({ type: 'claim', token: TOKEN });
		latest().receive(claimed);
		// A second one soon after waits longer, even though the socket in between was ready.
		latest().receive({ type: 'error', code: 'rate-limited', message: 'too many frames' });
		clock.advance(1_999);
		expect(sockets).toHaveLength(2);
		clock.advance(1);
		expect(sockets).toHaveLength(3);
		expect(events.filter((event) => event.type === 'ended')).toEqual([]);
	});

	it('says how long until more frames fit in the Room’s limit, per socket', () => {
		const { client, latest, clock } = setup();
		client.start();
		latest().open();
		latest().receive(joined);
		expect(client.waitToSend(9, 10)).toBe(0); // the join counts
		expect(client.waitToSend(10, 10)).toBe(60_000);
		clock.advance(10_000);
		for (let i = 0; i < 4; i++) client.send({ type: 'signal', data: String(i) });
		// Five sent: the join at 0 and four at 10 s. Six more fit in ten only once the join is a minute old.
		expect(client.waitToSend(5, 10)).toBe(0);
		expect(client.waitToSend(6, 10)).toBe(50_000);
		expect(client.waitToSend(7, 10)).toBe(60_000);
		clock.advance(50_000);
		expect(client.waitToSend(6, 10)).toBe(0);
		// A new socket starts at zero, as the Room's count does.
		client.rejoin();
		latest().open();
		latest().receive(joined);
		expect(client.waitToSend(9, 10)).toBe(0);
	});

	it('rejoins at once with the same token', () => {
		const { client, sockets, latest } = setup();
		client.start();
		latest().open();
		latest().receive(joined);
		client.rejoin();
		expect(sockets).toHaveLength(2);
		expect(sockets[0]!.closedWith).toBe(1000);
		latest().open();
		expect(JSON.parse(latest().sent[0]!)).toEqual({ type: 'join', token: TOKEN });
	});

	it('closes a socket that is still connecting only once it opens', () => {
		const { client, sockets, events } = setup();
		client.start();
		client.close();
		expect(sockets[0]!.closedWith).toBeNull();
		sockets[0]!.open();
		expect(sockets[0]!.closedWith).toBe(1000);
		expect(sockets[0]!.sent).toEqual([]);
		expect(events).toEqual([]);
	});

	it('goes quiet after close', () => {
		const { client, sockets, latest, events, clock } = setup();
		client.start();
		latest().open();
		latest().receive(joined);
		client.close();
		latest().drop(1006);
		latest().receive({ type: 'host-left' });
		clock.advance(600_000);
		expect(events).toHaveLength(1);
		expect(sockets).toHaveLength(1);
		expect(client.send({ type: 'close' })).toBe(false);
	});
});

describe('room addresses and tokens', () => {
	it('use wss on https, and ws on http', () => {
		expect(roomUrl({ protocol: 'https:', host: 'justsend.example' }, 'abc', 'host')).toBe(
			'wss://justsend.example/api/rooms/abc?role=host&v=1'
		);
		expect(roomUrl({ protocol: 'http:', host: 'localhost:4173' }, 'abc', 'sender')).toBe(
			'ws://localhost:4173/api/rooms/abc?role=sender&v=1'
		);
	});

	it('make 43-character base64url tokens, fresh every time', () => {
		const a = newToken();
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(newToken()).not.toBe(a);
	});
});
