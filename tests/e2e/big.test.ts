import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
	anotherBrowser,
	complaints,
	createLink,
	expectedFileHashes,
	folderHashes,
	folderHost,
	hostStatus,
	senderStatus,
	writeRandomFile
} from './helpers';

// A hundred megabytes and more in one batch, from one browser process to another, into the picked folder.
// The files are written to disk first: Playwright refuses input buffers over 50 MB, and paths are how a
// person picks them anyway. The measured speed goes into the report as an annotation, not an assertion,
// because CI machines vary too much for a threshold to mean anything.

const MB = 1024 * 1024;

test('a hundred megabytes in one batch, byte for byte, between two browsers', async ({
	browser,
	playwright
}, testInfo) => {
	test.setTimeout(300_000);
	const dir = testInfo.outputPath('files');
	mkdirSync(dir, { recursive: true });
	const sizes: [string, number][] = [
		['sixty 🎉 megabytes.bin', 60 * MB],
		['forty.bin', 40 * MB],
		['empty.txt', 0],
		['résumé (final).pdf', 70_000],
		['a:b?c*<d>.txt', 1_234],
		['invoice\u202Egpj.exe', 65_472]
	];
	const paths = sizes.map(([name]) => join(dir, name));
	await Promise.all(sizes.map(([, size], i) => writeRandomFile(paths[i]!, size)));
	const expected = await expectedFileHashes(paths);
	const total = sizes.reduce((sum, [, size]) => sum + size, 0);
	expect(total).toBeGreaterThan(100 * MB);

	const hostContext = await folderHost(browser);
	const senderBrowser = await anotherBrowser(playwright, testInfo);
	const senderContext = await senderBrowser.newContext();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);

	const link = await createLink(host);
	await sender.goto(link);
	await sender.locator('[data-ref="input"]').setInputFiles(paths);
	const started = Date.now();
	await sender.getByRole('button', { name: `Send ${sizes.length} files` }).click();
	await expect(senderStatus(sender)).toHaveText(`Sending ${sizes.length} files`, {
		timeout: 30_000
	});
	const connected = Date.now();
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 240_000 });
	const delivered = Date.now();
	await expect(hostStatus(host)).toHaveText('Files received');

	const rate = (ms: number) => (total / 1e6 / (ms / 1000)).toFixed(1);
	testInfo.annotations.push({
		type: 'throughput',
		description:
			`${rate(delivered - connected)} MB/s once connected, ${rate(delivered - started)} MB/s ` +
			`from Send (${(total / 1e6).toFixed(1)} MB in ${((delivered - started) / 1000).toFixed(1)} s)`
	});

	await expect(host.locator('section[data-screen="session"] .file-list li')).toHaveCount(
		sizes.length
	);
	expect(await folderHashes(host)).toEqual(expected);
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderBrowser.close();
});
