import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// Three kinds of unit tests, run together by `npm test`. This file is separate from vite.config.ts, so the
// tests don't load the pages' build setup.
export default defineConfig({
	test: {
		projects: [
			{
				// The browsers' logic, which doesn't need a page: Node 24 has the same WebCrypto, X25519 included.
				test: {
					name: 'src',
					include: ['src/**/*.test.ts'],
					exclude: ['src/**/*.browser.test.ts'],
					environment: 'node'
				}
			},
			{
				// What only a real browser has, such as the origin private file system and Web Locks, in all
				// three engines. `npx playwright install chromium firefox webkit` installs them.
				test: {
					name: 'browser',
					include: ['src/**/*.browser.test.ts'],
					// One file at a time: WebKit's persistent context (below) can't be shared between files.
					fileParallelism: false,
					provide: { privateWindow: false },
					browser: {
						enabled: true,
						provider: playwright(),
						headless: true,
						screenshotFailures: false,
						instances: [
							{ browser: 'chromium' },
							{ browser: 'firefox' },
							{
								browser: 'webkit',
								// Playwright's WebKit contexts are ephemeral, like Safari's Private Browsing, and have no
								// origin private file system. A persistent one is a normal window.
								provider: playwright({ persistentContext: 'node_modules/.cache/vitest-webkit' })
							},
							// The same engines in a private window: only detection runs there.
							{
								browser: 'webkit',
								name: 'webkit-private',
								include: ['src/files/detect.browser.test.ts'],
								provide: { privateWindow: true }
							},
							{
								browser: 'firefox',
								name: 'firefox-private',
								include: ['src/files/detect.browser.test.ts'],
								provide: { privateWindow: true },
								provider: playwright({
									launchOptions: {
										firefoxUserPrefs: { 'browser.privatebrowsing.autostart': true }
									}
								})
							}
						]
					}
				}
			},
			{
				// The Worker and its Durable Objects, in the real Workers runtime, with wrangler.jsonc's bindings.
				plugins: [
					cloudflareTest({
						wrangler: { configPath: './wrangler.jsonc' },
						// The same as local dev: no ICE servers.
						miniflare: { bindings: { ICE_SERVERS: '[]' } }
					})
				],
				test: {
					name: 'worker',
					include: ['worker/**/*.test.ts']
				}
			}
		]
	}
});
