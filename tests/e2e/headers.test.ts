import { expect, test, type Page } from '@playwright/test';

// The production build under public/_headers' CSP, as Cloudflare would serve it: every page loads with no
// CSP or Trusted Types complaint in the console, and the headers really are there.

const pages = ['/', '/to', '/how', '/privacy', '/no-such-page'];

/**
 * Collects everything the browser complains about while the page is open, and every file that failed to
 * load other than the page itself (the 404 page is meant to be a 404).
 */
function complaints(page: Page): string[] {
	const found: string[] = [];
	page.on('console', (message) => {
		if (message.type() !== 'error' && message.type() !== 'warning') return;
		// Reported below with the address, which the console message lacks.
		if (message.text().startsWith('Failed to load resource')) return;
		found.push(message.text());
	});
	page.on('pageerror', (error) => found.push(error.message));
	page.on('response', (response) => {
		const isPage = response.request().isNavigationRequest();
		if (response.status() >= 400 && !isPage) found.push(`${response.status()} ${response.url()}`);
	});
	page.on('requestfailed', (request) => found.push(`failed ${request.url()}`));
	return found;
}

for (const path of pages) {
	test(`${path} loads under the CSP without complaints`, async ({ page }) => {
		const found = complaints(page);
		await page.addInitScript(() => {
			document.addEventListener('securitypolicyviolation', (event) => {
				console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`);
			});
		});
		const response = await page.goto(path);
		expect(response?.status()).toBe(path === '/no-such-page' ? 404 : 200);
		// The module script ran: it adds the footer.
		await expect(page.locator('footer')).toContainText('JustSend');
		// The stylesheet and the self-hosted fonts loaded.
		await page.evaluate(() => document.fonts.ready);
		expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain(
			'Geist'
		);
		expect(await page.evaluate(() => document.fonts.check('16px "Geist Variable"'))).toBe(true);
		expect(found).toEqual([]);
	});
}

test('the pages are sent with the security headers', async ({ request }) => {
	for (const path of pages) {
		const headers = (await request.get(path)).headers();
		expect(headers['content-security-policy']).toContain("default-src 'none'");
		expect(headers['content-security-policy']).toContain("require-trusted-types-for 'script'");
		expect(headers['referrer-policy']).toBe('no-referrer');
		expect(headers['x-content-type-options']).toBe('nosniff');
		expect(headers['cross-origin-opener-policy']).toBe('same-origin');
		expect(headers['cross-origin-resource-policy']).toBe('same-origin');
		// A year, and nothing about subdomains, which belong to whoever owns a custom domain.
		expect(headers['strict-transport-security']).toBe('max-age=31536000');
		expect(headers['permissions-policy']).toContain('camera=()');
		expect(headers['cache-control']).toBe('no-cache');
	}
});

test('hashed assets are cached for a year', async ({ page, request }) => {
	await page.goto('/');
	const script = await page.locator('script[type="module"]').getAttribute('src');
	expect(script).toMatch(/^\/assets\//);
	const headers = (await request.get(script!)).headers();
	expect(headers['cache-control']).toBe('public, max-age=31536000, immutable');
});

test('the browser enforces Trusted Types', async ({ page }) => {
	await page.goto('/');
	const refused = await page.evaluate(() => {
		try {
			document.body.insertAdjacentHTML('beforeend', '<b>x</b>');
			return false;
		} catch (error) {
			return error instanceof TypeError;
		}
	});
	expect(refused).toBe(true);
});

test('module Workers start only through the one allowed policy', async ({ page }) => {
	await page.goto('/');
	const script = await page.locator('script[type="module"]').getAttribute('src');
	const result = await page.evaluate((src) => {
		const attempt = (run: () => unknown) => {
			try {
				run();
				return 'allowed';
			} catch {
				return 'refused';
			}
		};
		const factory = (globalThis as unknown as { trustedTypes: TrustedTypes }).trustedTypes;
		type TrustedTypes = {
			createPolicy(name: string, rules: { createScriptURL(url: string): string }): Policy;
		};
		type Policy = { createScriptURL(url: string): string };
		let policy: Policy | undefined;
		return {
			plainString: attempt(() => new Worker(src, { type: 'module' })),
			otherPolicy: attempt(() => factory.createPolicy('other', { createScriptURL: (url) => url })),
			justsend: attempt(() => {
				policy = factory.createPolicy('justsend', { createScriptURL: (url) => url });
			}),
			justsendAgain: attempt(() =>
				factory.createPolicy('justsend', { createScriptURL: (url) => url })
			),
			trustedWorker: attempt(() => new Worker(policy!.createScriptURL(src), { type: 'module' }))
		};
	}, script!);
	expect(result).toEqual({
		plainString: 'refused',
		otherPolicy: 'refused',
		justsend: 'allowed',
		justsendAgain: 'refused',
		trustedWorker: 'allowed'
	});
});

test('/api/* reaches the Worker', async ({ request }) => {
	const response = await request.get('/api/anything');
	expect(response.status()).toBe(404);
	expect(await response.json()).toEqual({ error: 'not-found' });
});
