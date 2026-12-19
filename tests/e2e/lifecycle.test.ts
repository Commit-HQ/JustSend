import { expect, test, type BrowserContext, type Page } from '@playwright/test';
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

const problemTitle = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemTitle"]');
const noticeTitle = (page: Page, screen: 'session' | 'transfer') =>
	page.locator(`section[data-screen="${screen}"] [data-ref="noticeTitle"]`);

/** The connection state of each RTCPeerConnection the page made (see exposePeers). */
const peerStates = (page: Page) =>
	page.evaluate(() =>
		(window as unknown as { __peers: RTCPeerConnection[] }).__peers.map(
			(peer) => peer.connectionState
		)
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

test('a sender’s signaling socket that blips mid-transfer leaves the direct connection alone', async ({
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
	const files = [testFile('blip.bin', 24 * 1024 * 1024)];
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

	await setSlowWrites(host, false);
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 60_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	const statuses = await watch.stop();
	expect(statuses).not.toContain('Reconnecting');
	// The same one connection all the way: no handshake, no resume.
	expect(await peerCount(host)).toBe(1);
	expect(await peerCount(sender)).toBe(1);
	expect(await folderHashes(host)).toEqual(expectedHashes(files));
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});

test('a transfer on a direct connection finishes when the Room becomes unreachable for both pages', async ({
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
	const files = [
		testFile('busy.bin', 24 * 1024 * 1024),
		testFile('after.txt', 2_000, 'text/plain')
	];
	await sendFiles(sender, link, files);
	await expect(hostStatus(host)).toHaveText('Receiving files', { timeout: 30_000 });
	await waitForProgress(host, 0.02);

	// The day's quota runs out: every new socket to the Room fails and /api/health says busy. Then both
	// signaling sockets drop, as on a network change.
	const busy = async (context: BrowserContext) => {
		await context.route('**/api/health', (route) =>
			route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"capacity"}' })
		);
		await context.routeWebSocket(ROOM, (ws) => ws.close({ code: 1006 }));
	};
	await busy(hostContext);
	await busy(senderContext);
	await closeNewestSocket(host);
	await closeNewestSocket(sender);

	// Both pages say the server can't be reached, and that the files keep going.
	const unreachable = 'Can’t reach the JustSend server right now';
	await expect(noticeTitle(host, 'session')).toHaveText(unreachable, { timeout: 15_000 });
	await expect(noticeTitle(sender, 'transfer')).toHaveText(unreachable, { timeout: 15_000 });
	expect(await peerStates(host)).toEqual(['connected']);

	await setSlowWrites(host, false);
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 60_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	// The host's link is still open: the Room is only away, not known to be gone.
	await expect(host.getByRole('button', { name: 'Close link' })).toBeVisible();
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

test('a recipient’s page that is in the room but silent: the sender is told, with Try again', async ({
	browser
}) => {
	const hostContext = await folderHost(browser);
	// The host's page is frozen after claiming the room: it never sends another signal.
	await hostContext.addInitScript(() => {
		const send = WebSocket.prototype.send;
		WebSocket.prototype.send = function (this: WebSocket, data) {
			if (typeof data === 'string' && data.includes('"type":"signal"')) return;
			send.call(this, data);
		};
	});
	const senderContext = await browser.newContext();
	await exposeSockets(senderContext);
	await senderContext.clock.install();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	await sendFiles(sender, link, [testFile('a.txt', 1_000, 'text/plain')]);
	await expect(senderStatus(sender)).toHaveText('Connecting');
	await expect
		.poll(() =>
			sender.evaluate(
				() => (window as unknown as { __sockets: WebSocket[] }).__sockets[0]!.readyState
			)
		)
		.toBe(WebSocket.OPEN);

	// No answer in 25 seconds: the sender rejoins once, which gives the host's page another chance.
	await sender.clock.fastForward(26_000);
	await expect.poll(() => socketCount(sender)).toBe(2);
	await expect
		.poll(() =>
			sender.evaluate(
				() => (window as unknown as { __sockets: WebSocket[] }).__sockets[1]!.readyState
			)
		)
		.toBe(WebSocket.OPEN);
	await expect(senderStatus(sender)).toHaveText('Connecting');
	// Real time for the Room's joined to arrive, which starts the second wait.
	await sender.waitForTimeout(500);

	// Still nothing: the sender is told in plain words, and can try again.
	await sender.clock.fastForward(26_000);
	await expect(problemTitle(sender)).toHaveText('The recipient’s page isn’t answering');
	await expect(
		sender.locator('section[data-screen="problem"] [data-ref="problemBody"]')
	).toContainText('keep it open');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();
	expect(senderComplaints).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
