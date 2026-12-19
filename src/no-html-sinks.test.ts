import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The CSP requires Trusted Types and allows none (public/_headers), so a browser refuses every string that
// would be parsed as HTML or run as code. This finds the same sinks before a browser does: text goes into
// the page with textContent and elements are made with createElement.
const sinks = [
	'innerHTML',
	'outerHTML',
	'insertAdjacentHTML',
	'document.write',
	'eval(',
	'new Function('
];

const root = fileURLToPath(new URL('.', import.meta.url));

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return /\.test\.ts$/.test(entry.name) ? [] : [path];
	});
}

describe('the code under src/', () => {
	it('has no HTML or code-string sinks', () => {
		const found = sourceFiles(root).flatMap((path) => {
			const text = readFileSync(path, 'utf8');
			return sinks
				.filter((sink) => text.includes(sink))
				.map((sink) => `${relative(root, path)}: ${sink}`);
		});
		expect(found).toEqual([]);
	});
});
