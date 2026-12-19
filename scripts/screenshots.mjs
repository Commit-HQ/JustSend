// Screenshots of every mock state, for reviewing the design:
//
//   node scripts/screenshots.mjs /tmp/justsend-shots
//
// Starts the Vite dev server with this repository's vite.config.ts, opens every state of the mock (see
// src/ui/mock) on both pages at a desktop size and a phone size, and saves PNGs named
// <page>-<state>-<size>.png. Also the plain pages, and a couple of states with reduced motion. Any console
// error or warning is printed, since the browser tests would fail on it.
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
// vite.config.ts reads package.json relative to the working directory.
process.chdir(root);
const outDir = resolve(process.argv[2] ?? '/tmp/justsend-shots');
mkdirSync(outDir, { recursive: true });

const sizes = {
	desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
	phone: {
		viewport: { width: 390, height: 844 },
		deviceScaleFactor: 2,
		isMobile: true,
		hasTouch: true
	}
};

const server = await createServer({
	configFile: resolve(root, 'vite.config.ts'),
	server: { port: 5390, strictPort: false },
	logLevel: 'warn'
});
await server.listen();
const base = (server.resolvedUrls?.local[0] ?? 'http://localhost:5390/').replace(/\/$/, '');
console.log(`Vite at ${base}, saving to ${outDir}`);

const browser = await chromium.launch();
let count = 0;
const problems = [];

async function shoot(page, name) {
	await page.evaluate(() => document.fonts.ready);
	// Let entry transitions settle; the looping animations keep running, as a person would see them.
	await page.waitForTimeout(450);
	await page.screenshot({ path: resolve(outDir, `${name}.png`), fullPage: true });
	count += 1;
}

function watch(page, label) {
	page.on('console', (message) => {
		if (message.type() === 'error' || message.type() === 'warning')
			problems.push(`${label}: ${message.type()}: ${message.text()}`);
	});
	page.on('pageerror', (error) => problems.push(`${label}: ${error.message}`));
}

try {
	for (const [size, options] of Object.entries(sizes)) {
		const context = await browser.newContext(options);
		const page = await context.newPage();
		watch(page, size);

		for (const [name, path] of [
			['receive', '/'],
			['send', '/to']
		]) {
			await page.goto(`${base}${path}?mock&bare`);
			await page.waitForFunction(() => globalThis.__justsendMock?.states);
			const states = await page.evaluate(() => globalThis.__justsendMock.states);
			for (const state of states) {
				await page.goto(`${base}${path}?mock=${state}&bare&freeze`);
				await shoot(page, `${name}-${state}-${size}`);
			}
		}

		for (const [name, path] of [
			['how', '/how'],
			['privacy', '/privacy'],
			['404', '/404.html']
		]) {
			await page.goto(`${base}${path}`);
			await shoot(page, `${name}-${size}`);
		}
		await context.close();
	}

	// With prefers-reduced-motion: reduce, every animation is off and the states must still read.
	for (const [size, path, name] of [
		['desktop', '/?mock=receiving&bare&freeze', 'receive-receiving'],
		['phone', '/to?mock=sending&bare&freeze', 'send-sending'],
		['desktop', '/?mock=connecting&bare', 'receive-connecting']
	]) {
		const context = await browser.newContext({ ...sizes[size], reducedMotion: 'reduce' });
		const page = await context.newPage();
		watch(page, `${size} reduced motion`);
		await page.goto(`${base}${path}`);
		await shoot(page, `${name}-${size}-reduced-motion`);
		await context.close();
	}
} finally {
	await browser.close();
	await server.close();
}

console.log(`${count} screenshots in ${outDir}`);
if (problems.length) {
	console.log('Console errors and warnings:');
	for (const problem of problems) console.log(`  ${problem}`);
	process.exitCode = 1;
}
