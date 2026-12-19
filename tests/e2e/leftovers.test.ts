import { expect, test, type Page } from '@playwright/test';
import { complaints } from './helpers';

// Received plaintext that a closed receive tab left in browser storage goes as soon as any JustSend page
// opens, not only the start page. The purge's own rules, such as a live tab's lock keeping its files, are
// tested in src/files; this proves every page runs it. The not-found page runs the same script as How it
// works and Privacy (src/page.ts), and its 404 status would show in the console, so it isn't repeated here.

/** The session folders in browser storage, as the receive page lays them out. */
const folders = (page: Page) =>
	page.evaluate(async () => {
		const root = await navigator.storage.getDirectory();
		const all = await root.getDirectoryHandle('justsend', { create: true });
		const names: string[] = [];
		for await (const name of all.keys()) names.push(name);
		return names;
	});

for (const path of ['/to', '/how', '/privacy']) {
	test(`${path} deletes what a closed tab left in browser storage`, async ({ page }) => {
		// A blank page of the same origin runs none of JustSend's scripts, so nothing purges early.
		await page.route('**/blank', (route) =>
			route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>blank</title>' })
		);
		await page.goto('/blank');
		await page.evaluate(async () => {
			const root = await navigator.storage.getDirectory();
			const all = await root.getDirectoryHandle('justsend', { create: true });
			const left = await all.getDirectoryHandle('left-behind', { create: true });
			const file = await left.getFileHandle('secret.bin', { create: true });
			const writable = await file.createWritable();
			await writable.write(new Uint8Array([1, 2, 3]));
			await writable.close();
		});
		expect(await folders(page)).toEqual(['left-behind']);

		const found = complaints(page);
		await page.goto(path);
		await expect.poll(() => folders(page)).toEqual([]);
		expect(found).toEqual([]);
	});
}
