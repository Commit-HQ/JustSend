import { expect, test, type Browser, type Page } from '@playwright/test';
import {
	complaints,
	createLink,
	expectedHashes,
	exposePeers,
	exposeSockets,
	folderHashes,
	folderHost,
	hostStatus,
	peerCount,
	relayOnlyWhenAsked,
	sendFiles,
	senderStatus,
	setRelayOnly,
	testFile
} from './helpers';

// When the two networks can't reach each other directly, there is no relay to fall back on, so both
// pages must say so plainly within the connection timeout (25 seconds), instead of waiting forever.
// Playwright's clock skips the wait: the timeout is the pages' own timer, the rest is real. Each page has
// its own clock, so the two give up in whichever order the test moves them, and both orders must end
// with both pages saying so.

const problemTitle = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemTitle"]');
const hostNotice = (host: Page) => host.locator('[data-ref="noticeTitle"]');

/** The sender's newest WebSocket is open: it is still in the room. */
const senderInRoom = (sender: Page) =>
	sender.evaluate(() => {
		const sockets = (window as unknown as { __sockets: WebSocket[] }).__sockets;
		return sockets.at(-1)?.readyState === WebSocket.OPEN;
	});

/** A host and a sender whose connection can't open, both trying, with their clocks under the test's control. */
async function unreachablePair(
	browser: Browser,
	files = [testFile('never.txt', 1_000, 'text/plain')]
) {
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	await exposePeers(hostContext);
	await exposePeers(senderContext);
	await exposeSockets(senderContext);
	// Relay candidates only, and there are no TURN servers: the sender has no way to connect at all.
	await relayOnlyWhenAsked(senderContext, true);
	await hostContext.clock.install();
	await senderContext.clock.install();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const found = [host, sender].map(complaints);

	const link = await createLink(host);
	await sendFiles(sender, link, files);
	// Both connections exist and are trying.
	await expect.poll(() => peerCount(sender)).toBe(1);
	await expect.poll(() => peerCount(host)).toBe(1);
	return {
		host,
		sender,
		complaints: () => found.flat(),
		close: async () => {
			await hostContext.close();
			await senderContext.close();
		}
	};
}

test('both pages say so when the two browsers can’t connect, the host giving up first', async ({
	browser
}) => {
	const { host, sender, complaints, close } = await unreachablePair(browser);
	await host.clock.fastForward('00:26');
	await expect(hostNotice(host)).toHaveText('The sender couldn’t connect');
	await sender.clock.fastForward('00:26');

	await expect(problemTitle(sender)).toHaveText('Can’t connect to the recipient');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();
	await expect(hostNotice(host)).toHaveText('The sender couldn’t connect');
	// The link stays open for another try.
	await expect(host.locator('section[data-screen="session"]')).toBeVisible();
	expect(complaints()).toEqual([]);
	await close();
});

test('the host says so too when the sender gives up first, and Try again connects once the network allows', async ({
	browser
}) => {
	const files = [testFile('second try.txt', 50_000, 'text/plain')];
	const { host, sender, complaints, close } = await unreachablePair(browser, files);

	await sender.clock.fastForward('00:26');
	await expect(problemTitle(sender)).toHaveText('Can’t connect to the recipient');
	// The sender stays in the room. If it had left, the Room's peer-left would reach the host well
	// within this second, and the host would take it for a sender who closed the tab.
	expect(await senderInRoom(sender)).toBe(true);
	await new Promise((resolve) => setTimeout(resolve, 1_000));
	await expect(hostStatus(host)).toHaveText('Connecting to the sender');
	await host.clock.fastForward('00:26');
	await expect(hostNotice(host)).toHaveText('The sender couldn’t connect');
	await expect(hostStatus(host)).toHaveText('Waiting for the sender');

	// The sender moves to a network that can connect, and tries again: the host starts a new handshake.
	await setRelayOnly(sender, false);
	await sender.getByRole('button', { name: 'Try again' }).click();
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 60_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	await expect(hostNotice(host)).toBeHidden();
	expect(await peerCount(sender)).toBe(2);
	expect(await folderHashes(host)).toEqual(expectedHashes(files));
	expect(complaints()).toEqual([]);
	await close();
});
