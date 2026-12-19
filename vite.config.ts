import { cloudflare } from '@cloudflare/vite-plugin';
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

// Shown on the pages so a build can be traced to what it was built from. "-dirty" marks uncommitted
// changes, including new files Git doesn't ignore, which the commit alone doesn't describe. Builds without
// Git metadata, such as from a source ZIP, are "unknown".
function commit(): string {
	const git = (command: string) =>
		execSync(`git ${command}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	try {
		const sha = git('rev-parse --short HEAD');
		return git('status --porcelain') ? `${sha}-dirty` : sha;
	} catch {
		return 'unknown';
	}
}

const from = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// After a build, the Cloudflare plugin writes .wrangler/deploy/config.json under Vite's root (src/), to send
// Wrangler to the built Worker and pages in dist/ instead of the sources. Wrangler only reads that file
// beside wrangler.jsonc, so this moves it there. Without it, `wrangler deploy` would ignore the build.
function deployConfigBesideWrangler(): Plugin {
	return {
		name: 'justsend:deploy-config-beside-wrangler',
		apply: 'build',
		buildApp: {
			order: 'post',
			async handler() {
				const written = from('./src/.wrangler/deploy/config.json');
				const wanted = from('./.wrangler/deploy/config.json');
				const config = JSON.parse(readFileSync(written, 'utf8')) as {
					configPath: string;
					auxiliaryWorkers: { configPath: string }[];
				};
				const move = (path: string) => relative(dirname(wanted), resolve(dirname(written), path));
				config.configPath = move(config.configPath);
				for (const worker of config.auxiliaryWorkers) worker.configPath = move(worker.configPath);
				mkdirSync(dirname(wanted), { recursive: true });
				writeFileSync(wanted, JSON.stringify(config));
				rmSync(from('./src/.wrangler'), { recursive: true, force: true });
			}
		}
	};
}

export default defineConfig(({ command, isPreview }) => ({
	// The pages live in src/, so they're built to the top of dist/client and served from the site's root.
	root: from('./src'),
	// Copied as they are: _headers and anything else that must keep its name.
	publicDir: from('./public'),
	plugins: [
		cloudflare({
			configPath: from('./wrangler.jsonc'),
			persistState: { path: from('./.wrangler/state') },
			// `npm run dev` hands the browsers no ICE servers, so local transfers never reach out to
			// Cloudflare's STUN: two tabs on one machine connect over host candidates. Builds keep
			// wrangler.jsonc's value, so what's deployed always has STUN.
			config: command === 'serve' && !isPreview ? { vars: { ICE_SERVERS: '[]' } } : undefined
		}),
		deployConfigBesideWrangler()
	],
	define: {
		__VERSION__: JSON.stringify(version),
		__COMMIT__: JSON.stringify(commit())
	},
	build: {
		outDir: from('./dist'),
		emptyOutDir: true,
		// No inline script for the module preload polyfill, so the CSP can stay script-src 'self'.
		modulePreload: { polyfill: false },
		// Every asset is a hashed file instead of a data: URI, so the CSP can stay 'self'-only.
		assetsInlineLimit: 0
	},
	environments: {
		// The pages. Only the browser's build gets them: the Worker's environment builds worker/index.ts.
		client: {
			build: {
				rolldownOptions: {
					input: {
						index: from('./src/index.html'),
						to: from('./src/to.html'),
						how: from('./src/how.html'),
						privacy: from('./src/privacy.html'),
						404: from('./src/404.html')
					}
				}
			}
		}
	},
	// The file transfer's Web Workers are modules, like the pages' code.
	worker: {
		format: 'es'
	}
}));
