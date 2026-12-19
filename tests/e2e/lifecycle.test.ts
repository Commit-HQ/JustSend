import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import {
	closeNewestSocket,
	complaints,
	createLink,
	expectedHashes,
	exposePeers,
	exposeSockets,
	folderHashes,
	folderHost,
	hostStatus,
	peerCount,
	sendFiles,
	senderStatus,
	setSlowWrites,
	slowWritesWhenAsked,
	socketCount,
	testFile,
	waitForProgress
} from './helpers';

// What happens to a link and a transfer when something outside the direct connection goes wrong: a
// signaling socket that blips, a Room that can't be reached at all, someone flooding the room with joins,
// and a recipient's page that is in the room but never answers. The direct connection carries files
// without the Room, so none of these may end a working transfer, and none may leave a page stuck.

const ROOM = '**/api/rooms/**';
/** A well-formed link to a room that only a mock answers for. */
const MOCK_LINK = `/to#v1.${'A'.repeat(43)}.${'A'.repeat(22)}`;

const problemTitle = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemTitle"]');
const problemBody = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemBody"]');
const noticeTitle = (page: Page, screen: 'session' | 'transfer') =>
	page.locator(`section[data-screen="${screen}"] [data-ref="noticeTitle"]`);
const noticeBody = (page: Page, screen: 'session' | 'transfer') =>
	page.locator(`section[data-screen="${screen}"] [data-ref="noticeBody"]`);

/** The connection state of each RTCPeerConnection the page made (see exposePeers). */
const peerStates = (page: Page) =>
	page.evaluate(() =>
		(window as unknown as { __peers: RTCPeerConnection[] }).__peers.map(
			(peer) => peer.connectionState
		)
	);

/** How many of the page's WebSockets are open (see exposeSockets). */
const openSockets = (page: Page) =>
	page.evaluate(
		() =>
			(window as unknown as { __sockets: WebSocket[] }).__sockets.filter(
				(socket) => socket.readyState === WebSocket.OPEN
			).length
	);

/** Statuses a page shows from now on, sampled until stopped: a change that comes and goes is caught too. */
function watchStatuses(pages: Page[]): { stop(): Promise<string[]> } {
	const seen = new Set<string>();
	let running = true;
	const sampling = (async () => {
		while (running) {
			for (const page of pages) {
				const text = await page
					.locator('section[data-screen]:not([hidden]) [data-ref="status"]')
					.textContent()
					.catch(() => null);
				if (text) seen.add(text);
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	})();
	return {
		async stop() {
			running = false;
			await sampling;
			return [...seen];
		}
	};
}

// One transfer for both, since each new link counts against the Room's limit of 20 a minute from one
// address, which the whole suite, all on localhost, comes close to.
test('a sender’s signaling blip, and then a Room gone busy for both pages, leave the direct connection alone', async ({
	browser
}) => {
	test.setTimeout(120_000);
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	for (const context of [hostContext, senderContext]) {
		await exposePeers(context);
		await exposeSockets(context);
	}
	// A slow disk keeps the transfer going for as long as the test needs.
	await slowWritesWhenAsked(hostContext, true);
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	const files = [
		testFile('blip.bin', 24 * 1024 * 1024),
		testFile('after.txt', 2_000, 'text/plain')
	];
	await sendFiles(sender, link, files);
	await expect(hostStatus(host)).toHaveText('Receiving files', { timeout: 30_000 });
	await waitForProgress(host, 0.02);
	expect(await peerCount(host)).toBe(1);
	expect(await peerCount(sender)).toBe(1);
	const watch = watchStatuses([host, sender]);

	// The blip: the sender's socket closes as a network change closes it, and the page reconnects.
	await closeNewestSocket(sender);
	await expect.poll(() => socketCount(sender)).toBe(2);
	await expect
		.poll(() =>
			sender.evaluate(
				() => (window as unknown as { __sockets: WebSocket[] }).__sockets[1]!.readyState
			)
		)
		.toBe(WebSocket.OPEN);
	// Time for the host to hear peer-left and the returning peer-joined, and to have done nothing about it.
	await host.waitForTimeout(3_000);
	expect(await peerCount(host)).toBe(1);
	expect(await peerCount(sender)).toBe(1);
	expect(await peerStates(host)).toEqual(['connected']);

	// Then the day's quota runs out: every new socket to the Room fails and /api/health says busy. Both
	// signaling sockets drop, as on a network change, and can't come back.
	for (const context of [hostContext, senderContext]) {
		await context.route('**/api/health', (route) =>
			route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"capacity"}' })
		);
		await context.routeWebSocket(ROOM, (ws) => ws.close({ code: 1006 }));
	}
	await closeNewestSocket(host);
	await closeNewestSocket(sender);
	// Both pages say the server can't be reached, and that the files keep going.
	const unreachable = 'Can’t reach the JustSend server right now';
	await expect(noticeTitle(host, 'session')).toHaveText(unreachable, { timeout: 15_000 });
	await expect(noticeTitle(sender, 'transfer')).toHaveText(unreachable, { timeout: 15_000 });
	// Their direct connection is open, so the notices may say so.
	await expect(noticeBody(host, 'session')).toContainText('keep coming over the direct connection');
	await expect(noticeBody(sender, 'transfer')).toContainText(
		'keep going over the direct connection'
	);
	expect(await peerStates(host)).toEqual(['connected']);

	await setSlowWrites(host, false);
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 60_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	const statuses = await watch.stop();
	expect(statuses).not.toContain('Reconnecting');
	// The host's link is still open: the Room is only away, not known to be gone.
	await expect(host.getByRole('button', { name: 'Close link' })).toBeVisible();
	// The same one connection all the way: no new handshake, no resume.
	expect(await peerCount(host)).toBe(1);
	expect(await peerCount(sender)).toBe(1);
	expect(await folderHashes(host)).toEqual(expectedHashes(files));

	// Chrome logs the health check's 503, which is the answer the pages ask for.
	const logged =
		'Failed to load resource: the server responded with a status of 503 (Service Unavailable)';
	expect([...hostComplaints, ...senderComplaints].filter((text) => text !== logged)).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});

// Both pages on one network that loses its internet for a moment, or a deploy, which closes every socket
// to the Room: both signaling sockets drop at once while files flow directly. Whichever page gets back
// into the Room first, the host must recognise the sender and keep the channel it has.
for (const first of ['host', 'sender'] as const) {
	test(`both signaling sockets dropping at once leave the direct connection alone, the ${first} back first`, async ({
		browser
	}) => {
		test.setTimeout(120_000);
		const hostContext = await folderHost(browser);
		const senderContext = await browser.newContext();
		for (const context of [hostContext, senderContext]) {
			await exposePeers(context);
			await exposeSockets(context);
		}
		await slowWritesWhenAsked(hostContext, true);
		const host = await hostContext.newPage();
		const sender = await senderContext.newPage();
		const hostComplaints = complaints(host);
		const senderComplaints = complaints(sender);

		const link = await createLink(host);
		const files = [testFile('both.bin', 24 * 1024 * 1024)];
		await sendFiles(sender, link, files);
		await expect(hostStatus(host)).toHaveText('Receiving files', { timeout: 30_000 });
		await waitForProgress(host, 0.02);
		const watch = watchStatuses([host, sender]);

		// The page that comes back second can't reach the Room until the other is back in it.
		const [early, late] = first === 'host' ? [host, sender] : [sender, host];
		const lateContext = late === host ? hostContext : senderContext;
		let holding = true;
		await lateContext.routeWebSocket(
			(url) => holding && url.pathname.startsWith('/api/rooms/'),
			(ws) => ws.close({ code: 1006 })
		);
		await closeNewestSocket(late);
		await closeNewestSocket(early);
		await expect.poll(() => openSockets(early), { timeout: 15_000 }).toBe(1);
		// Time for the Room to have answered the early page's claim or join.
		await early.waitForTimeout(500);
		holding = false;
		await expect.poll(() => openSockets(late), { timeout: 15_000 }).toBe(1);
		// Time for the host to hear the late page's arrival, and to have done nothing about it.
		await host.waitForTimeout(3_000);
		expect(await peerCount(host)).toBe(1);
		expect(await peerCount(sender)).toBe(1);
		expect(await peerStates(host)).toEqual(['connected']);

		await setSlowWrites(host, false);
		await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 60_000 });
		await expect(hostStatus(host)).toHaveText('Files received');
		expect(await watch.stop()).not.toContain('Reconnecting');
		expect(await peerCount(host)).toBe(1);
		expect(await peerCount(sender)).toBe(1);
		expect(await folderHashes(host)).toEqual(expectedHashes(files));
		expect([...hostComplaints, ...senderComplaints]).toEqual([]);
		await hostContext.close();
		await senderContext.close();
	});
}

test('a flood of joins and leaves neither ends the link nor keeps a real sender out', async ({
	browser
}) => {
	test.setTimeout(120_000);
	const hostContext = await folderHost(browser);
	await exposeSockets(hostContext);
	const host = await hostContext.newPage();
	const hostComplaints = complaints(host);
	const link = await createLink(host);
	const roomUrl = await host.evaluate(
		() => (window as unknown as { __sockets: WebSocket[] }).__sockets[0]!.url
	);

	// Anyone with the link can join as a sender with a token of their own and leave again, as fast as
	// the Room answers. Each join used to cost the host a hello, and 120 frames a minute ended its link.
	const floodContext = await browser.newContext();
	const flooder = await floodContext.newPage();
	await flooder.goto('/how');
	const flood = await flooder.evaluate(
		async (url) => {
			const token = () =>
				btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
					.replaceAll('+', '-')
					.replaceAll('/', '_')
					.replace(/=+$/, '');
			let joined = 0;
			for (let i = 0; i < 150; i++) {
				await new Promise<void>((resolve) => {
					const ws = new WebSocket(url);
					ws.onopen = () => ws.send(JSON.stringify({ type: 'join', token: token() }));
					ws.onmessage = (event) => {
						if (JSON.parse(String(event.data)).type === 'joined') {
							joined++;
							ws.close();
						}
					};
					ws.onclose = () => resolve();
					ws.onerror = () => resolve();
				});
			}
			return joined;
		},
		roomUrl.replace('role=host', 'role=sender')
	);
	expect(flood).toBeGreaterThan(120);

	// The link is still open, on the same socket: the host never went over the Room's frame limit.
	await host.waitForTimeout(1_000);
	await expect(hostStatus(host)).toHaveText('Waiting for the sender');
	expect(await socketCount(host)).toBe(1);

	// A real sender, right after, gets through: its hello may wait a few seconds, no more.
	const senderContext = await browser.newContext();
	const sender = await senderContext.newPage();
	const senderComplaints = complaints(sender);
	const files = [testFile('after-the-flood.txt', 5_000, 'text/plain')];
	await sendFiles(sender, link, files);
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 30_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	expect(await socketCount(host)).toBe(1);
	expect(await folderHashes(host)).toEqual(expectedHashes(files));
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await floodContext.close();
	await senderContext.close();
});

// A sender in the room with no direct connection yet, when the Room becomes unreachable: nothing can move
// without it, so the page mustn't sit at Connecting for as long as it stays open, nor promise files that
// aren't going anywhere. A busy day is said at once, with when it ends; anything else after a few minutes.
for (const outage of ['busy', 'down'] as const) {
	test(`a sender with no direct connection is told when the Room is ${outage === 'busy' ? 'used up for the day' : 'unreachable'}`, async ({
		browser
	}) => {
		const senderContext = await browser.newContext();
		let unreachable = false;
		let room: WebSocketRoute | null = null;
		let joins = 0;
		await senderContext.routeWebSocket(ROOM, (ws) => {
			if (unreachable) return ws.close({ code: 1006 });
			room = ws;
			ws.onMessage((message) => {
				if (JSON.parse(String(message)).type !== 'join') return;
				joins++;
				// The host's page is there, but its hello is still to come.
				ws.send(
					JSON.stringify({ type: 'joined', peerId: 'k3J9xQ2a', iceServers: [], hostPresent: true })
				);
			});
		});
		await senderContext.clock.install();
		const sender = await senderContext.newPage();
		const senderComplaints = complaints(sender);
		await sendFiles(sender, MOCK_LINK, [testFile('a.txt', 1_000, 'text/plain')]);
		await expect(senderStatus(sender)).toHaveText('Connecting');
		await expect.poll(() => joins).toBe(1);

		// The Room goes: every new socket fails, and /api/health says why, or that the Worker is fine.
		if (outage === 'busy') {
			await senderContext.route('**/api/health', (route) =>
				route.fulfill({
					status: 503,
					contentType: 'application/json',
					body: '{"error":"capacity"}'
				})
			);
		}
		unreachable = true;
		await room!.close({ code: 1006 });

		const retry = sender.getByRole('button', { name: 'Try again' });
		if (outage === 'busy') {
			await expect(problemTitle(sender)).toHaveText('JustSend is busy today');
			await expect(problemBody(sender)).toContainText('Try again after');
		} else {
			await expect(noticeTitle(sender, 'transfer')).toHaveText(
				'Can’t reach the JustSend server right now'
			);
			await expect(noticeBody(sender, 'transfer')).not.toContainText('direct connection');
			await sender.clock.fastForward(170_000);
			await expect(senderStatus(sender)).toHaveText('Connecting');
			await sender.clock.fastForward(15_000);
			await expect(problemTitle(sender)).toHaveText('Can’t reach the JustSend server');
		}
		await expect(retry).toBeVisible();
		expect(joins).toBe(1);

		// Chrome logs the health check's 503, which is the answer the page asks for.
		const logged =
			'Failed to load resource: the server responded with a status of 503 (Service Unavailable)';
		expect(senderComplaints.filter((text) => text !== logged)).toEqual([]);
		await senderContext.close();
	});
}

test('a recipient’s page that is in the room but silent: the sender is told, with Try again', async ({
	browser
}) => {
	// A mocked Room, which never creates a link: the host's page is there (hostPresent) but never says
	// hello, as when its laptop is asleep or its tab frozen.
	const senderContext = await browser.newContext();
	let joins = 0;
	await senderContext.routeWebSocket(ROOM, (ws) => {
		ws.onMessage((message) => {
			if (JSON.parse(String(message)).type !== 'join') return;
			joins++;
			ws.send(
				JSON.stringify({ type: 'joined', peerId: 'k3J9xQ2a', iceServers: [], hostPresent: true })
			);
		});
	});
	await senderContext.clock.install();
	const sender = await senderContext.newPage();
	const senderComplaints = complaints(sender);

	await sendFiles(sender, MOCK_LINK, [testFile('a.txt', 1_000, 'text/plain')]);
	await expect(senderStatus(sender)).toHaveText('Connecting');
	await expect.poll(() => joins).toBe(1);

	// No answer in 25 seconds: the sender rejoins once, which gives the host's page another chance.
	await sender.clock.fastForward(26_000);
	await expect.poll(() => joins).toBe(2);
	await expect(senderStatus(sender)).toHaveText('Connecting');
	// Real time for the joined to arrive, which starts the second wait.
	await sender.waitForTimeout(300);

	// Still nothing: the sender is told in plain words, and can try again.
	await sender.clock.fastForward(26_000);
	await expect(problemTitle(sender)).toHaveText('The recipient’s page isn’t answering');
	await expect(
		sender.locator('section[data-screen="problem"] [data-ref="problemBody"]')
	).toContainText('keep it open');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();
	expect(joins).toBe(2);
	expect(senderComplaints).toEqual([]);
	await senderContext.close();
});
