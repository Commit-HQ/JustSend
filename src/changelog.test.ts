import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// Every version needs an entry in CHANGELOG.md, which becomes its GitHub release notes
// (.github/workflows/release.yml). `npm version` runs this after raising the version and stops before
// committing and tagging it when the entry is missing (docs/development.md#releasing).
it('describes the current version in the changelog', () => {
	const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
	const headings = readFileSync('CHANGELOG.md', 'utf8').match(/^## \S+/gm) ?? [];
	expect(headings).toContain(`## ${version}`);
});
