import { expect, test } from '@playwright/test';
import {
	browserStorageHost,
	complaints,
	createLink,
	expectedHashes,
	folderHashes,
	folderHost,
	hostStatus,
	sendFiles,
	senderStatus,
	sha256,
	trickyFiles
} from './helpers';
import { readFileSync } from 'node:fs';

// Real transfers between two Chromium contexts, in the production build under its CSP: the host's page
// and the sender's page find each other through the Room, run the post-quantum handshake, connect
// directly, and the files arrive byte for byte.

test('files arrive in the picked folder, byte for byte', async ({ browser }) => {
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	const files = trickyFiles();
	const started = Date.now();
	await sendFiles(sender, link, files);

	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 60_000 });
	const seconds = (Date.now() - started) / 1000;
	await expect(hostStatus(host)).toHaveText('Files received');
	const total = files.reduce((sum, file) => sum + file.buffer.length, 0);
	test.info().annotations.push({
		type: 'throughput',
		description: `${(total / 1e6 / seconds).toFixed(1)} MB/s (${(total / 1e6).toFixed(1)} MB in ${seconds.toFixed(1)} s, connection included)`
	});

	// Every row is done on both sides.
	await expect(sender.locator('section[data-screen="transfer"] .file-list li')).toHaveCount(
		files.length
	);
	await expect(host.locator('section[data-screen="session"] .file-list li')).toHaveCount(
		files.length
	);
	expect(await folderHashes(host)).toEqual(expectedHashes(files));
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});

test('files arrive in browser storage and are saved from there', async ({ browser }) => {
	const hostContext = await browserStorageHost(browser);
	const senderContext = await browser.newContext();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	await host.goto('/');
	await expect(host.locator('[data-ref="storageHint"]')).toContainText('kept in this browser');
	const link = await createLink(host);
	const files = trickyFiles(2 * 1024 * 1024);
	await sendFiles(sender, link, files);

	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 60_000 });
	await expect(hostStatus(host)).toHaveText('Files received');

	const expected = expectedHashes(files);
	const saved: Record<string, string> = {};
	for (const name of Object.keys(expected)) {
		const downloading = host.waitForEvent('download');
		await host.getByRole('button', { name: `Save ${name}` }).click();
		const download = await downloading;
		expect(await download.failure()).toBeNull();
		saved[download.suggestedFilename()] = sha256(readFileSync((await download.path())!));
	}
	expect(saved).toEqual(expected);
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
