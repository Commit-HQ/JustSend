import { defineConfig, devices } from '@playwright/test';

// E2E_PORT lets several checkouts of the repository run the suite side by side.
const port = Number(process.env.E2E_PORT ?? 4173);

const chromium = {
	...devices['Desktop Chrome'],
	launchOptions: {
		// Chrome hides local addresses behind mDNS names, which two browsers on one machine can't resolve in
		// CI. Without it, two contexts see each other's host ICE candidates directly.
		args: ['--disable-features=WebRtcHideLocalIpsWithMdns']
	}
};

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
			testIgnore: /cross-browser\.test\.ts$/,
			use: chromium
		},
		{
			// Transfers between engines. Chromium is the `browser` fixture; the tests launch Firefox and WebKit
			// themselves, with what each needs to connect. Apart, so `--project chromium` stays quick.
			name: 'cross-browser',
			testMatch: /cross-browser\.test\.ts$/,
			use: chromium
		}
	],
	webServer: {
		// A fresh local state for every run: the rate limiter on host connections keeps its counts there, and
		// two runs in a row from localhost would otherwise share one minute's 20.
		command: `rm -rf .wrangler/e2e-${port} && npm run build && npm run preview -- --port ${port} --persist-to .wrangler/e2e-${port}`,
		url: `http://localhost:${port}`,
		reuseExistingServer: !process.env.CI,
		timeout: 180_000,
		gracefulShutdown: { signal: 'SIGTERM', timeout: 2_000 }
	}
});
