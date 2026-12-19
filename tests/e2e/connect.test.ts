import { expect, test, type Page } from '@playwright/test';
import {
	complaints,
	createLink,
	exposePeers,
	folderHost,
	relayOnlyWhenAsked,
	sendFiles,
	testFile
} from './helpers';

// When the two networks can't reach each other directly, there is no relay to fall back on, so both
// pages must say so plainly within the connection timeout (25 seconds), instead of waiting forever.
// Playwright's clock skips the wait: the timeout is the pages' own timer, the rest is real.

const problemTitle = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemTitle"]');
const peerCount = (page: Page) =>
	page.evaluate(() => (window as unknown as { __peers: unknown[] }).__peers.length);

test('both pages say so when the two browsers can’t connect', async ({ browser }) => {
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	await exposePeers(hostContext);
	await exposePeers(senderContext);
	// Relay candidates only, and there are no TURN servers: the sender has no way to connect at all.
	await relayOnlyWhenAsked(senderContext, true);
	await hostContext.clock.install();
	await senderContext.clock.install();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	await sendFiles(sender, link, [testFile('never.txt', 1_000, 'text/plain')]);

	// Both connections exist and are trying; then the 25 seconds pass.
	await expect.poll(() => peerCount(sender)).toBe(1);
	await expect.poll(() => peerCount(host)).toBe(1);
	await sender.clock.fastForward('00:26');
	await host.clock.fastForward('00:26');

	await expect(problemTitle(sender)).toHaveText('Can’t connect to the recipient');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();
	await expect(host.locator('[data-ref="noticeTitle"]')).toHaveText('The sender couldn’t connect');
	// The link stays open for another try.
	await expect(host.locator('section[data-screen="session"]')).toBeVisible();
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
