import { expect, test, type Page } from '@playwright/test';
import {
	complaints,
	createLink,
	folderHost,
	hostStatus,
	sendFiles,
	senderStatus,
	testFile,
	waitForProgress
} from './helpers';

// What each page says when the link itself is the problem: incomplete, already in use, or closed.

const problemTitle = (page: Page) =>
	page.locator('section[data-screen="problem"] [data-ref="problemTitle"]');

test('an incomplete link says so and opens no connection', async ({ page }) => {
	const found = complaints(page);
	const sockets: string[] = [];
	page.on('websocket', (socket) => sockets.push(socket.url()));
	await page.goto('/to#v1.not-a-real-link');
	await expect(problemTitle(page)).toHaveText('This link isn’t complete');
	await expect(page.getByRole('button', { name: 'Try again' })).toBeHidden();
	expect(sockets).toEqual([]);
	expect(found).toEqual([]);
});

test('a link opens no connection until Send is pressed', async ({ browser }) => {
	const hostContext = await folderHost(browser);
	const host = await hostContext.newPage();
	const link = await createLink(host);
	const senderContext = await browser.newContext();
	const sender = await senderContext.newPage();
	const sockets: string[] = [];
	sender.on('websocket', (socket) => sockets.push(socket.url()));
	await sender.goto(link);
	await sender.locator('[data-ref="input"]').setInputFiles([testFile('a.txt', 10, 'text/plain')]);
	await sender.waitForTimeout(1_000);
	// A link scanner that opens the page, or a person still choosing, never occupies the room.
	expect(sockets).toEqual([]);
	await sender.getByRole('button', { name: 'Send 1 file' }).click();
	await expect(senderStatus(sender)).toHaveText('Delivered', { timeout: 30_000 });
	expect(sockets).toHaveLength(1);
	expect(sockets[0]).toMatch(/\/api\/rooms\/[\w-]{22}\?role=sender&v=1$/);
	await hostContext.close();
	await senderContext.close();
});

test('a second sender is told someone else is sending', async ({ browser }) => {
	const hostContext = await folderHost(browser);
	const host = await hostContext.newPage();
	const link = await createLink(host);

	const firstContext = await browser.newContext();
	const first = await firstContext.newPage();
	await sendFiles(first, link, [testFile('one.txt', 100, 'text/plain')]);
	await expect(senderStatus(first)).toHaveText('Delivered', { timeout: 30_000 });

	const secondContext = await browser.newContext();
	const second = await secondContext.newPage();
	const found = complaints(second);
	await sendFiles(second, link, [testFile('two.txt', 100, 'text/plain')]);
	await expect(problemTitle(second)).toHaveText('Someone else is sending', { timeout: 15_000 });
	await expect(second.getByRole('button', { name: 'Try again' })).toBeVisible();
	expect(found).toEqual([]);
	await hostContext.close();
	await firstContext.close();
	await secondContext.close();
});

test('closing the link stops the sender and keeps the files on the host', async ({ browser }) => {
	test.setTimeout(90_000);
	const hostContext = await folderHost(browser);
	const senderContext = await browser.newContext();
	const host = await hostContext.newPage();
	const sender = await senderContext.newPage();
	const hostComplaints = complaints(host);
	const senderComplaints = complaints(sender);
	const link = await createLink(host);

	await sendFiles(sender, link, [
		testFile('done-first.txt', 5_000, 'text/plain'),
		testFile('large.bin', 40 * 1024 * 1024)
	]);
	await expect(hostStatus(host)).toHaveText('Receiving files', { timeout: 30_000 });
	await waitForProgress(host, 0.05);

	await host.getByRole('button', { name: 'Close link' }).click();
	const confirm = host.getByRole('group', { name: 'Close the link?' });
	// The confirm button ignores a click that comes too soon after arming, as a double-click.
	await host.waitForTimeout(400);
	await confirm.getByRole('button', { name: 'Close link' }).click();

	await expect(host.locator('section[data-screen="ended"] [data-ref="endedTitle"]')).toHaveText(
		'You closed the link'
	);
	await expect(host.locator('section[data-screen="ended"] .file-list > li')).toHaveCount(2);
	await expect(problemTitle(sender)).toHaveText(/The recipient stopped|This link has ended/, {
		timeout: 15_000
	});
	expect([...hostComplaints, ...senderComplaints]).toEqual([]);
	await hostContext.close();
	await senderContext.close();
});
