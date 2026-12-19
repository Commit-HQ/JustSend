import { env } from 'cloudflare:workers';
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { LIMITS, type RoomRow } from './protocol';
import type { Day } from './stats';
import { Client, randomRoomId, randomToken, roomStub } from './test-client';

// Every rule of docs/signaling.md, through real WebSocket upgrades to a Room.

function row(roomId: string): Promise<RoomRow | undefined> {
	return runInDurableObject(roomStub(roomId), (_, state) => state.storage.kv.get<RoomRow>('room'));
}

function alarm(roomId: string): Promise<number | null> {
	return runInDurableObject(roomStub(roomId), (_, state) => state.storage.getAlarm());
}

/** Moves the room's clock: shifts its row's times back by `ms`, as if that much time had passed. */
function age(roomId: string, ms: number): Promise<void> {
	return runInDurableObject(roomStub(roomId), (_, state) => {
		const current = state.storage.kv.get<RoomRow>('room');
		if (!current) throw new Error('no room');
		state.storage.kv.put('room', {
			...current,
			createdAt: current.createdAt - ms,
			expiresAt: current.expiresAt - ms,
			hostAwaySince: current.hostAwaySince === null ? null : current.hostAwaySince - ms
		});
	});
}

/** Shifts every socket's connection time back by `ms`. */
function ageSockets(roomId: string, ms: number): Promise<void> {
	return runInDurableObject(roomStub(roomId), (_, state) => {
		for (const ws of state.getWebSockets()) {
			const att = ws.deserializeAttachment() as { connectedAt: number };
			ws.serializeAttachment({ ...att, connectedAt: att.connectedAt - ms });
		}
	});
}

/** Uses up this minute's frames on the sockets of one role, so their next frame breaks the limit. */
function fillFrameWindow(roomId: string, role: 'host' | 'sender'): Promise<void> {
	return runInDurableObject(roomStub(roomId), (_, state) => {
		for (const ws of state.getWebSockets(role)) {
			const att = ws.deserializeAttachment() as { count: object };
			ws.serializeAttachment({
				...att,
				count: { windowStart: Date.now(), inWindow: LIMITS.framesPerMinute }
			});
		}
	});
}

async function storageIsEmpty(roomId: string): Promise<boolean> {
	return runInDurableObject(roomStub(roomId), async (_, state) => {
		const keys = await state.storage.list();
		return keys.size === 0 && (await state.storage.getAlarm()) === null;
	});
}

async function expectError(client: Client, code: string, closeCode = 4004): Promise<void> {
	expect(await client.next()).toMatchObject({ type: 'error', code });
	expect(await client.closeCode()).toBe(closeCode);
}

describe('a host', () => {
	it('creates the room with its claim', async () => {
		const roomId = randomRoomId();
		const before = Date.now();
		const { claimed } = await Client.host(roomId);
		expect(claimed).toEqual({
			type: 'claimed',
			iceServers: [],
			expiresAt: expect.any(Number),
			peer: null
		});
		expect(claimed.expiresAt).toBeGreaterThanOrEqual(before + LIMITS.roomLifetimeMs);
		const stored = await row(roomId);
		expect(stored).toMatchObject({ expiresAt: claimed.expiresAt, hostAwaySince: null });
		expect(stored?.tokenHash).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(JSON.stringify(stored)).not.toContain('token":"');
		expect(await alarm(roomId)).toBe(claimed.expiresAt);
	});

	it('that reclaims with its token replaces its old socket, and the sender hears host-back', async () => {
		const roomId = randomRoomId();
		const token = randomToken();
		const first = await Client.host(roomId, token);
		const sender = await Client.sender(roomId);
		await first.client.next(); // peer-joined
		const second = await Client.host(roomId, token);
		expect(second.claimed.peer).toBe(sender.joined.peerId);
		expect(second.claimed.expiresAt).toBe(first.claimed.expiresAt);
		expect(await first.client.closeCode()).toBe(4001);
		expect(await sender.client.next()).toEqual({ type: 'host-back' });
		// The old socket's close is not the host leaving.
		expect(await sender.client.drain()).toEqual([]);
		expect((await row(roomId))?.hostAwaySince).toBeNull();
	});

	it('with a different token gets room-taken', async () => {
		const roomId = randomRoomId();
		const owner = await Client.host(roomId);
		const other = await Client.open(roomId, 'host');
		other.send({ type: 'claim', token: randomToken() });
		await expectError(other, 'room-taken');
		expect(await owner.client.drain()).toEqual([]);
	});

	it('that sends no claim within 10 seconds is closed at the next event', async () => {
		const roomId = randomRoomId();
		const idle = await Client.open(roomId, 'host');
		await ageSockets(roomId, LIMITS.firstFrameMs + 1);
		await Client.host(roomId);
		await expectError(idle, 'bad-message');
	});

	it('whose claim comes after 10 seconds is refused', async () => {
		const roomId = randomRoomId();
		const late = await Client.open(roomId, 'host');
		await ageSockets(roomId, LIMITS.firstFrameMs + 1);
		late.send({ type: 'claim', token: randomToken() });
		await expectError(late, 'bad-message');
		expect(await row(roomId)).toBeUndefined();
	});

	it('that never claims is closed by the alarm too, if one rings', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const idle = await Client.open(roomId, 'sender');
		await ageSockets(roomId, LIMITS.firstFrameMs + 1);
		expect(await runDurableObjectAlarm(roomStub(roomId))).toBe(true);
		await expectError(idle, 'bad-message');
		host.client.close();
	});

	it('sends a frame other than claim first and gets bad-message', async () => {
		const roomId = randomRoomId();
		const host = await Client.open(roomId, 'host');
		host.send({ type: 'close' });
		await expectError(host, 'bad-message');
	});
});

describe('a sender', () => {
	it('that joins before any host gets no-host', async () => {
		const roomId = randomRoomId();
		const sender = await Client.open(roomId, 'sender');
		sender.send({ type: 'join', token: randomToken() });
		await expectError(sender, 'no-host');
		expect(await storageIsEmpty(roomId)).toBe(true);
	});

	it('joins, and the host hears peer-joined', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const { joined } = await Client.sender(roomId);
		expect(joined).toEqual({
			type: 'joined',
			peerId: expect.stringMatching(/^[A-Za-z0-9_-]{8}$/),
			iceServers: [],
			hostPresent: true
		});
		expect(await host.client.next()).toEqual({ type: 'peer-joined', peer: joined.peerId });
	});

	it('that joins while the host is away hears hostPresent: false', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		host.client.close();
		await vi.waitFor(async () => expect((await row(roomId))?.hostAwaySince).not.toBeNull());
		const { joined } = await Client.sender(roomId);
		expect(joined.hostPresent).toBe(false);
	});

	it('that comes second gets busy', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const first = await Client.sender(roomId);
		await host.client.next();
		const second = await Client.open(roomId, 'sender');
		second.send({ type: 'join', token: randomToken() });
		await expectError(second, 'busy');
		expect(await first.client.drain()).toEqual([]);
		expect(await host.client.drain()).toEqual([]);
	});

	it('with the same token takes over its own seat on a new connection', async () => {
		const roomId = randomRoomId();
		const token = randomToken();
		const host = await Client.host(roomId);
		const first = await Client.sender(roomId, token);
		await host.client.next();
		const second = await Client.sender(roomId, token);
		expect(await first.client.closeCode()).toBe(4001);
		expect(second.joined.peerId).not.toBe(first.joined.peerId);
		expect(await host.client.next()).toEqual({ type: 'peer-left', peer: first.joined.peerId });
		expect(await host.client.next()).toEqual({
			type: 'peer-joined',
			peer: second.joined.peerId,
			returning: true
		});
		expect(await host.client.drain()).toEqual([]);
		// The new connection is the sender now.
		host.client.send({ type: 'signal', to: second.joined.peerId, data: 'offer' });
		expect(await second.client.next()).toEqual({ type: 'signal', from: 'host', data: 'offer' });
	});

	it('that comes back after leaving is announced as returning; another sender is not', async () => {
		const roomId = randomRoomId();
		const token = randomToken();
		const host = await Client.host(roomId);
		const first = await Client.sender(roomId, token);
		expect(await host.client.next()).toEqual({ type: 'peer-joined', peer: first.joined.peerId });
		first.client.close();
		expect(await host.client.next()).toEqual({ type: 'peer-left', peer: first.joined.peerId });
		const again = await Client.sender(roomId, token);
		expect(await host.client.next()).toEqual({
			type: 'peer-joined',
			peer: again.joined.peerId,
			returning: true
		});
		again.client.close();
		await host.client.next(); // peer-left
		const other = await Client.sender(roomId);
		expect(await host.client.next()).toEqual({ type: 'peer-joined', peer: other.joined.peerId });
		other.client.close();
		await host.client.next(); // peer-left
		// The first sender, after someone else: not the sender before it, so not returning.
		const late = await Client.sender(roomId, token);
		expect(await host.client.next()).toEqual({ type: 'peer-joined', peer: late.joined.peerId });
	});

	it('is still known as returning after the host reclaims the room', async () => {
		const roomId = randomRoomId();
		const hostToken = randomToken();
		const token = randomToken();
		const host = await Client.host(roomId, hostToken);
		const first = await Client.sender(roomId, token);
		await host.client.next(); // peer-joined
		const reclaimed = await Client.host(roomId, hostToken);
		expect(await host.client.closeCode()).toBe(4001);
		first.client.close();
		expect(await reclaimed.client.next()).toEqual({ type: 'peer-left', peer: first.joined.peerId });
		const again = await Client.sender(roomId, token);
		expect(await reclaimed.client.next()).toMatchObject({
			peer: again.joined.peerId,
			returning: true
		});
	});

	describe('whose socket drops along with the host’s (one network, or a deploy)', () => {
		/** A host and a sender in the room, then both sockets gone: the host's first. */
		async function bothDropped() {
			const roomId = randomRoomId();
			const hostToken = randomToken();
			const token = randomToken();
			const host = await Client.host(roomId, hostToken);
			const first = await Client.sender(roomId, token);
			await host.client.next(); // peer-joined
			host.client.close();
			expect(await first.client.next()).toEqual({ type: 'host-left' });
			first.client.close();
			// The client sees its close once the Room has handled it.
			await first.client.closed;
			return { roomId, hostToken, token, first };
		}

		it('is returning when the host comes back first', async () => {
			const { roomId, hostToken, token } = await bothDropped();
			const back = await Client.host(roomId, hostToken);
			expect(back.claimed.peer).toBeNull();
			expect(back.claimed).not.toHaveProperty('returning');
			const again = await Client.sender(roomId, token);
			expect(again.joined.hostPresent).toBe(true);
			expect(await back.client.next()).toEqual({
				type: 'peer-joined',
				peer: again.joined.peerId,
				returning: true
			});
		});

		it('is named returning in claimed when it comes back first', async () => {
			const { roomId, hostToken, token, first } = await bothDropped();
			const again = await Client.sender(roomId, token);
			expect(again.joined.hostPresent).toBe(false);
			expect(again.joined.peerId).not.toBe(first.joined.peerId);
			const back = await Client.host(roomId, hostToken);
			expect(back.claimed).toMatchObject({ peer: again.joined.peerId, returning: true });
			expect(await again.client.next()).toEqual({ type: 'host-back' });
			// The host's signals reach the sender's new connection.
			back.client.send({ type: 'signal', to: again.joined.peerId, data: 'candidate' });
			expect(await again.client.next()).toEqual({
				type: 'signal',
				from: 'host',
				data: 'candidate'
			});
		});

		it('is not confused with another sender who joined while the host was away', async () => {
			const { roomId, hostToken } = await bothDropped();
			const other = await Client.sender(roomId);
			const back = await Client.host(roomId, hostToken);
			expect(back.claimed.peer).toBe(other.joined.peerId);
			expect(back.claimed).not.toHaveProperty('returning');
		});

		it('takes a sender who joined while the host was away as the one it has, from the reclaim on', async () => {
			const { roomId, hostToken } = await bothDropped();
			const token = randomToken();
			const other = await Client.sender(roomId, token);
			const back = await Client.host(roomId, hostToken);
			expect(back.claimed.peer).toBe(other.joined.peerId);
			// That sender's socket blips: its next connection is the same page.
			other.client.close();
			expect(await back.client.next()).toEqual({ type: 'peer-left', peer: other.joined.peerId });
			const again = await Client.sender(roomId, token);
			expect(await back.client.next()).toEqual({
				type: 'peer-joined',
				peer: again.joined.peerId,
				returning: true
			});
		});

		it('does not take the sender from before the host was away for the one it has now', async () => {
			const { roomId, hostToken, token: before } = await bothDropped();
			const other = await Client.sender(roomId);
			const back = await Client.host(roomId, hostToken);
			expect(back.claimed.peer).toBe(other.joined.peerId);
			// The sender from before presses Send while the current one's socket is down.
			other.client.close();
			expect(await back.client.next()).toEqual({ type: 'peer-left', peer: other.joined.peerId });
			const older = await Client.sender(roomId, before);
			expect(await back.client.next()).toEqual({ type: 'peer-joined', peer: older.joined.peerId });
		});

		it('is remembered in the row only while the host is away, in the write that says so', async () => {
			const { roomId, hostToken } = await bothDropped();
			const away = await row(roomId);
			expect(away?.hostAwaySince).toEqual(expect.any(Number));
			expect(away?.lastSender).toMatch(/^[A-Za-z0-9_-]{43}$/);
			await Client.host(roomId, hostToken);
			const back = await row(roomId);
			expect(back?.hostAwaySince).toBeNull();
			expect(back).not.toHaveProperty('lastSender');
		});
	});

	it('that leaves is announced to the host', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		await host.client.next();
		sender.client.close();
		expect(await host.client.next()).toEqual({ type: 'peer-left', peer: sender.joined.peerId });
	});

	it('reports once per connection, to the anonymous counters', async () => {
		const stats = env.STATS.getByName('global');
		const today = async (): Promise<Day> =>
			(await stats.days()).at(-1) ?? { date: '', iceFailed: 0, iceOk: 0 };
		const before = await today();
		const roomId = randomRoomId();
		await Client.host(roomId);
		const sender = await Client.sender(roomId);
		sender.client.send({ type: 'report', event: 'ice-failed' });
		sender.client.send({ type: 'report', event: 'ice-failed' });
		sender.client.send({ type: 'report', event: 'ice-ok' });
		await vi.waitFor(async () => expect((await today()).iceFailed).toBe(before.iceFailed + 1));
		await sender.client.drain(200);
		const after = await today();
		expect(after.iceFailed).toBe(before.iceFailed + 1);
		expect(after.iceOk).toBe(before.iceOk);
		// Still connected: a repeat report isn't fatal.
		expect(sender.client.ws.readyState).toBe(WebSocket.OPEN);
	});
});

describe('the relay', () => {
	async function pair(roomId = randomRoomId()) {
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		await host.client.next();
		return {
			roomId,
			host: host.client,
			sender: sender.client,
			peer: sender.joined.peerId as string
		};
	}

	it('forwards signals both ways', async () => {
		const { host, sender, peer } = await pair();
		host.send({ type: 'signal', to: peer, data: 'offer' });
		expect(await sender.next()).toEqual({ type: 'signal', from: 'host', data: 'offer' });
		sender.send({ type: 'signal', data: 'answer' });
		expect(await host.next()).toEqual({ type: 'signal', from: peer, data: 'answer' });
	});

	it("drops a host's signal addressed to anyone but the current sender", async () => {
		const { host, sender } = await pair();
		host.send({ type: 'signal', to: 'AAAAAAAA', data: 'stale' });
		expect(await sender.drain()).toEqual([]);
		expect(await host.drain()).toEqual([]);
		expect(host.ws.readyState).toBe(WebSocket.OPEN);
	});

	it('drops signals to a host that is away', async () => {
		const { host, sender } = await pair();
		host.close();
		expect(await sender.next()).toEqual({ type: 'host-left' });
		sender.send({ type: 'signal', data: 'into the void' });
		expect(await sender.drain()).toEqual([]);
		expect(sender.ws.readyState).toBe(WebSocket.OPEN);
	});

	it('lets the host kick the sender (4002)', async () => {
		const { host, sender, peer } = await pair();
		host.send({ type: 'kick', peer: 'AAAAAAAA' });
		expect(await sender.drain()).toEqual([]);
		host.send({ type: 'kick', peer });
		expect(await sender.closeCode()).toBe(4002);
		expect(await host.next()).toEqual({ type: 'peer-left', peer });
		expect(await host.drain()).toEqual([]);
	});

	it('ends the room for everyone when the host closes it (4000)', async () => {
		const { roomId, host, sender } = await pair();
		host.send({ type: 'close' });
		expect(await host.closeCode()).toBe(4000);
		expect(await sender.closeCode()).toBe(4000);
		expect(await storageIsEmpty(roomId)).toBe(true);
		// The link can be claimed afresh, by anyone.
		await Client.host(roomId);
	});
});

describe('limits', () => {
	it('close on a binary frame (1003)', async () => {
		const host = await Client.open(randomRoomId(), 'host');
		host.send(new Uint8Array([1, 2, 3]).buffer);
		expect(await host.closeCode()).toBe(1003);
	});

	it('close on a frame over 65,536 bytes (1009)', async () => {
		const { client } = await Client.host(randomRoomId());
		client.send('x'.repeat(LIMITS.frameBytes + 1));
		expect(await client.closeCode()).toBe(1009);
	});

	it('answer malformed and unknown frames with bad-message', async () => {
		for (const frame of [
			'not json',
			'{"type":"dance"}',
			'[1]',
			'{"type":"signal","to":"x","data":"y"}'
		]) {
			const { client } = await Client.host(randomRoomId());
			client.send(frame);
			await expectError(client, 'bad-message');
		}
	});

	it('allow 120 frames a minute', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		// The claim was the host's first frame, and 'last' is its 120th.
		for (let i = 2; i < LIMITS.framesPerMinute; i++) {
			host.client.send({ type: 'signal', to: 'AAAAAAAA', data: String(i) });
		}
		host.client.send({ type: 'signal', to: sender.joined.peerId, data: 'last' });
		await expect(sender.client.next()).resolves.toMatchObject({ data: 'last' });
		host.client.send({ type: 'signal', to: 'AAAAAAAA', data: 'one too many' });
		await expect(host.client.next()).resolves.toEqual({
			type: 'peer-joined',
			peer: sender.joined.peerId
		});
		await expectError(host.client, 'rate-limited');
	});

	it('have no lifetime cap: a full minute long ago doesn’t count', async () => {
		const roomId = randomRoomId();
		const { client } = await Client.host(roomId);
		// Pretend a full minute's worth came long ago, as on a socket open for hours.
		await runInDurableObject(roomStub(roomId), (_, state) => {
			for (const ws of state.getWebSockets()) {
				const att = ws.deserializeAttachment() as { count: object };
				ws.serializeAttachment({
					...att,
					count: { windowStart: 0, inWindow: LIMITS.framesPerMinute }
				});
			}
		});
		client.send({ type: 'signal', to: 'AAAAAAAA', data: 'hours later' });
		expect(await client.drain()).toEqual([]);
		expect(client.ws.readyState).toBe(WebSocket.OPEN);
	});

	it('answer ping with pong without counting it as a frame', async () => {
		const roomId = randomRoomId();
		const { client } = await Client.host(roomId);
		client.send('ping');
		expect(await client.next()).toBe('pong');
		const total = await runInDurableObject(roomStub(roomId), (_, state) => {
			const [ws] = state.getWebSockets();
			return (ws?.deserializeAttachment() as { count: { inWindow: number } }).count.inWindow;
		});
		expect(total).toBe(1);
	});
});

describe('alarms', () => {
	it('end the room when the host misses its grace period, with host-gone', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		await host.client.next();
		const created = await row(roomId);
		host.client.close();
		expect(await sender.client.next()).toEqual({ type: 'host-left' });
		const away = await row(roomId);
		expect(away?.hostAwaySince).toEqual(expect.any(Number));
		// A sender waits, so the alarm moves to the end of the grace period.
		expect(await alarm(roomId)).toBe(away!.hostAwaySince! + LIMITS.hostGraceMs);
		expect(away!.hostAwaySince! + LIMITS.hostGraceMs).toBeLessThan(created!.expiresAt);

		await age(roomId, LIMITS.hostGraceMs);
		expect(await runDurableObjectAlarm(roomStub(roomId))).toBe(true);
		await expectError(sender.client, 'host-gone');
		expect(await storageIsEmpty(roomId)).toBe(true);
	});

	it('move back to the hard end when the host returns in time', async () => {
		const roomId = randomRoomId();
		const token = randomToken();
		const host = await Client.host(roomId, token);
		const sender = await Client.sender(roomId);
		host.client.close();
		expect(await sender.client.next()).toEqual({ type: 'host-left' });
		expect(await alarm(roomId)).not.toBe(host.claimed.expiresAt);
		const back = await Client.host(roomId, token);
		expect(await sender.client.next()).toEqual({ type: 'host-back' });
		expect(back.claimed.peer).toBe(sender.joined.peerId);
		expect(await alarm(roomId)).toBe(host.claimed.expiresAt);
		expect((await row(roomId))?.hostAwaySince).toBeNull();
	});

	it('delete the row when an away host misses its grace period, even with nobody waiting', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		host.client.close();
		await vi.waitFor(async () => expect((await row(roomId))?.hostAwaySince).not.toBeNull());
		const away = await row(roomId);
		// The host's token hash and times go when the link ends, not at the room's hard end.
		expect(await alarm(roomId)).toBe(away!.hostAwaySince! + LIMITS.hostGraceMs);
		await age(roomId, LIMITS.hostGraceMs);
		expect(await runDurableObjectAlarm(roomStub(roomId))).toBe(true);
		expect(await storageIsEmpty(roomId)).toBe(true);
	});

	it('end the grace period at the next event too, if that comes before the alarm', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		host.client.close();
		await vi.waitFor(async () => expect((await row(roomId))?.hostAwaySince).not.toBeNull());
		await age(roomId, LIMITS.hostGraceMs);
		const sender = await Client.open(roomId, 'sender');
		sender.send({ type: 'join', token: randomToken() });
		await expectError(sender, 'no-host');
		expect(await storageIsEmpty(roomId)).toBe(true);
	});

	it('give a host the Room closed itself the same grace period as one whose socket dropped', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		await host.client.next(); // peer-joined
		await fillFrameWindow(roomId, 'host');
		host.client.send({ type: 'signal', to: sender.joined.peerId, data: 'one too many' });
		await expectError(host.client, 'rate-limited');
		expect(await sender.client.next()).toEqual({ type: 'host-left' });
		const away = await row(roomId);
		expect(away?.hostAwaySince).toEqual(expect.any(Number));
		expect(await alarm(roomId)).toBe(away!.hostAwaySince! + LIMITS.hostGraceMs);

		// A page that never comes back: the room ends with its grace period, not at its hard end.
		await age(roomId, LIMITS.hostGraceMs);
		expect(await runDurableObjectAlarm(roomStub(roomId))).toBe(true);
		await expectError(sender.client, 'host-gone');
		expect(await storageIsEmpty(roomId)).toBe(true);
	});

	it('start the grace period for a host closed for a binary frame too, with nobody waiting', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		host.client.send(new Uint8Array([1]).buffer);
		expect(await host.client.closeCode()).toBe(1003);
		await vi.waitFor(async () => expect((await row(roomId))?.hostAwaySince).not.toBeNull());
	});

	it('tell the host when the Room closes its sender, as when the sender leaves', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		await host.client.next(); // peer-joined
		await fillFrameWindow(roomId, 'sender');
		sender.client.send({ type: 'signal', data: 'one too many' });
		await expectError(sender.client, 'rate-limited');
		expect(await host.client.next()).toEqual({ type: 'peer-left', peer: sender.joined.peerId });
		expect(await host.client.drain()).toEqual([]);
	});

	it('stay at the grace period once set, even if the waiting sender leaves', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		host.client.close();
		expect(await sender.client.next()).toEqual({ type: 'host-left' });
		const grace = await alarm(roomId);
		sender.client.close();
		await sender.client.closed;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await alarm(roomId)).toBe(grace);
	});

	it('end the room at its hard end with expired (4003) and delete everything', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		const sender = await Client.sender(roomId);
		await host.client.next();
		await age(roomId, LIMITS.roomLifetimeMs);
		expect(await runDurableObjectAlarm(roomStub(roomId))).toBe(true);
		await expectError(host.client, 'expired', 4003);
		await expectError(sender.client, 'expired', 4003);
		expect(await storageIsEmpty(roomId)).toBe(true);
	});

	it('leave a room that is still live alone', async () => {
		const roomId = randomRoomId();
		const host = await Client.host(roomId);
		expect(await runDurableObjectAlarm(roomStub(roomId))).toBe(true);
		expect(await alarm(roomId)).toBe(host.claimed.expiresAt);
		expect(await host.client.drain()).toEqual([]);
	});
});

describe('after the Room is evicted from memory', () => {
	it('still knows who is who, from the attachments and its row', async () => {
		const roomId = randomRoomId();
		const token = randomToken();
		const host = await Client.host(roomId, token);
		const sender = await Client.sender(roomId);
		await host.client.next();

		await evictDurableObject(roomStub(roomId));

		host.client.send({ type: 'signal', to: sender.joined.peerId, data: 'offer' });
		expect(await sender.client.next()).toEqual({ type: 'signal', from: 'host', data: 'offer' });
		sender.client.send({ type: 'signal', data: 'answer' });
		expect(await host.client.next()).toMatchObject({ from: sender.joined.peerId, data: 'answer' });

		// A second sender is still turned away, and a wrong host token still refused.
		const intruder = await Client.open(roomId, 'sender');
		intruder.send({ type: 'join', token: randomToken() });
		await expectError(intruder, 'busy');
		const impostor = await Client.open(roomId, 'host');
		impostor.send({ type: 'claim', token: randomToken() });
		await expectError(impostor, 'room-taken');

		await evictDurableObject(roomStub(roomId));
		sender.client.close();
		expect(await host.client.next()).toEqual({ type: 'peer-left', peer: sender.joined.peerId });
	});
});
