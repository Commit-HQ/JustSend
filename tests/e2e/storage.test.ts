import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

// The browser-storage Worker in the production build, under public/_headers' CSP and Trusted Types, as
// Cloudflare would serve it: it starts through the one allowed policy, writes a file into the origin
// private file system with a sync access handle, and the page saves that file through a download link to
// an object URL, which the CSP (with no blob: source) must not block. All with nothing in the console.
//
// The sink's own logic is tested in three engines by the Vitest browser project; this proves the parts that
// only the real headers can break. The Worker is in the build once a page bundles src/files.

const assets = fileURLToPath(new URL('../../dist/client/assets/', import.meta.url));

/** The built Worker's address, if a page bundles it. */
function builtWorker(): string | undefined {
	let names: string[];
	try {
		names = readdirSync(assets);
	} catch {
		return undefined;
	}
	const name = names.find((file) => /^opfs-[\w-]+\.js$/.test(file));
	return name && `/assets/${name}`;
}

/** Everything the browser complains about, as in headers.test.ts. */
function complaints(page: Page): string[] {
	const found: string[] = [];
	page.on('console', (message) => {
		if (message.type() === 'error' || message.type() === 'warning') found.push(message.text());
	});
	page.on('pageerror', (error) => found.push(error.message));
	page.on('requestfailed', (request) => found.push(`failed ${request.url()}`));
	return found;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('the storage Worker writes a file and the page saves it, under the CSP', async ({ page }) => {
	const worker = builtWorker();
	test.skip(!worker, 'No page bundles src/files yet, so the build has no storage Worker');
	// Built from what the Worker should contain, so a change to its protocol fails here.
	expect(readFileSync(`${assets}/${worker!.split('/').pop()}`, 'utf8')).toContain(
		'createSyncAccessHandle'
	);

	const found = complaints(page);
	await page.addInitScript(() => {
		document.addEventListener('securitypolicyviolation', (event) => {
			console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`);
		});
	});
	// A page that starts no Worker of its own, so the test can create the one allowed policy.
	await page.goto('/how');

	const size = 3 * 64 * 1024 + 123;
	const downloading = page.waitForEvent('download');
	const result = await page.evaluate(
		async ({ url, size }) => {
			type Policy = { createScriptURL(url: string): string };
			const factory = (
				globalThis as unknown as {
					trustedTypes: { createPolicy(name: string, rules: Policy): Policy };
				}
			).trustedTypes;
			const policy = factory.createPolicy('justsend', { createScriptURL: (given) => given });
			const worker = new Worker(policy.createScriptURL(url), { type: 'module', name: 'e2e' });
			let nextId = 1;
			const ask = (request: Record<string, unknown>, transfer: Transferable[] = []) =>
				new Promise<void>((resolve, reject) => {
					const id = nextId++;
					const onMessage = (event: MessageEvent<{ id: number; ok: boolean; name?: string }>) => {
						if (event.data.id !== id) return;
						worker.removeEventListener('message', onMessage);
						if (event.data.ok) resolve();
						else reject(new Error(`${request.op}: ${event.data.name}`));
					};
					worker.addEventListener('message', onMessage);
					worker.addEventListener('error', (event) => reject(new Error(event.message)));
					worker.postMessage({ ...request, id }, transfer);
				});

			const path = ['justsend', `e2e-${crypto.randomUUID()}`];
			const bytes = new Uint8Array(size).map((_, i) => (i * 31 + 7) & 0xff);
			await ask({ op: 'probe', path });
			await ask({ op: 'open', path, file: 'f1' });
			for (let at = 0; at < size; at += 64 * 1024) {
				const chunk = bytes.slice(at, Math.min(at + 64 * 1024, size));
				await ask(
					{
						op: 'write',
						path,
						file: 'f1',
						at,
						data: chunk.buffer,
						offset: 0,
						length: chunk.length
					},
					[chunk.buffer]
				);
			}
			await ask({ op: 'close', path, file: 'f1' });
			worker.terminate();

			let folder = await navigator.storage.getDirectory();
			for (const name of path) folder = await folder.getDirectoryHandle(name);
			const file = await (await folder.getFileHandle('f1')).getFile();

			const link = document.createElement('a');
			link.href = URL.createObjectURL(file);
			link.download = 'received file.bin';
			document.body.append(link);
			link.click();
			link.remove();
			const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
			const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0'));
			return { size: file.size, hash: hash.join('') };
		},
		{ url: worker!, size }
	);

	expect(result.size).toBe(size);
	const expected = new Uint8Array(size).map((_, i) => (i * 31 + 7) & 0xff);
	expect(result.hash).toBe(sha256(expected));

	const download = await downloading;
	expect(download.suggestedFilename()).toBe('received file.bin');
	expect(await download.failure()).toBeNull();
	const saved = readFileSync((await download.path())!);
	expect(sha256(saved)).toBe(sha256(expected));
	expect(found).toEqual([]);
});
