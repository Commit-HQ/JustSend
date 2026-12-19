// Shared by the transfer tests: two browser contexts, one receiving (the host) and one sending, against
// the production build with no ICE servers, so they connect over host candidates.

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { finished } from 'node:stream/promises';
import {
	expect,
	type Browser,
	type BrowserContext,
	type Page,
	type PlaywrightWorkerArgs,
	type TestInfo
} from '@playwright/test';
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

/** Lets the test reach every WebSocket the page opens, as `window.__sockets`. */
export async function exposeSockets(context: BrowserContext): Promise<void> {
	await context.addInitScript(() => {
		const Original = window.WebSocket;
		const sockets: WebSocket[] = [];
		(window as unknown as { __sockets: WebSocket[] }).__sockets = sockets;
		window.WebSocket = class extends Original {
			constructor(url: string | URL, protocols?: string | string[]) {
				super(url, protocols);
				sockets.push(this);
			}
		};
	});
}

/** How many RTCPeerConnections the page has made (see exposePeers). */
export function peerCount(page: Page): Promise<number> {
	return page.evaluate(() => (window as unknown as { __peers: unknown[] }).__peers.length);
}

/** How many WebSockets the page has opened (see exposeSockets). */
export function socketCount(page: Page): Promise<number> {
	return page.evaluate(() => (window as unknown as { __sockets: unknown[] }).__sockets.length);
}

/** Closes the page's newest WebSocket, as a network change does: the page reconnects by itself. */
export async function closeNewestSocket(page: Page): Promise<void> {
	await page.evaluate(() => {
		const sockets = (window as unknown as { __sockets: WebSocket[] }).__sockets;
		sockets[sockets.length - 1]!.close();
	});
}

/**
 * New RTCPeerConnections in the page use relay candidates only while `window.__relayOnly` is true. With no
 * TURN server there are none, so no new connection can be made: a network that blocks every direct path.
 */
export async function relayOnlyWhenAsked(
	context: BrowserContext,
	initially = false
): Promise<void> {
	await context.addInitScript((initially) => {
		const Original = window.RTCPeerConnection;
		const flag = window as unknown as { __relayOnly: boolean };
		flag.__relayOnly = initially;
		window.RTCPeerConnection = class extends Original {
			constructor(config?: RTCConfiguration) {
				super(flag.__relayOnly ? { ...config, iceTransportPolicy: 'relay' } : config);
			}
		};
	}, initially);
}

/** Sets `window.__relayOnly` in the page (see relayOnlyWhenAsked). */
export async function setRelayOnly(page: Page, on: boolean): Promise<void> {
	await page.evaluate((value) => {
		(window as unknown as { __relayOnly: boolean }).__relayOnly = value;
	}, on);
}

/**
 * The folder's writes take 100 ms each while `window.__slowWrites` is true: a slow disk, which also keeps a
 * transfer slow enough to act at a given point of it, however fast the machine. `window.__writtenBytes`
 * counts the bytes written.
 */
export async function slowWritesWhenAsked(
	context: BrowserContext,
	initially = false
): Promise<void> {
	await context.addInitScript((initially) => {
		const flag = window as unknown as { __slowWrites: boolean; __writtenBytes: number };
		flag.__slowWrites = initially;
		flag.__writtenBytes = 0;
		const write = FileSystemWritableFileStream.prototype.write;
		FileSystemWritableFileStream.prototype.write = async function (
			this: FileSystemWritableFileStream,
			...args: Parameters<typeof write>
		) {
			if (flag.__slowWrites) await new Promise((resolve) => setTimeout(resolve, 100));
			await write.apply(this, args);
			const data = (args[0] as { data?: unknown }).data;
			if (ArrayBuffer.isView(data)) flag.__writtenBytes += data.byteLength;
		};
	}, initially);
}

/** The bytes the page's folder writes have written so far (see slowWritesWhenAsked). */
export async function writtenBytes(page: Page): Promise<number> {
	return page.evaluate(() => (window as unknown as { __writtenBytes: number }).__writtenBytes);
}

/** Sets `window.__slowWrites` in the page (see slowWritesWhenAsked). */
export async function setSlowWrites(page: Page, on: boolean): Promise<void> {
	await page.evaluate((value) => {
		(window as unknown as { __slowWrites: boolean }).__slowWrites = value;
	}, on);
}

/** Counts the bytes the page sends on its data channels, as `window.__sentBytes`. */
export async function countSentBytes(context: BrowserContext): Promise<void> {
	await context.addInitScript(() => {
		const counter = window as unknown as { __sentBytes: number };
		counter.__sentBytes = 0;
		const send = RTCDataChannel.prototype.send;
		RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: never) {
			counter.__sentBytes += (data as ArrayBufferView).byteLength;
			send.call(this, data);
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

export function problemTitle(sender: Page) {
	return sender.locator('section[data-screen="problem"] [data-ref="problemTitle"]');
}

export function problemBody(sender: Page) {
	return sender.locator('section[data-screen="problem"] [data-ref="problemBody"]');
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

/** Browser storage: presses Save for each named file and hashes what was downloaded, as name → SHA-256. */
export async function savedHashes(host: Page, names: string[]): Promise<Record<string, string>> {
	const saved: Record<string, string> = {};
	for (const name of names) {
		const downloading = host.waitForEvent('download');
		await host.getByRole('button', { name: `Save ${name}` }).click();
		const download = await downloading;
		expect(await download.failure()).toBeNull();
		// WebKit on macOS reports the name decomposed (NFD), as macOS file names traditionally are: the same
		// name, so it's compared composed.
		const savedName = download.suggestedFilename().normalize('NFC');
		// WebKit on Linux puts an underscore for every space in a download's name, which the page doesn't
		// choose: the same file, so it counts under the name it was saved as.
		const gtkName = process.platform === 'linux' && savedName === name.replaceAll(' ', '_');
		saved[gtkName ? name : savedName] = sha256(readFileSync((await download.path())!));
	}
	return saved;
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

/**
 * A second browser of the project's engine, launched with the project's own options. Two contexts in one
 * browser share its process and its network thread, which caps a transfer at a third of what two
 * browsers manage; two processes are closer to two computers.
 */
export async function anotherBrowser(
	playwright: PlaywrightWorkerArgs['playwright'],
	testInfo: TestInfo
): Promise<Browser> {
	const use = testInfo.project.use;
	return playwright[use.browserName ?? 'chromium'].launch(use.launchOptions);
}

/** A file of random bytes on disk, written a mebibyte at a time. Inputs over 50 MB must be paths. */
export async function writeRandomFile(path: string, size: number): Promise<void> {
	const out = createWriteStream(path);
	for (let written = 0; written < size;) {
		const chunk = randomBytes(Math.min(1024 * 1024, size - written));
		written += chunk.length;
		if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
	}
	out.end();
	await finished(out);
}

/** SHA-256 of a file on disk, read as a stream. */
export async function hashFile(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest('hex');
}

/** What each file on disk is stored as by the host, and its hash. */
export async function expectedFileHashes(paths: string[]): Promise<Record<string, string>> {
	const entries = await Promise.all(
		paths.map(async (path) => [sanitizeName(basename(path)), await hashFile(path)] as const)
	);
	return Object.fromEntries(entries);
}
