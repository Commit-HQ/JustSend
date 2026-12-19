import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
	complaints,
	createLink,
	folderHashes,
	folderHost,
	hostStatus,
	sendFiles,
	sha256,
	testFile,
	waitForProgress
} from './helpers';

// What both pages say when something outside them goes wrong: the Room can't be reached and the health
// check says why, the sender stops halfway, the room expires. Most of these mock the Room with Playwright's
// network interception, since the real one can't be made busy or expired on demand.

/** A well-formed link to a room that only the mocks below answer for. */
const MOCK_LINK = `/to#v1.${'A'.repeat(43)}.${'A'.repeat(22)}`;
const ROOM = '**/api/rooms/**';

const problemTitle = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemTitle"]');
const problemBody = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemBody"]');
const endedTitle = (page: Page) =>
	page.locator('section[data-screen="ended"] [data-ref="endedTitle"]');
const endedBody = (page: Page) =>
	page.locator('section[data-screen="ended"] [data-ref="endedBody"]');
const rowStates = (page: Page, screen: string) =>
	page
		.locator(`section[data-screen="${screen}"] .file-list > li`)
		.evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.state));

/** Every Room socket fails before it opens, as a refused upgrade does: the page sees only 1006. */
async function failRoomSockets(context: BrowserContext): Promise<void> {
	await context.routeWebSocket(ROOM, (ws) => ws.close({ code: 1006 }));
}

/** The host presses Create link, with the folder picker answered by the OPFS root. */
async function pressCreateLink(host: Page): Promise<void> {
	await host.goto('/');
	await host.getByRole('button', { name: 'Create link' }).click();
}

/** The sender picks one file on a link and presses Send. */
async function pressSend(sender: Page, link: string): Promise<void> {
	await sendFiles(sender, link, [testFile('a.txt', 100, 'text/plain')]);
}

test('a busy day: both pages say so, with the time it resets', async ({ browser }) => {
	// Mocks the Room: its socket fails to open and /api/health answers 503, as when the day's free
	// Durable Object requests are used up.
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	for (const context of [hostContext, senderContext]) {
		await failRoomSockets(context);
		await context.route('**/api/health', (route) =>
			route.fulfill({
				status: 503,
				contentType: 'application/json',
				body: '{"error":"capacity"}'
			})
		);
	}
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	await pressCreateLink(host);
	await expect(endedTitle(host)).toHaveText('JustSend is busy today');
	await expect(endedBody(host)).toContainText(/Try again after \S/);

	await pressSend(sender, MOCK_LINK);
	await expect(problemTitle(sender)).toHaveText('JustSend is busy today');
	await expect(problemBody(sender)).toContainText(/Try again after \S/);
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();

	// Chrome logs every 4xx or 5xx response to a fetch, and the health check's 503 is the answer it asks for.
	const logged =
		'Failed to load resource: the server responded with a status of 503 (Service Unavailable)';
	expect(hostComplaints).toEqual([logged]);
	expect(senderComplaints).toEqual([logged]);
	await hostContext.close();
	await senderContext.close();
});

test('offline: both pages say so', async ({ browser }) => {
	// Mocks the Room: its socket fails to open and /api/health gets no answer at all.
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	for (const context of [hostContext, senderContext]) {
		await failRoomSockets(context);
		await context.route('**/api/health', (route) => route.abort('internetdisconnected'));
	}
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	await pressCreateLink(host);
	await expect(endedTitle(host)).toHaveText('You’re offline');
	await pressSend(sender, MOCK_LINK);
	await expect(problemTitle(sender)).toHaveText('You’re offline');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();

	// Chrome logs a fetch that fails at the network level, which is how the page tells it's offline.
	const logged = 'Failed to load resource: net::ERR_INTERNET_DISCONNECTED';
	expect(hostComplaints).toEqual([logged]);
	expect(senderComplaints).toEqual([logged]);
	await hostContext.close();
	await senderContext.close();
});

test('an expired room: both pages say the link has expired', async ({ browser }) => {
	// Mocks the Room: the host's claim succeeds and the room then reaches its hard end; the sender's join
	// comes too late. Each gets the Room's `expired` error and a 4003 close, as docs/signaling.md says.
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	const expire = async (ws: import('@playwright/test').WebSocketRoute) => {
		ws.send(JSON.stringify({ type: 'error', code: 'expired', message: 'the room expired' }));
		await ws.close({ code: 4003 });
	};
	let expireHost: (() => Promise<void>) | null = null;
	await hostContext.routeWebSocket(ROOM, (ws) => {
		ws.onMessage((message) => {
			if (JSON.parse(String(message)).type !== 'claim') return;
			ws.send(
				JSON.stringify({
					type: 'claimed',
					iceServers: [],
					expiresAt: Date.now() + 60_000,
					peer: null
				})
			);
			expireHost = () => expire(ws);
		});
	});
	await senderContext.routeWebSocket(ROOM, (ws) => {
		ws.onMessage((message) => {
			if (JSON.parse(String(message)).type === 'join') void expire(ws);
		});
	});
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	await expireHost!();
	await expect(endedTitle(host)).toHaveText('This link has expired');
	await expect(host.getByRole('button', { name: /new link/i })).toBeVisible();

	await pressSend(sender, link);
	await expect(problemTitle(sender)).toHaveText('This link has expired');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeHidden();
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});

test('the sender stops halfway: delivered files stay, the partial one goes, and more can come', async ({
	browser
}) => {
	// The real Room, no mocks.
	test.setTimeout(120_000);
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	// A slow disk on the host, for the moment of the stop: the cancel then waits behind queued writes
	// after the channel has closed, so the host first takes the close for a drop. It must still end up
	// saying the sender stopped, and keep saying so past the 3 minutes a reconnection may take.
	await hostContext.addInitScript(() => {
		const slow = window as unknown as { __slowWrites: boolean };
		slow.__slowWrites = false;
		const write = FileSystemWritableFileStream.prototype.write;
		FileSystemWritableFileStream.prototype.write = async function (
			this: FileSystemWritableFileStream,
			...args: Parameters<typeof write>
		) {
			if (slow.__slowWrites) await new Promise((resolve) => setTimeout(resolve, 100));
			return write.apply(this, args);
		};
	});
	await hostContext.clock.install();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);
	const link = await createLink(host);

	const first = testFile('first.txt', 5_000, 'text/plain');
	const large = testFile('large.bin', 40 * 1024 * 1024);
	const last = testFile('last.txt', 3_000, 'text/plain');
	await sendFiles(sender, link, [first, large, last]);
	await expect(hostStatus(host)).toHaveText('Receiving files', { timeout: 30_000 });
	await waitForProgress(host, 0.05);

	await host.evaluate(() => ((window as unknown as { __slowWrites: boolean }).__slowWrites = true));
	await sender.getByRole('button', { name: 'Stop' }).click();
	const confirm = sender.getByRole('group', { name: 'Stop sending?' });
	// The confirm button ignores a click that comes too soon after arming, as a double-click.
	await sender.waitForTimeout(400);
	await confirm.getByRole('button', { name: 'Stop' }).click();

	// The sender: stopped by them, what was delivered stays delivered, and the rest can be sent again.
	await expect(problemTitle(sender)).toHaveText('You stopped sending');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeHidden();
	await expect(sender.getByRole('button', { name: 'Choose files again' })).toBeVisible();
	expect(await rowStates(sender, 'problem')).toEqual(['done', 'cancelled', 'cancelled']);

	// The host: a notice, the link still open, the delivered file kept and the partial one removed.
	await expect(host.locator('[data-ref="noticeTitle"]')).toHaveText('The sender stopped');
	await expect(hostStatus(host)).toHaveText('Ready for more files');
	await expect(host.getByRole('button', { name: 'Close link' })).toBeVisible();
	await expect.poll(() => rowStates(host, 'session')).toEqual(['done', 'cancelled', 'cancelled']);
	await expect.poll(() => folderHashes(host)).toEqual({ 'first.txt': sha256(first.buffer) });
	await host.evaluate(
		() => ((window as unknown as { __slowWrites: boolean }).__slowWrites = false)
	);
	await host.clock.fastForward('03:10');
	await expect(host.locator('[data-ref="noticeTitle"]')).toHaveText('The sender stopped');
	await expect(hostStatus(host)).toHaveText('Ready for more files');

	// The same link takes the rest as a new batch, over a new connection.
	await sender.getByRole('button', { name: 'Choose files again' }).click();
	await sender.getByRole('button', { name: 'Send 2 files' }).click();
	await expect(sender.locator('section[data-screen="transfer"] [data-ref="status"]')).toHaveText(
		'Delivered',
		{ timeout: 60_000 }
	);
	await expect(hostStatus(host)).toHaveText('Files received');
	await expect(host.locator('[data-ref="notice"]')).toBeHidden();
	expect(await rowStates(host, 'session')).toEqual([
		'done',
		'cancelled',
		'cancelled',
		'done',
		'done'
	]);
	expect(await folderHashes(host)).toEqual({
		'first.txt': sha256(first.buffer),
		'large.bin': sha256(large.buffer),
		'last.txt': sha256(last.buffer)
	});
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
