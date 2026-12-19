import { expect, test } from '@playwright/test';
import { complaints, createLink, folderHost, sendFiles, testFile } from './helpers';

// When the two networks can't reach each other directly, there is no relay to fall back on, so both
// pages must say so plainly within the connection timeout (25 seconds), instead of waiting forever.

test('both pages say so when the two browsers can’t connect', async ({ browser }) => {
	test.setTimeout(120_000);
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	// Relay candidates only, and there are no TURN servers: the sender has no way to connect at all.
	await senderContext.addInitScript(() => {
		const Original = window.RTCPeerConnection;
		window.RTCPeerConnection = class extends Original {
			constructor(config?: RTCConfiguration) {
				super({ ...config, iceTransportPolicy: 'relay' });
			}
		};
	});
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	await sendFiles(sender, link, [testFile('never.txt', 1_000, 'text/plain')]);

	await expect(
		sender.locator('section[data-screen="problem"] [data-ref="problemTitle"]')
	).toHaveText('Can’t connect to the recipient', { timeout: 45_000 });
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();
	await expect(host.locator('[data-ref="noticeTitle"]')).toHaveText('The sender couldn’t connect', {
		timeout: 45_000
	});
	// The link stays open for another try.
	await expect(host.locator('section[data-screen="session"]')).toBeVisible();
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
