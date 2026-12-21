import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { complaints, createLink, folderHost } from './helpers';

// The receive page's keep-the-screen-on switch against a stand-in for the browser's screen Wake Lock, which
// headless browsers may not grant: the lock is taken only once the person turns the switch on, let go of
// when they turn it off or close the link, and a refusal is said in words under the switch.

interface WakeLog {
	requests: number;
	held: number;
	refuse: boolean;
}

/** Replaces navigator.wakeLock with one the test reads and can make refuse, as `window.__wake`. */
async function fakeWakeLock(context: BrowserContext): Promise<void> {
	await context.addInitScript(() => {
		const log = { requests: 0, held: 0, refuse: false };
		(window as unknown as { __wake: typeof log }).__wake = log;
		Object.defineProperty(navigator, 'wakeLock', {
			configurable: true,
			value: {
				request: async () => {
					log.requests++;
					if (log.refuse) throw new DOMException('Not allowed', 'NotAllowedError');
					log.held++;
					const sentinel = new EventTarget() as EventTarget & { release(): Promise<void> };
					let released = false;
					sentinel.release = async () => {
						if (released) return;
						released = true;
						log.held--;
						sentinel.dispatchEvent(new Event('release'));
					};
					return sentinel;
				}
			}
		});
	});
}

const wake = (page: Page) => page.evaluate(() => (window as unknown as { __wake: WakeLog }).__wake);

const toggle = (page: Page) => page.getByRole('switch', { name: 'Keep the screen on' });
const hint = (page: Page) => page.locator('[data-ref="awakeHint"]');

test('the keep-the-screen-on switch takes the Wake Lock only when turned on, and lets go of it', async ({
	browser
}) => {
	const context = await folderHost(browser);
	await fakeWakeLock(context);
	const host = await context.newPage();
	const problems = complaints(host);
	await createLink(host);

	// Off at first: nothing moves yet, so nothing keeps the screen on.
	await expect(toggle(host)).toBeVisible();
	await expect(toggle(host)).not.toBeChecked();
	await expect(hint(host)).toContainText('doesn’t lock');
	expect(await wake(host)).toMatchObject({ requests: 0, held: 0 });

	// The label is the target too.
	await host.getByText('Keep the screen on').click();
	await expect(toggle(host)).toBeChecked();
	await expect.poll(async () => (await wake(host)).held).toBe(1);

	await toggle(host).click();
	await expect(toggle(host)).not.toBeChecked();
	await expect.poll(async () => (await wake(host)).held).toBe(0);

	// Closing the link lets go of it too.
	await toggle(host).click();
	await expect.poll(async () => (await wake(host)).held).toBe(1);
	await host.getByRole('button', { name: 'Close link' }).click();
	// The confirm button ignores a click that comes too soon after arming, as a double-click.
	await host.waitForTimeout(400);
	await host
		.getByRole('group', { name: 'Close the link?' })
		.getByRole('button', { name: 'Close link' })
		.click();
	await expect(host.locator('section[data-screen="ended"]')).toBeVisible();
	await expect.poll(async () => (await wake(host)).held).toBe(0);

	expect(problems).toEqual([]);
	await context.close();
});

test('the switch says so when the browser refuses to keep the screen on', async ({ browser }) => {
	const context = await folderHost(browser);
	await fakeWakeLock(context);
	const host = await context.newPage();
	await createLink(host);
	await host.evaluate(() => {
		(window as unknown as { __wake: WakeLog }).__wake.refuse = true;
	});

	await toggle(host).click();
	await expect(hint(host)).toHaveText(/didn’t allow it/);
	await expect(host.locator('[data-ref="awake"]')).toHaveAttribute('data-refused', 'true');

	await toggle(host).click();
	await expect(hint(host)).toContainText('doesn’t lock');
	await context.close();
});

test('the switch isn’t offered where the browser has no Wake Lock', async ({ browser }) => {
	const context = await folderHost(browser);
	await context.addInitScript(() => {
		delete (Navigator.prototype as { wakeLock?: unknown }).wakeLock;
	});
	const host = await context.newPage();
	await createLink(host);
	await expect(host.locator('[data-ref="awake"]')).toBeHidden();
	await context.close();
});
