import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseLinkFragment, roomMessageType, SenderHandshake, type LinkParts } from '../core';
import { encodeRoomData, MESSAGE_SIGNAL } from '../core/room';
import { createTransportPair, MemorySink } from '../core/testing';
import type { ReceiveActions, ReceiveView } from '../ui/view';
import {
	HANDSHAKE_BURST,
	HANDSHAKE_REFILL_MS,
	ReceiveController,
	type ReceiveDeps
} from './receive';
import { fakePageDeps, fakeTimers, FakeUi, idle, until, type Fakes } from './testing/fakes';
import { ROOM_HOST_GRACE_MS } from './timing';

// The receive page's lifecycle with a fake Room and fake connections, and real sender handshakes on the
// other side: which joins get a handshake, what a returning sender keeps, and when a lost Room ends the link.

beforeEach(() => {
	vi.useFakeTimers(fakeTimers);
	vi.stubGlobal('RTCPeerConnection', class {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

interface Page {
	ui: FakeUi<ReceiveView>;
	fakes: Fakes;
	actions: ReceiveActions;
	link: LinkParts;
}

/** Creates a link and waits until the Room has said `claimed`. */
async function receivePage(): Promise<Page> {
	const fakes = fakePageDeps();
	const deps: ReceiveDeps = {
		...fakes.deps,
		storage: {
			canPickFolder: () => false,
			detect: () => Promise.resolve('browser'),
			open: () => Promise.resolve(new MemorySink()),
			purgeLeftovers: () => Promise.resolve(0)
		}
	};
	const ui = new FakeUi<ReceiveView>();
	const controller = new ReceiveController(ui, deps);
	await controller.init();
	controller.actions.createLink();
	await until(() => fakes.signalings.length === 1, 'the claim');
	fakes.signaling().claimed();
	const view = ui.last;
	if (view.screen !== 'session') throw new Error(`not in a session: ${view.screen}`);
	const parsed = parseLinkFragment(view.link.slice(view.link.indexOf('#')));
	if (!parsed.ok) throw new Error('the page made a bad link');
	return { ui, fakes, actions: controller.actions, link: parsed.link };
}

const hellos = (page: Page, to?: string) =>
	page.fakes
		.signaling()
		.signals(to)
		.filter((data) => roomMessageType(data) === 'hello');

/** A sender with the link answers the newest hello to `peer`; resolves once the host made its connection. */
async function answer(page: Page, peer: string): Promise<void> {
	const signaling = page.fakes.signaling();
	const links = page.fakes.links.length;
	const hello = hellos(page, peer).at(-1);
	if (!hello) throw new Error(`no hello to ${peer}`);
	const init = await new SenderHandshake(page.link).receiveHello(hello);
	signaling.frame({ type: 'signal', from: peer, data: init });
	await until(() => page.fakes.links.length > links, 'the connection');
}

/** A sender joins as `peer`, completes the handshake, and the channel opens. */
async function connectedSender(page: Page, peer: string): Promise<void> {
	page.fakes.signaling().frame({ type: 'peer-joined', peer, returning: false });
	await answer(page, peer);
	page.fakes.link().opened(createTransportPair().b);
}

const session = (page: Page) => {
	const view = page.ui.last;
	if (view.screen !== 'session') throw new Error(`not in a session: ${view.screen}`);
	return view;
};

describe('the receive page and a returning sender', () => {
	it('keeps the open channel, and addresses its signals to the new peer id', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		const signaling = page.fakes.signaling();
		const link = page.fakes.link();
		const before = signaling.sent.length;

		signaling.frame({ type: 'peer-left', peer: 'peerAAAA' });
		signaling.frame({ type: 'peer-joined', peer: 'peerBBBB', returning: true });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(signaling.sent.length).toBe(before);
		expect(link.closed).toBe(false);
		expect(page.fakes.links).toHaveLength(1);
		expect(session(page).notice).toBeNull();

		// Signals both ways now use the new peer id.
		link.options.send('late-candidate');
		expect(signaling.sent.at(-1)).toEqual({
			type: 'signal',
			to: 'peerBBBB',
			data: 'late-candidate'
		});
		const sealed = encodeRoomData(new Uint8Array([1, MESSAGE_SIGNAL, 0, 0]));
		signaling.frame({ type: 'signal', from: 'peerBBBB', data: sealed });
		expect(link.received).toEqual([sealed]);
	});

	it('keeps the open channel when both sockets dropped and the sender came back first', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		const signaling = page.fakes.signaling();
		const link = page.fakes.link();
		signaling.frame({ type: 'peer-left', peer: 'peerAAAA' });
		signaling.emit({ type: 'down' });
		const before = signaling.sent.length;

		// Back in the room, where the sender already is on its new connection.
		signaling.claimed('peerBBBB', true);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(signaling.sent.length).toBe(before);
		expect(link.closed).toBe(false);
		expect(page.fakes.links).toHaveLength(1);
		link.options.send('late-candidate');
		expect(signaling.sent.at(-1)).toMatchObject({ to: 'peerBBBB', data: 'late-candidate' });
	});

	it('keeps the open channel when both sockets dropped and the host came back first', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		const signaling = page.fakes.signaling();
		const link = page.fakes.link();
		signaling.emit({ type: 'down' });
		const before = signaling.sent.length;

		signaling.claimed(null);
		signaling.frame({ type: 'peer-joined', peer: 'peerBBBB', returning: true });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(signaling.sent.length).toBe(before);
		expect(link.closed).toBe(false);
		expect(page.fakes.links).toHaveLength(1);
	});

	it('starts over when the sender it finds on coming back isn’t the one it had', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		const signaling = page.fakes.signaling();
		const link = page.fakes.link();
		signaling.emit({ type: 'down' });
		signaling.claimed('peerBBBB', false);
		expect(hellos(page, 'peerBBBB')).toHaveLength(1);
		expect(link.closed).toBe(true);
	});

	it('starts over with a sender that isn’t returning', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		const link = page.fakes.link();
		page.fakes.signaling().frame({ type: 'peer-left', peer: 'peerAAAA' });
		page.fakes.signaling().frame({ type: 'peer-joined', peer: 'peerBBBB', returning: false });
		expect(hellos(page, 'peerBBBB')).toHaveLength(1);
		expect(link.closed).toBe(true);
	});

	it('starts over when the returning sender’s connection died, as its own close ends this side too', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		// The sender closed its dead connection, which closes the channel here (rule c: still in the room).
		page.fakes.link().ended('closed');
		expect(hellos(page, 'peerAAAA')).toHaveLength(2);
		// Its rejoin then finds no open channel, and gets a handshake of its own.
		page.fakes.signaling().frame({ type: 'peer-left', peer: 'peerAAAA' });
		page.fakes.signaling().frame({ type: 'peer-joined', peer: 'peerBBBB', returning: true });
		expect(hellos(page, 'peerBBBB')).toHaveLength(1);
	});
});

describe('the receive page’s handshake budget', () => {
	it('answers a flood of joins with a handful of hellos, and none to anyone who left', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		for (let i = 0; i < 150; i++) {
			const peer = `flood${String(i).padStart(3, '0')}`;
			signaling.frame({ type: 'peer-joined', peer, returning: false });
			signaling.frame({ type: 'peer-left', peer });
		}
		expect(hellos(page)).toHaveLength(HANDSHAKE_BURST);
		await vi.advanceTimersByTimeAsync(10 * HANDSHAKE_REFILL_MS);
		expect(hellos(page)).toHaveLength(HANDSHAKE_BURST);
		expect(page.ui.last.screen).toBe('session');

		// A sender who stays, right after, gets its hello within one refill.
		signaling.frame({ type: 'peer-joined', peer: 'stayerAA', returning: false });
		expect(hellos(page, 'stayerAA')).toHaveLength(1);
	});

	it('holds one handshake back for whoever is in the room when the budget allows', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		for (let i = 0; i < HANDSHAKE_BURST; i++) {
			signaling.frame({ type: 'peer-joined', peer: `early${i}AA`, returning: false });
			signaling.frame({ type: 'peer-left', peer: `early${i}AA` });
		}
		signaling.frame({ type: 'peer-joined', peer: 'waiterAA', returning: false });
		expect(hellos(page, 'waiterAA')).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(HANDSHAKE_REFILL_MS);
		expect(hellos(page, 'waiterAA')).toHaveLength(1);
	});

	it('waits while the Room’s frame limit has no room for a handshake', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.frameWait = 30_000;
		signaling.frame({ type: 'peer-joined', peer: 'peerAAAA', returning: false });
		expect(hellos(page)).toHaveLength(0);
		signaling.frameWait = 0;
		await vi.advanceTimersByTimeAsync(30_000);
		expect(hellos(page, 'peerAAAA')).toHaveLength(1);
	});

	it('kicks a sender without the link once, however many inits it sends', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.frame({ type: 'peer-joined', peer: 'peerAAAA', returning: false });
		const wrong = new SenderHandshake({ pin: page.link.pin, secret: new Uint8Array(16) });
		const init = await wrong.receiveHello(hellos(page, 'peerAAAA')[0]!);
		for (let i = 0; i < 5; i++) signaling.frame({ type: 'signal', from: 'peerAAAA', data: init });
		await until(() => signaling.sent.some((frame) => frame.type === 'kick'), 'the kick');
		await idle();
		expect(signaling.sent.filter((frame) => frame.type === 'kick')).toEqual([
			{ type: 'kick', peer: 'peerAAAA' }
		]);
	});
});

describe('the receive page without the Room', () => {
	it('keeps the link and the open channel on a busy day, past the grace period, until the channel goes', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		const signaling = page.fakes.signaling();
		signaling.emit({ type: 'down' });
		signaling.emit({ type: 'retrying', health: 'busy' });
		expect(session(page).notice).toEqual({ kind: 'server-unreachable', channelOpen: true });
		await vi.advanceTimersByTimeAsync(ROOM_HOST_GRACE_MS + 60_000);
		expect(page.ui.last.screen).toBe('session');
		expect(page.fakes.link().closed).toBe(false);

		page.fakes.link().ended('closed');
		expect(page.ui.last).toMatchObject({ screen: 'ended', reason: { kind: 'busy-today' } });
	});

	it('ends the link once the Room has been gone past the grace period with no channel open', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.emit({ type: 'down' });
		signaling.emit({ type: 'retrying', health: 'offline' });
		expect(session(page).notice).toEqual({ kind: 'offline' });
		await vi.advanceTimersByTimeAsync(ROOM_HOST_GRACE_MS - 1);
		expect(page.ui.last.screen).toBe('session');
		await vi.advanceTimersByTimeAsync(1);
		expect(page.ui.last).toMatchObject({ screen: 'ended', reason: { kind: 'offline' } });
	});

	it('says whether a direct connection is open, so the notice only promises files when one is', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.emit({ type: 'down' });
		signaling.emit({ type: 'retrying', health: 'ok' });
		expect(session(page).notice).toEqual({ kind: 'server-unreachable', channelOpen: false });
	});

	it('forgets the lost time when the Room is back', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.emit({ type: 'down' });
		await vi.advanceTimersByTimeAsync(ROOM_HOST_GRACE_MS - 1_000);
		signaling.claimed();
		expect(session(page).notice).toBeNull();
		await vi.advanceTimersByTimeAsync(ROOM_HOST_GRACE_MS);
		expect(page.ui.last.screen).toBe('session');
	});

	it('waits for the open channel when the Room ends with an error', async () => {
		const page = await receivePage();
		await connectedSender(page, 'peerAAAA');
		page.fakes.signaling().emit({ type: 'ended', end: { kind: 'error', code: 'capacity' } });
		expect(session(page).notice).toEqual({ kind: 'server-unreachable', channelOpen: true });
		expect(page.fakes.link().closed).toBe(false);
		page.fakes.link().ended('disconnected');
		expect(page.ui.last).toMatchObject({ screen: 'ended', reason: { kind: 'busy-today' } });
	});

	it('ends at once when the Room ends with no channel open, as before', async () => {
		const page = await receivePage();
		page.fakes.signaling().emit({ type: 'ended', end: { kind: 'error', code: 'capacity' } });
		expect(page.ui.last).toMatchObject({ screen: 'ended', reason: { kind: 'busy-today' } });
	});
});

describe('the receive page and a sender that leaves', () => {
	it('goes back to waiting quietly when the sender left before its connection came up', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.frame({ type: 'peer-joined', peer: 'peerAAAA', returning: false });
		await answer(page, 'peerAAAA');
		expect(session(page).phase).toBe('connecting');
		signaling.frame({ type: 'peer-left', peer: 'peerAAAA' });
		page.fakes.link().ended('timeout');
		expect(session(page)).toMatchObject({ phase: 'waiting', notice: null });
	});

	it('still says the sender couldn’t connect when it stayed', async () => {
		const page = await receivePage();
		page.fakes.signaling().frame({ type: 'peer-joined', peer: 'peerAAAA', returning: false });
		await answer(page, 'peerAAAA');
		page.fakes.link().ended('timeout');
		expect(session(page).notice).toEqual({ kind: 'cant-connect' });
	});

	it('keeps saying so when a sender that gave up and stayed leaves later', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.frame({ type: 'peer-joined', peer: 'peerAAAA', returning: false });
		await answer(page, 'peerAAAA');
		page.fakes.link().ended('timeout');
		signaling.frame({ type: 'peer-left', peer: 'peerAAAA' });
		expect(session(page)).toMatchObject({ phase: 'waiting', notice: { kind: 'cant-connect' } });
	});

	it('starts a new handshake when a sender that couldn’t connect tries again', async () => {
		const page = await receivePage();
		const signaling = page.fakes.signaling();
		signaling.frame({ type: 'peer-joined', peer: 'peerAAAA', returning: false });
		await answer(page, 'peerAAAA');
		page.fakes.link().ended('timeout');

		// Try again rejoins with the same token: the Room says it's the same page, which has no channel.
		signaling.frame({ type: 'peer-left', peer: 'peerAAAA' });
		signaling.frame({ type: 'peer-joined', peer: 'peerBBBB', returning: true });
		expect(hellos(page, 'peerBBBB')).toHaveLength(1);
		await answer(page, 'peerBBBB');
		page.fakes.link().opened(createTransportPair().b);
		expect(session(page)).toMatchObject({ notice: null });
	});
});
