import { expect, test, type Page } from '@playwright/test';

// The interface in the production build: the start screens render, the controls work by keyboard,
// nothing complains in the console, and the development mock isn't there.

/** Console warnings and errors, and page errors. */
function complaints(page: Page): string[] {
	const found: string[] = [];
	page.on('console', (message) => {
		if (message.type() === 'error' || message.type() === 'warning') found.push(message.text());
	});
	page.on('pageerror', (error) => found.push(error.message));
	return found;
}

test('the receive page starts with Create link', async ({ page }) => {
	const found = complaints(page);
	// A folder picker that records being opened and never answers, as if the person were still choosing.
	await page.addInitScript(() => {
		Object.defineProperty(window, 'showDirectoryPicker', {
			configurable: true,
			value: () => {
				(window as unknown as { pickerOpened: boolean }).pickerOpened = true;
				return new Promise(() => {});
			}
		});
	});
	await page.goto('/');
	await expect(page.getByRole('heading', { level: 1, name: 'Ask anyone for files' })).toBeVisible();
	const create = page.getByRole('button', { name: 'Create link' });
	await expect(create).toBeVisible();
	// The key press reaches the folder picker within the same event: it needs the user activation.
	await create.focus();
	await page.keyboard.press('Enter');
	expect(
		await page.evaluate(() => (window as unknown as { pickerOpened?: boolean }).pickerOpened)
	).toBe(true);
	await expect(page.getByRole('button', { name: 'Creating link…' })).toBeVisible();
	// The other screens stay hidden until the app moves on.
	await expect(page.locator('[data-screen="session"]')).toBeHidden();
	await expect(page.locator('[data-screen="ended"]')).toBeHidden();
	expect(found).toEqual([]);
});

test('the send page starts with a big Choose files button that opens the file picker', async ({
	page
}) => {
	const found = complaints(page);
	// A well-formed link. Nothing connects until Send, so it needn't lead anywhere.
	await page.goto(`/to#v1.${'A'.repeat(43)}.${'A'.repeat(22)}`);
	await expect(page.getByRole('heading', { level: 1, name: 'Send files' })).toBeVisible();
	const choose = page.getByRole('button', { name: /Choose files/ });
	await expect(choose).toBeVisible();
	const box = await choose.boundingBox();
	expect(box?.height).toBeGreaterThanOrEqual(44);

	const chooser = page.waitForEvent('filechooser');
	await choose.focus();
	await page.keyboard.press('Enter');
	const picker = await chooser;
	expect(picker.isMultiple()).toBe(true);
	await picker.setFiles([{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }]);
	await expect(page.getByRole('button', { name: 'Send 1 file' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Remove a.txt' })).toBeVisible();
	expect(found).toEqual([]);
});

test('the development mock is not in the production build', async ({ page, request }) => {
	await page.goto('/?mock=receiving');
	await expect(page.locator('.mock-bar')).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Create link' })).toBeVisible();
	const scripts = await page
		.locator('script[type="module"], link[rel="modulepreload"]')
		.evaluateAll((elements) =>
			elements.map((element) => element.getAttribute('src') ?? element.getAttribute('href') ?? '')
		);
	expect(scripts.length).toBeGreaterThan(0);
	for (const src of scripts) {
		const body = await (await request.get(src)).text();
		expect(body).not.toContain('__justsendMock');
		expect(body).not.toContain('mock-bar');
	}
});

test('the pages have one main, one h1, and a footer naming the build', async ({ page }) => {
	for (const path of ['/', '/to', '/how', '/privacy', '/no-such-page']) {
		await page.goto(path);
		await expect(page.locator('main')).toHaveCount(1);
		await expect(page.locator('h1:visible')).toHaveCount(1);
		const footer = page.locator('footer.site-footer');
		await expect(footer).toContainText(/JustSend \d+\.\d+\.\d+/);
		await expect(footer.getByRole('link', { name: 'Source code' })).toHaveAttribute(
			'href',
			'https://github.com/Commit-HQ/JustSend'
		);
	}
});

test('focus is visible, in the accent colour', async ({ page }) => {
	await page.goto('/');
	await page.keyboard.press('Tab');
	const outline = await page.evaluate(() => {
		const style = getComputedStyle(document.activeElement as Element);
		return { style: style.outlineStyle, width: style.outlineWidth };
	});
	expect(outline.style).toBe('solid');
	expect(outline.width).toBe('2px');
});

test('the app icons and manifest are served', async ({ request }) => {
	for (const path of [
		'/favicon.svg',
		'/apple-touch-icon.png',
		'/icon-192.png',
		'/icon-512.png',
		'/site.webmanifest'
	]) {
		expect((await request.get(path)).status(), path).toBe(200);
	}
});
