import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTransportPair, MemorySink } from '../core/testing';
import type { ReceiveActions, ReceiveView, SendActions, SendView } from '../ui/view';
import { ReceiveController, type ReceiveDeps } from './receive';
import { SendController } from './send';
import {
	fakePageDeps,
	fakeTimers,
	FakeRoom,
	FakeUi,
	idle,
	until,
	type Fakes
} from './testing/fakes';
import { CANT_CONNECT_STAY_MS } from './timing';

// Both pages at once, in one fake Room, with real handshakes between them: what each says when the first
// direct connection never opens, whichever page's connect timer fires first, and how Try again gets the
// host to start over. Each page alone is tested in receive.test.ts and send.test.ts.

beforeEach(() => {
	vi.useFakeTimers(fakeTimers);
	vi.stubGlobal('RTCPeerConnection', class {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

interface Side<View, Actions> {
	ui: FakeUi<View>;
	fakes: Fakes;
	actions: Actions;
}

interface Pages {
	room: FakeRoom;
	host: Side<ReceiveView, ReceiveActions>;
	sender: Side<SendView, SendActions>;
}

/** The host creates a link and claims the room; the sender opens the link. */
async function bothPages(): Promise<Pages> {
	const room = new FakeRoom();
	const hostFakes = fakePageDeps();
	const deps: ReceiveDeps = {
		...hostFakes.deps,
		storage: {
			canPickFolder: () => false,
			detect: () => Promise.resolve('browser'),
			open: () => Promise.resolve(new MemorySink()),
			purgeLeftovers: () => Promise.resolve(0)
		}
	};
	const hostUi = new FakeUi<ReceiveView>();
	const host = new ReceiveController(hostUi, deps);
	await host.init();
	host.actions.createLink();
	await until(() => hostFakes.signalings.length === 1, 'the claim');
	room.claim(hostFakes.signaling());
	const view = hostUi.last;
	if (view.screen !== 'session') throw new Error(`not in a session: ${view.screen}`);

	const senderFakes = fakePageDeps(view.link.slice(view.link.indexOf('#')));
	const senderUi = new FakeUi<SendView>();
	const sender = new SendController(senderUi, senderFakes.deps);
	await sender.init();
	return {
		room,
		host: { ui: hostUi, fakes: hostFakes, actions: host.actions },
		sender: { ui: senderUi, fakes: senderFakes, actions: sender.actions }
	};
}

/** The sender sends a file; resolves once the handshake is done and both pages are connecting. */
async function sendUntilConnecting(pages: Pages): Promise<void> {
	const { host, sender, room } = pages;
	sender.actions.addFiles([new File([new Uint8Array(1_000)], 'a.bin')]);
	sender.actions.send();
	await until(() => sender.fakes.signalings.length === 1, 'the join');
	room.join(sender.fakes.signaling());
	await until(
		() => host.fakes.links.length === 1 && sender.fakes.links.length === 1,
		'both connections'
	);
}

const hostSession = (pages: Pages) => {
	const view = pages.host.ui.last;
	if (view.screen !== 'session') throw new Error(`not in a session: ${view.screen}`);
	return view;
};

const cantConnect = { screen: 'problem', problem: { kind: 'cant-connect' }, canRetry: true };

describe('both pages, when the first connection never opens', () => {
	it('both say so when the sender gives up first, even long before the host does', async () => {
		const pages = await bothPages();
		await sendUntilConnecting(pages);

		// ICE failed on the sender's side well before its timer: it gives up at once.
		pages.sender.fakes.link().ended('ice-failed');
		expect(pages.sender.ui.last).toMatchObject(cantConnect);
		// Whatever the Room would pass on about it has reached the host by now.
		await idle();
		expect(hostSession(pages).notice).toBeNull();

		await vi.advanceTimersByTimeAsync(CANT_CONNECT_STAY_MS / 2);
		pages.host.fakes.link().ended('timeout');
		expect(hostSession(pages)).toMatchObject({
			phase: 'waiting',
			notice: { kind: 'cant-connect' }
		});
	});

	it('both say so when the host gives up first', async () => {
		const pages = await bothPages();
		await sendUntilConnecting(pages);
		pages.host.fakes.link().ended('timeout');
		expect(hostSession(pages).notice).toEqual({ kind: 'cant-connect' });
		pages.sender.fakes.link().ended('timeout');
		expect(pages.sender.ui.last).toMatchObject(cantConnect);
		await idle();
		expect(hostSession(pages).notice).toEqual({ kind: 'cant-connect' });
	});

	it('the host stays quiet about a sender that closed its tab before the connection came up', async () => {
		const pages = await bothPages();
		await sendUntilConnecting(pages);
		pages.room.leave();
		await idle();
		pages.host.fakes.link().ended('timeout');
		expect(hostSession(pages)).toMatchObject({ phase: 'waiting', notice: null });
	});

	it('the host keeps its notice when the sender lets the room go later', async () => {
		const pages = await bothPages();
		await sendUntilConnecting(pages);
		pages.sender.fakes.link().ended('ice-failed');
		pages.host.fakes.link().ended('timeout');
		await vi.advanceTimersByTimeAsync(CANT_CONNECT_STAY_MS);
		expect(pages.sender.fakes.signaling().done).toBe(true);
		await idle();
		expect(hostSession(pages)).toMatchObject({
			phase: 'waiting',
			notice: { kind: 'cant-connect' }
		});
	});

	it('Try again gets a new handshake from the host, and the files go', async () => {
		const pages = await bothPages();
		await sendUntilConnecting(pages);
		const { host, sender } = pages;
		sender.fakes.link().ended('ice-failed');
		host.fakes.link().ended('timeout');

		// The network allows it now. The sender's rejoin is all the host needs to start over.
		sender.actions.retry();
		expect(sender.fakes.signaling().rejoins).toBe(1);
		await until(
			() => host.fakes.links.length === 2 && sender.fakes.links.length === 2,
			'the new connections'
		);
		const pair = createTransportPair();
		host.fakes.link().opened(pair.b);
		sender.fakes.link().opened(pair.a);
		await until(() => {
			const view = sender.ui.last;
			return view.screen === 'transfer' && view.phase === 'delivered';
		}, 'delivery');
		expect(hostSession(pages)).toMatchObject({ phase: 'received', notice: null });
		// The room was kept for Try again, and stays: no timer lets it go under a transfer.
		await vi.advanceTimersByTimeAsync(CANT_CONNECT_STAY_MS);
		expect(sender.fakes.signaling().done).toBe(false);
	});

	it('Try again after the sender let the room go joins afresh, and the host starts over too', async () => {
		const pages = await bothPages();
		await sendUntilConnecting(pages);
		const { host, sender, room } = pages;
		sender.fakes.link().ended('timeout');
		host.fakes.link().ended('timeout');
		await vi.advanceTimersByTimeAsync(CANT_CONNECT_STAY_MS);

		sender.actions.retry();
		await until(() => sender.fakes.signalings.length === 2, 'the new join');
		room.join(sender.fakes.signaling());
		await until(
			() => host.fakes.links.length === 2 && sender.fakes.links.length === 2,
			'the new connections'
		);
		expect(sender.ui.last).toMatchObject({ screen: 'transfer', phase: 'connecting' });
	});
});
