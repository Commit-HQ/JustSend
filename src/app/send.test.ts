import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createHostIdentity,
	formatLinkFragment,
	HostHandshake,
	MAX_FILES,
	ReceiverSession,
	type EstablishedSession,
	type HostIdentity
} from '../core';
import { createTransportPair, MemorySink } from '../core/testing';
import type { SendActions, SendView } from '../ui/view';
import { SendController } from './send';
import { fakePageDeps, fakeTimers, FakeUi, idle, until, type Fakes } from './testing/fakes';
import {
	ANSWER_TIMEOUT_MS,
	CANT_CONNECT_STAY_MS,
	RECOVERY_LIMIT_MS,
	ROOM_UNREACHABLE_LIMIT_MS
} from './timing';

// The send page's lifecycle with a fake Room and fake connections, and a real host handshake on the other
// side: when it waits, rejoins, gives up, and what it never lets go of.

let identity: HostIdentity;

beforeEach(async () => {
	identity ??= await createHostIdentity();
	vi.useFakeTimers(fakeTimers);
	vi.stubGlobal('RTCPeerConnection', class {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

interface Page {
	ui: FakeUi<SendView>;
	fakes: Fakes;
	actions: SendActions;
	host: HostHandshake;
}

async function sendPage(): Promise<Page> {
	const fakes = fakePageDeps(`#${formatLinkFragment(identity.link)}`);
	const ui = new FakeUi<SendView>();
	const controller = new SendController(ui, fakes.deps);
	await controller.init();
	return { ui, fakes, actions: controller.actions, host: new HostHandshake(identity) };
}

/** Picks one small file, presses Send, and waits for the page to join the room. */
async function pressSend(page: Page, hostPresent = true): Promise<void> {
	page.actions.addFiles([new File([new Uint8Array(1_000)], 'a.bin')]);
	page.actions.send();
	await until(() => page.fakes.signalings.length === 1, 'the join');
	page.fakes.signaling().joined(hostPresent);
}

/** The host says hello and accepts the sender's init: a whole handshake, as the real host runs it. */
async function handshake(page: Page): Promise<EstablishedSession> {
	const signaling = page.fakes.signaling();
	const before = signaling.sent.length;
	const links = page.fakes.links.length;
	signaling.frame({ type: 'signal', from: 'host', data: page.host.hello() });
	await until(() => signaling.sent.length > before, 'the init');
	const init = signaling.sent.at(-1)!.data as string;
	const { accept, session } = await page.host.receiveInit(init);
	signaling.frame({ type: 'signal', from: 'host', data: accept });
	await until(() => page.fakes.links.length > links, 'the connection');
	return session;
}

/** Opens the newest connection, with a real receiving session at its other end. */
function openLink(page: Page, session: EstablishedSession): ReceiverSession {
	const pair = createTransportPair();
	const receiver = new ReceiverSession(new MemorySink());
	receiver.attach(pair.b, session.keys);
	page.fakes.link().opened(pair.a);
	return receiver;
}

const view = (page: Page) => page.ui.last;
const phase = (page: Page) => {
	const last = view(page);
	return last.screen === 'transfer' ? last.phase : last.screen;
};
const notice = (page: Page) => {
	const last = view(page);
	return last.screen === 'transfer' ? last.notice : undefined;
};

describe('the send page, waiting for the host', () => {
	it('rejoins once when the host’s page doesn’t answer, then says it isn’t answering', async () => {
		const page = await sendPage();
		await pressSend(page);
		const signaling = page.fakes.signaling();
		expect(phase(page)).toBe('connecting');

		await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS - 1);
		expect(signaling.rejoins).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(signaling.rejoins).toBe(1);
		expect(phase(page)).toBe('connecting');

		// Back in the room: the wait starts again, and this time ends the send.
		signaling.joined();
		await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS);
		expect(view(page)).toMatchObject({
			screen: 'problem',
			problem: { kind: 'not-answering' },
			canRetry: true
		});
		expect(signaling.done).toBe(true);
	});

	it('doesn’t count time while the host’s page is away or the socket is down', async () => {
		const page = await sendPage();
		await pressSend(page, false);
		const signaling = page.fakes.signaling();
		expect(phase(page)).toBe('waiting-for-recipient');
		await vi.advanceTimersByTimeAsync(10 * ANSWER_TIMEOUT_MS);
		expect(signaling.rejoins).toBe(0);

		signaling.frame({ type: 'host-back' });
		await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS / 2);
		signaling.emit({ type: 'down' });
		signaling.emit({ type: 'retrying', health: 'offline' });
		expect(notice(page)).toEqual({ kind: 'offline' });
		await vi.advanceTimersByTimeAsync(ROOM_UNREACHABLE_LIMIT_MS - 1_000);
		expect(signaling.rejoins).toBe(0);
		expect(phase(page)).toBe('connecting');

		// Online again: the notice goes, and the wait starts over.
		signaling.joined();
		expect(notice(page)).toBeNull();
		await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS - 1);
		expect(signaling.rejoins).toBe(0);
	});

	it('says the server can’t be reached when the socket retries while online, then gives up after a while', async () => {
		const page = await sendPage();
		await pressSend(page);
		const signaling = page.fakes.signaling();
		signaling.emit({ type: 'down' });
		signaling.emit({ type: 'retrying', health: 'ok' });
		// No direct connection, so the notice mustn't promise that files keep going.
		expect(notice(page)).toEqual({ kind: 'server-unreachable', channelOpen: false });
		await vi.advanceTimersByTimeAsync(ROOM_UNREACHABLE_LIMIT_MS - 1);
		expect(phase(page)).toBe('connecting');
		await vi.advanceTimersByTimeAsync(1);
		expect(view(page)).toMatchObject({
			screen: 'problem',
			problem: { kind: 'server-unreachable' },
			canRetry: true
		});
		expect(signaling.done).toBe(true);
	});

	it('says it’s offline after a while when the browser is', async () => {
		const page = await sendPage();
		await pressSend(page);
		page.fakes.signaling().emit({ type: 'down' });
		page.fakes.signaling().emit({ type: 'retrying', health: 'offline' });
		await vi.advanceTimersByTimeAsync(ROOM_UNREACHABLE_LIMIT_MS);
		expect(view(page)).toMatchObject({
			screen: 'problem',
			problem: { kind: 'offline' },
			canRetry: true
		});
	});

	it('starts the wait over when the Room comes back in time', async () => {
		const page = await sendPage();
		await pressSend(page);
		const signaling = page.fakes.signaling();
		signaling.emit({ type: 'down' });
		await vi.advanceTimersByTimeAsync(ROOM_UNREACHABLE_LIMIT_MS - 1_000);
		signaling.joined();
		signaling.emit({ type: 'down' });
		await vi.advanceTimersByTimeAsync(ROOM_UNREACHABLE_LIMIT_MS - 1_000);
		expect(phase(page)).toBe('connecting');
	});

	it('says JustSend is busy today, with the reset time, when the Room is used up', async () => {
		const page = await sendPage();
		await pressSend(page);
		page.fakes.signaling().emit({ type: 'down' });
		page.fakes.signaling().emit({ type: 'retrying', health: 'busy' });
		expect(view(page)).toMatchObject({
			screen: 'problem',
			problem: { kind: 'busy-today', resetsAt: expect.any(Number) },
			canRetry: true
		});
		expect(page.fakes.signaling().done).toBe(true);
	});

	it('stops waiting once the host’s accept has come', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		await vi.advanceTimersByTimeAsync(3 * ANSWER_TIMEOUT_MS);
		expect(page.fakes.signaling().rejoins).toBe(0);
		// The connection's own timeout decides from here.
		page.fakes.link().ended('timeout');
		expect(view(page)).toMatchObject({ screen: 'problem', problem: { kind: 'cant-connect' } });
	});
});

describe('the send page, when it can’t connect', () => {
	it('stays in the room, so the host can say so too, then lets it go after a while', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		const signaling = page.fakes.signaling();
		page.fakes.link().ended('ice-failed');
		expect(view(page)).toMatchObject({
			screen: 'problem',
			problem: { kind: 'cant-connect' },
			canRetry: true
		});
		expect(signaling.done).toBe(false);
		await vi.advanceTimersByTimeAsync(CANT_CONNECT_STAY_MS - 1);
		expect(signaling.done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(signaling.done).toBe(true);
		expect(view(page)).toMatchObject({ screen: 'problem', problem: { kind: 'cant-connect' } });
	});

	it('ignores the host meanwhile: only Try again starts over', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		const signaling = page.fakes.signaling();
		page.fakes.link().ended('timeout');
		const sent = signaling.sent.length;
		signaling.frame({ type: 'signal', from: 'host', data: page.host.hello() });
		await idle();
		expect(signaling.sent.length).toBe(sent);
		expect(view(page).screen).toBe('problem');
	});

	it('rejoins the room it stayed in on Try again, which makes the host start a new handshake', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		const signaling = page.fakes.signaling();
		page.fakes.link().ended('ice-failed');

		page.actions.retry();
		expect(signaling.rejoins).toBe(1);
		expect(page.fakes.signalings).toHaveLength(1);
		expect(phase(page)).toBe('connecting');
		signaling.joined();
		const session = await handshake(page);
		openLink(page, session);
		await until(() => phase(page) === 'delivered', 'delivery');
		// The room it kept is the transfer's now: nothing lets it go.
		await vi.advanceTimersByTimeAsync(CANT_CONNECT_STAY_MS);
		expect(signaling.done).toBe(false);
	});

	it('starts clean on Try again when the room it stayed in has ended meanwhile', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		const signaling = page.fakes.signaling();
		page.fakes.link().ended('ice-failed');
		// The kept socket drops, can't get back, and the client gives up before the stay is over.
		signaling.emit({ type: 'down' });
		signaling.emit({ type: 'retrying', health: 'ok' });
		signaling.emit({ type: 'ended', end: { kind: 'unavailable', health: 'failed' } });

		page.actions.retry();
		expect(phase(page)).toBe('connecting');
		// No word about a socket that no longer exists: the new join says how the Room is.
		expect(notice(page)).toBeNull();
		await until(() => page.fakes.signalings.length === 2, 'the new join');
	});

	it('joins afresh on Try again once it has let the room go', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		page.fakes.link().ended('timeout');
		await vi.advanceTimersByTimeAsync(CANT_CONNECT_STAY_MS);
		page.actions.retry();
		await until(() => page.fakes.signalings.length === 2, 'the new join');
		expect(page.fakes.signalings[0]!.rejoins).toBe(0);
	});

	it('lets the room go on Choose files again', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		const signaling = page.fakes.signaling();
		page.fakes.link().ended('ice-failed');
		page.actions.sendMore();
		expect(signaling.done).toBe(true);
		expect(view(page)).toMatchObject({ screen: 'pick', files: [{ name: 'a.bin' }] });

		// Sending them again joins afresh.
		page.actions.send();
		await until(() => page.fakes.signalings.length === 2, 'the new join');
	});

	it('still leaves the room for every other problem', async () => {
		const page = await sendPage();
		await pressSend(page);
		await handshake(page);
		const signaling = page.fakes.signaling();
		page.fakes.link().ended('too-small');
		expect(view(page)).toMatchObject({ screen: 'problem', problem: { kind: 'unsupported' } });
		expect(signaling.done).toBe(true);
	});
});

describe('the send page, with a working connection', () => {
	it('carries on over it when the Room ends, and finishes the transfer', async () => {
		const page = await sendPage();
		await pressSend(page);
		const session = await handshake(page);
		openLink(page, session);
		expect(phase(page)).toBe('sending');

		page.fakes.signaling().emit({
			type: 'ended',
			end: { kind: 'error', code: 'capacity' }
		});
		expect(page.fakes.link().closed).toBe(false);
		expect(notice(page)).toEqual({ kind: 'server-unreachable', channelOpen: true });
		await until(() => phase(page) === 'delivered', 'delivery');
		expect(page.fakes.links).toHaveLength(1);
	});

	it('keeps trying the Room while sending on a busy day, with the connection untouched', async () => {
		const page = await sendPage();
		page.actions.addFiles([new File([new Uint8Array(10_000_000)], 'big.bin')]);
		page.actions.send();
		await until(() => page.fakes.signalings.length === 1, 'the join');
		page.fakes.signaling().joined();
		const session = await handshake(page);
		// No receiving session: the transfer stays in progress for as long as the test needs.
		page.fakes.link().opened(createTransportPair().a);
		void session;
		page.fakes.signaling().emit({ type: 'down' });
		page.fakes.signaling().emit({ type: 'retrying', health: 'busy' });
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(page.fakes.link().closed).toBe(false);
		expect(phase(page)).toBe('sending');
		expect(notice(page)).toEqual({ kind: 'server-unreachable', channelOpen: true });

		// The connection goes too: with no way back in until midnight, the page says so at once.
		page.fakes.link().ended('disconnected');
		expect(view(page)).toMatchObject({ screen: 'problem', problem: { kind: 'busy-today' } });
	});

	it('says the server can’t be reached when a dropped connection can’t be set up again without it', async () => {
		const page = await sendPage();
		page.actions.addFiles([new File([new Uint8Array(10_000_000)], 'big.bin')]);
		page.actions.send();
		await until(() => page.fakes.signalings.length === 1, 'the join');
		page.fakes.signaling().joined();
		await handshake(page);
		page.fakes.link().opened(createTransportPair().a);
		page.fakes.signaling().emit({ type: 'down' });
		page.fakes.signaling().emit({ type: 'retrying', health: 'ok' });
		page.fakes.link().ended('disconnected');
		expect(phase(page)).toBe('reconnecting');
		expect(notice(page)).toEqual({ kind: 'server-unreachable', channelOpen: false });
		await vi.advanceTimersByTimeAsync(Math.max(RECOVERY_LIMIT_MS, ROOM_UNREACHABLE_LIMIT_MS));
		expect(view(page)).toMatchObject({
			screen: 'problem',
			problem: { kind: 'server-unreachable' },
			canRetry: true
		});
	});

	it('shows why the Room ended once the connection goes too, mid-transfer', async () => {
		const page = await sendPage();
		page.actions.addFiles([new File([new Uint8Array(10_000_000)], 'big.bin')]);
		page.actions.send();
		await until(() => page.fakes.signalings.length === 1, 'the join');
		page.fakes.signaling().joined();
		await handshake(page);
		page.fakes.link().opened(createTransportPair().a);
		page.fakes.signaling().emit({ type: 'ended', end: { kind: 'error', code: 'capacity' } });
		expect(phase(page)).toBe('sending');
		page.fakes.link().ended('disconnected');
		expect(view(page)).toMatchObject({ screen: 'problem', problem: { kind: 'busy-today' } });
	});

	it('keeps it when a hello comes, until that handshake’s accept proves it', async () => {
		const page = await sendPage();
		page.actions.addFiles([new File([new Uint8Array(10_000_000)], 'big.bin')]);
		page.actions.send();
		await until(() => page.fakes.signalings.length === 1, 'the join');
		const signaling = page.fakes.signaling();
		signaling.joined();
		const hello = page.host.hello();
		signaling.frame({ type: 'signal', from: 'host', data: hello });
		await until(() => signaling.sent.length === 1, 'the init');
		const { accept } = await page.host.receiveInit(signaling.sent[0]!.data as string);
		signaling.frame({ type: 'signal', from: 'host', data: accept });
		await until(() => page.fakes.links.length === 1, 'the connection');
		const first = page.fakes.link();
		first.opened(createTransportPair().a);

		// The same hello again, as a replay through the Room would bring it. The page answers it (the host
		// will ignore an init for a hello it has moved on from), but the connection stays.
		signaling.frame({ type: 'signal', from: 'host', data: hello });
		await until(() => signaling.sent.length === 2, 'the second init');
		expect(first.closed).toBe(false);
		expect(phase(page)).toBe('sending');

		// A hello with someone else's key is ignored too: the open connection was made with the link's.
		const stranger = new HostHandshake(await createHostIdentity());
		signaling.frame({ type: 'signal', from: 'host', data: stranger.hello() });
		await idle();
		expect(first.closed).toBe(false);
		expect(view(page).screen).toBe('transfer');

		// A real new handshake, accepted: now the old connection gives way to the new one.
		await handshake(page);
		expect(first.closed).toBe(true);
		expect(page.fakes.links).toHaveLength(2);
	});

	it('stays reconnecting when the host says hello again before the replacement opens', async () => {
		const page = await sendPage();
		page.actions.addFiles([new File([new Uint8Array(10_000_000)], 'big.bin')]);
		page.actions.send();
		await until(() => page.fakes.signalings.length === 1, 'the join');
		const signaling = page.fakes.signaling();
		signaling.joined();
		await handshake(page);
		page.fakes.link().opened(createTransportPair().a);
		expect(phase(page)).toBe('sending');

		// A new handshake replaces the open connection: the files pause, as after a drop.
		await handshake(page);
		expect(phase(page)).toBe('reconnecting');

		// The host tries again before that connection opens (its side timed out first).
		const before = signaling.sent.length;
		signaling.frame({ type: 'signal', from: 'host', data: page.host.hello() });
		await until(() => signaling.sent.length > before, 'the init');
		expect(phase(page)).toBe('reconnecting');
		await handshake(page);
		expect(phase(page)).toBe('reconnecting');
	});
});

describe('the send page, picking', () => {
	it('says how many files didn’t fit, instead of dropping them quietly', async () => {
		const page = await sendPage();
		const files = Array.from({ length: MAX_FILES + 2 }, (_, i) => new File([], `${i}.txt`));
		page.actions.addFiles(files);
		expect(view(page)).toMatchObject({
			screen: 'pick',
			limitReached: true,
			notAdded: { count: 2, max: MAX_FILES }
		});
		expect(view(page).screen === 'pick' && view(page).files).toHaveLength(MAX_FILES);
		page.actions.removeFile('f0');
		expect(view(page)).toMatchObject({ notAdded: null });
	});
});
