// Shared by the transfer tests: two browser contexts, one receiving (the host) and one sending, against
// the production build with no ICE servers, so they connect over host candidates.

import { createHash, randomBytes } from 'node:crypto';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { sanitizeName } from '../../src/files/names';

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Everything a page complains about. The tests expect none: the app must stay quiet. */
export function complaints(page: Page): string[] {
	const found: string[] = [];
	page.on('console', (message) => {
		if (message.type() === 'error' || message.type() === 'warning') found.push(message.text());
	});
	page.on('pageerror', (error) => found.push(error.message));
	return found;
}

export interface TestFile {
	name: string;
	mimeType: string;
	buffer: Buffer;
}

/** Random bytes, so nothing on the way can make them smaller. */
export function testFile(
	name: string,
	size: number,
	mimeType = 'application/octet-stream'
): TestFile {
	return { name, mimeType, buffer: randomBytes(size) };
}

/** Names that the host must store safely: accents, reserved characters, bidi controls, emoji. */
export function trickyFiles(bigBytes = 8 * 1024 * 1024): TestFile[] {
	return [
		testFile('empty.txt', 0, 'text/plain'),
		testFile('résumé (final).pdf', 70_000, 'application/pdf'),
		testFile('a:b?c*<d>.txt', 1_234, 'text/plain'),
		testFile('invoice\u202Egpj.exe', 65_472),
		testFile('big 🎉 file.bin', bigBytes)
	];
}

/** What each file is stored as, and its hash. */
export function expectedHashes(files: TestFile[]): Record<string, string> {
	return Object.fromEntries(files.map((file) => [sanitizeName(file.name), sha256(file.buffer)]));
}

/** In folder mode, the OPFS root stands in for the folder the person picks. */
export async function folderHost(browser: Browser): Promise<BrowserContext> {
	const context = await browser.newContext();
	await context.addInitScript(() => {
		Object.defineProperty(window, 'showDirectoryPicker', {
			configurable: true,
			value: async () => navigator.storage.getDirectory()
		});
	});
	return context;
}

/** Browser-storage mode: as in Firefox or Safari, there's no folder picker. */
export async function browserStorageHost(browser: Browser): Promise<BrowserContext> {
	const context = await browser.newContext();
	await context.addInitScript(() => {
		delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
	});
	return context;
}

/** Lets the test reach every RTCPeerConnection the page makes, as `window.__peers`. */
export async function exposePeers(context: BrowserContext): Promise<void> {
	await context.addInitScript(() => {
		const Original = window.RTCPeerConnection;
		const peers: RTCPeerConnection[] = [];
		(window as unknown as { __peers: RTCPeerConnection[] }).__peers = peers;
		window.RTCPeerConnection = class extends Original {
			constructor(config?: RTCConfiguration) {
				super(config);
				peers.push(this);
			}
		};
	});
}

/** Closes the page's newest RTCPeerConnection, as a dropped connection would end it. */
export async function closeNewestPeer(page: Page): Promise<void> {
	await page.evaluate(() => {
		const peers = (window as unknown as { __peers: RTCPeerConnection[] }).__peers;
		peers[peers.length - 1]!.close();
	});
}

/** The host presses Create link and gets the link from the session screen. */
export async function createLink(host: Page): Promise<string> {
	await host.goto('/');
	await host.getByRole('button', { name: 'Create link' }).click();
	const box = host.locator('[data-ref="linkBox"]');
	await expect(box).toBeVisible({ timeout: 15_000 });
	await expect(host.locator('section[data-screen="session"] [data-ref="status"]')).toHaveText(
		'Waiting for the sender'
	);
	const link = await box.getAttribute('title');
	expect(link).toMatch(/\/to#v1\./);
	return link!;
}

/** The sender opens the link, picks the files and presses Send. */
export async function sendFiles(sender: Page, link: string, files: TestFile[]): Promise<void> {
	await sender.goto(link);
	await sender.locator('[data-ref="input"]').setInputFiles(files);
	await sender.getByRole('button', { name: /^Send \d+ files?$/ }).click();
}

export function hostStatus(host: Page) {
	return host.locator('section[data-screen="session"] [data-ref="status"]');
}

export function senderStatus(sender: Page) {
	return sender.locator('section[data-screen="transfer"] [data-ref="status"]');
}

/** How far the batch is, from the progress bar of the page's visible files panel (0 to 1). */
export async function progress(page: Page): Promise<number> {
	const value = await page
		.locator('section[data-screen]:not([hidden]) progress.progress')
		.first()
		.getAttribute('value')
		.catch(() => null);
	return value === null ? 0 : Number(value);
}

/** Waits until the page's batch is at least `fraction` done. */
export async function waitForProgress(page: Page, fraction: number): Promise<void> {
	await expect
		.poll(() => progress(page), { timeout: 30_000, intervals: [50] })
		.toBeGreaterThanOrEqual(fraction);
}

/** The session subfolder the folder mode wrote into, as name → SHA-256. */
export async function folderHashes(host: Page): Promise<Record<string, string>> {
	return host.evaluate(async () => {
		const root = await navigator.storage.getDirectory();
		const hex = (buffer: ArrayBuffer) =>
			Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
		const out: Record<string, string> = {};
		for await (const [name, handle] of root as unknown as AsyncIterable<
			[string, FileSystemHandle]
		>) {
			if (handle.kind !== 'directory' || !name.startsWith('JustSend ')) continue;
			for await (const [fileName, file] of handle as unknown as AsyncIterable<
				[string, FileSystemHandle]
			>) {
				if (file.kind !== 'file' || fileName.endsWith('.crswap')) continue;
				const data = await (await (file as FileSystemFileHandle).getFile()).arrayBuffer();
				out[fileName] = hex(await crypto.subtle.digest('SHA-256', data));
			}
		}
		return out;
	});
}
