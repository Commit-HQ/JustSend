import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Two kinds of unit tests, run together by `npm test`. This file is separate from vite.config.ts, so the
// tests don't load the pages' build setup.
export default defineConfig({
	test: {
		projects: [
			{
				// The browsers' logic, which doesn't need a page: Node 24 has the same WebCrypto, X25519 included.
				test: {
					name: 'src',
					include: ['src/**/*.test.ts'],
					environment: 'node'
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
