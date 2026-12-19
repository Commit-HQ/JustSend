import { defineConfig, devices } from '@playwright/test';

const port = 4173;

// The end-to-end tests run against the production build, served by Wrangler the way Cloudflare serves it,
// so public/_headers and its CSP apply. `npm run preview` hands the browsers no ICE servers.
export default defineConfig({
	testDir: 'tests/e2e',
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI ? [['github'], ['list']] : 'list',
	use: {
		baseURL: `http://localhost:${port}`,
		trace: 'retain-on-failure'
	},
	projects: [
		{
			name: 'chromium',
			use: {
				...devices['Desktop Chrome'],
				launchOptions: {
					// Chrome hides local addresses behind mDNS names, which two browsers on one machine can't
					// resolve in CI. Without it, two contexts see each other's host ICE candidates directly.
					args: ['--disable-features=WebRtcHideLocalIpsWithMdns']
				}
			}
		}
	],
	webServer: {
		command: 'npm run build && npm run preview',
		url: `http://localhost:${port}`,
		reuseExistingServer: !process.env.CI,
		timeout: 180_000,
		gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 }
	}
});
