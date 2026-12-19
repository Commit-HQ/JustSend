import { expect, test } from '@playwright/test';
import {
	closeNewestPeer,
	complaints,
	createLink,
	expectedHashes,
	exposePeers,
	folderHashes,
	folderHost,
	hostStatus,
	sendFiles,
	senderStatus,
	testFile,
	waitForProgress
} from './helpers';

// A connection that drops mid-transfer: both pages notice, the host sends a fresh hello, a new handshake
// gives new keys and a new connection, and the batch continues from the chunk the host durably wrote.

const peerCount = (page: import('@playwright/test').Page) =>
	page.evaluate(() => (window as unknown as { __peers: unknown[] }).__peers.length);

test('a transfer survives a dropped connection on either side', async ({ browser }) => {
	test.setTimeout(180_000);
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	await exposePeers(hostContext);
	await exposePeers(senderContext);
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);

	// The sender's connection dies a fifth of the way through.
	const first = [
		testFile('first.bin', 24 * 1024 * 1024),
		testFile('after.txt', 3_000, 'text/plain')
	];
	await sendFiles(sender, link, first);
	await waitForProgress(sender, 0.2);
	await closeNewestPeer(sender);
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 120_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	expect(await peerCount(sender)).toBeGreaterThan(1);

	// Then the host's, in a second batch over the connection that replaced it.
	await sender.getByRole('button', { name: 'Send more files' }).click();
	const second = [testFile('second.bin', 24 * 1024 * 1024)];
	await sender.locator('[data-ref="input"]').setInputFiles(second);
	await sender.getByRole('button', { name: 'Send 1 file' }).click();
	await waitForProgress(host, 0.2);
	const hostPeers = await peerCount(host);
	await closeNewestPeer(host);
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 120_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	expect(await peerCount(host)).toBeGreaterThan(hostPeers);

	expect(await folderHashes(host)).toEqual(expectedHashes([...first, ...second]));
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
