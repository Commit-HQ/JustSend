import { existsSync } from 'node:fs';
import { expect, test, type BrowserContext, type BrowserType } from '@playwright/test';
import {
	complaints,
	createLink,
	expectedHashes,
	folderHashes,
	folderHost,
	hostStatus,
	savedHashes,
	sendFiles,
	senderStatus,
	trickyFiles
} from './helpers';

// Transfers between engines: Firefox and WebKit on one side, Chromium on the other, in both directions.
// Chromium hosts in folder mode; Firefox and WebKit, which have no folder picker, host in browser storage
// and the files are saved from there. With no ICE servers the browsers connect over host candidates.
//
// Chromium shows its local addresses as they are (the config's --disable-features flag). WebKit offers
// only an mDNS name (`<uuid>.local`) and has no setting to show the address, yet it connects: its checks
// reach Chromium's real addresses, and Chromium learns WebKit's address from them (a peer-reflexive
// candidate), whether or not the name resolves. Firefox also hides its addresses behind mDNS names unless
// told not to; it would connect the same way, but with the pref below both sides offer real candidates and
// nothing rests on that. Two WebKit pages couldn't find each other this way where mDNS doesn't resolve,
// which is why every case here has Chromium on the other side.

const FIREFOX_PREFS = { 'media.peerconnection.ice.obfuscate_host_addresses': false };

// Firefox and WebKit launch with the project's launch options unless told otherwise, and those carry
// Chromium's command-line flag (playwright.config.ts), which WebKit on Linux refuses to start with.
const NO_CHROMIUM_ARGS = { args: [] };

/** Skips the test when the engine isn't installed (`npx playwright install firefox webkit`). */
function needs(engine: BrowserType): void {
	test.skip(
		!existsSync(engine.executablePath()),
		`${engine.name()} isn't installed: npx playwright install ${engine.name()}`
	);
}

/**
 * Skips the test when this build of the engine has no WebRTC. Playwright's WebKit is built per platform,
 * and its Linux build (the one CI runs) may lack it; the page would then rightly say it can't connect.
 */
async function needsWebRTC(context: BrowserContext): Promise<void> {
	const probe = await context.newPage();
	const has = await probe.evaluate(() => typeof RTCPeerConnection === 'function');
	await probe.close();
	test.skip(!has, 'this build of the engine has no WebRTC');
}

async function deliver(host: BrowserContext, sender: BrowserContext, bigBytes: number) {
	const hostPage = await host.newPage();
	const senderPage = await sender.newPage();
	const found = [...[hostPage, senderPage].map(complaints)];
	// One navigation per page: WebKit warns about cross-origin isolation on every later one, since the
	// pages send COOP without COEP. createLink and sendFiles each navigate once.
	const link = await createLink(hostPage);
	const files = trickyFiles(bigBytes);
	await sendFiles(senderPage, link, files);
	await expect(senderStatus(senderPage)).toHaveText('Delivered', { timeout: 60_000 });
	await expect(hostStatus(hostPage)).toHaveText('Files received');
	return { hostPage, files, complaints: () => found.flat() };
}

test('Firefox sends to Chromium, into the picked folder', async ({ browser, playwright }) => {
	needs(playwright.firefox);
	const firefox = await playwright.firefox.launch({
		...NO_CHROMIUM_ARGS,
		firefoxUserPrefs: FIREFOX_PREFS
	});
	const { hostPage, files, complaints } = await deliver(
		await folderHost(browser),
		await firefox.newContext(),
		8 * 1024 * 1024
	);
	expect(await folderHashes(hostPage)).toEqual(expectedHashes(files));
	expect(complaints()).toEqual([]);
	await firefox.close();
});

test('Chromium sends to Firefox, into browser storage, saved from there', async ({
	browser,
	playwright,
	baseURL
}) => {
	needs(playwright.firefox);
	const firefox = await playwright.firefox.launch({
		...NO_CHROMIUM_ARGS,
		firefoxUserPrefs: FIREFOX_PREFS
	});
	const { hostPage, files, complaints } = await deliver(
		await firefox.newContext({ baseURL }),
		await browser.newContext(),
		4 * 1024 * 1024
	);
	const expected = expectedHashes(files);
	expect(await savedHashes(hostPage, Object.keys(expected))).toEqual(expected);
	expect(complaints()).toEqual([]);
	await firefox.close();
});

test('WebKit sends to Chromium, into the picked folder', async ({ browser, playwright }) => {
	needs(playwright.webkit);
	const webkit = await playwright.webkit.launch(NO_CHROMIUM_ARGS);
	const sender = await webkit.newContext();
	await needsWebRTC(sender);
	const { hostPage, files, complaints } = await deliver(
		await folderHost(browser),
		sender,
		8 * 1024 * 1024
	);
	expect(await folderHashes(hostPage)).toEqual(expectedHashes(files));
	expect(complaints()).toEqual([]);
	await webkit.close();
});

test('Chromium sends to WebKit, into browser storage, saved from there', async ({
	browser,
	playwright,
	baseURL
}, testInfo) => {
	needs(playwright.webkit);
	// Playwright's WebKit contexts are ephemeral, like Safari's Private Browsing, and have no origin private
	// file system; the page would rightly say private windows can't receive. A persistent one is a window.
	const host = await playwright.webkit.launchPersistentContext(testInfo.outputPath('webkit'), {
		...NO_CHROMIUM_ARGS,
		baseURL
	});
	await needsWebRTC(host);
	const { hostPage, files, complaints } = await deliver(
		host,
		await browser.newContext(),
		4 * 1024 * 1024
	);
	const expected = expectedHashes(files);
	expect(await savedHashes(hostPage, Object.keys(expected))).toEqual(expected);
	expect(complaints()).toEqual([]);
	await host.close();
});
