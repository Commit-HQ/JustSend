import { expect, test, type Page } from '@playwright/test';
import {
	closeNewestPeer,
	complaints,
	countSentBytes,
	createLink,
	expectedHashes,
	exposePeers,
	folderHashes,
	folderHost,
	hostStatus,
	relayOnlyWhenAsked,
	sendFiles,
	senderStatus,
	setRelayOnly,
	setSlowWrites,
	slowWritesWhenAsked,
	testFile,
	waitForProgress,
	writtenBytes
} from './helpers';

// A connection that drops and can't come back: both pages keep trying for 3 minutes, then give up. The
// sender offers Try again, the host keeps its link open, and Try again picks the same batch up where the
// host's disk left it. Playwright's clock stands in for the 3 minutes; the Room and the browsers are real.

/** Moves both pages' clocks on by `ms`, a step at a time, so sockets and handshakes keep up in between. */
async function passTime(pages: Page[], ms: number, stepMs = 10_000): Promise<void> {
	for (let passed = 0; passed < ms; passed += stepMs) {
		for (const page of pages) await page.clock.fastForward(stepMs);
		// Real time for what the timers started: a rejoin, a hello, a ping and its pong.
		await pages[0]!.waitForTimeout(150);
	}
}

const problemTitle = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemTitle"]');

test('reconnecting gives up after 3 minutes, and Try again resumes the batch', async ({
	browser
}) => {
	test.setTimeout(180_000);
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	await exposePeers(senderContext);
	await relayOnlyWhenAsked(senderContext);
	await countSentBytes(senderContext);
	// A slow disk until the drop, and a file bigger than the 16 MiB flow-control window: the batch is
	// surely unfinished then, however fast this machine is.
	await slowWritesWhenAsked(hostContext, true);
	await hostContext.clock.install();
	await senderContext.clock.install();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	const files = [
		testFile('resumed.bin', 40 * 1024 * 1024),
		testFile('after.txt', 3_000, 'text/plain')
	];
	const total = files.reduce((sum, file) => sum + file.buffer.length, 0);
	await sendFiles(sender, link, files);
	await waitForProgress(host, 0.05);

	// From now on no new connection can be made, and the working one drops.
	await setRelayOnly(sender, true);
	await closeNewestPeer(sender);
	await expect(senderStatus(sender)).toHaveText('Reconnecting');
	await expect(hostStatus(host)).toHaveText('Reconnecting');

	await passTime([sender, host], 190_000);
	// The sender: the connection was lost, and Try again is offered.
	await expect(problemTitle(sender)).toHaveText('Something went wrong');
	await expect(sender.locator('[data-ref="problemDetail"]')).toHaveText('connection lost');
	await expect(sender.getByRole('button', { name: 'Try again' })).toBeVisible();
	// The host: a notice, and the link stays open with the batch waiting.
	await expect(host.locator('[data-ref="noticeTitle"]')).toHaveText('The connection was lost');
	await expect(host.getByRole('button', { name: 'Close link' })).toBeVisible();
	await expect(hostStatus(host)).not.toHaveText('Reconnecting');

	// The host still writes what arrived before the drop (it's authentic). Once that's done, what it has
	// written is exactly where the batch must resume.
	await setSlowWrites(host, false);
	let written = -1;
	await expect
		.poll(
			async () => {
				const before = written;
				written = await writtenBytes(host);
				return written === before;
			},
			{ timeout: 30_000, intervals: [1_000] }
		)
		.toBe(true);
	expect(written).toBeGreaterThanOrEqual(0.05 * total);
	expect(written).toBeLessThan(total);

	// The network is back. Try again continues the same batch: only what the host hadn't written goes out.
	await setRelayOnly(sender, false);
	await sender.evaluate(() => ((window as unknown as { __sentBytes: number }).__sentBytes = 0));
	await sender.getByRole('button', { name: 'Try again' }).click();
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 120_000 });
	await expect(hostStatus(host)).toHaveText('Files received');
	await expect(host.locator('[data-ref="notice"]')).toBeHidden();
	const resent = await sender.evaluate(
		() => (window as unknown as { __sentBytes: number }).__sentBytes
	);
	// Chunks carry a few bytes of framing and tag each, and control messages add a little more.
	const missing = total - written;
	expect(resent).toBeGreaterThan(missing);
	expect(resent).toBeLessThan(missing * 1.01 + 64 * 1024);
	test.info().annotations.push({
		type: 'resume',
		description: `host had ${(written / 1e6).toFixed(1)} MB written; Try again sent ${(resent / 1e6).toFixed(1)} of ${(total / 1e6).toFixed(1)} MB`
	});

	// One copy of each file, whole: a restart from zero would have made a second batch.
	expect(await folderHashes(host)).toEqual(expectedHashes(files));
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
