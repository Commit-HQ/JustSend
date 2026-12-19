// `npm run deploy`: the only way JustSend should reach Cloudflare (docs/hosting.md#deploy).
//
// A bare `wrangler deploy` goes to whatever wrangler.jsonc names, or, without an account_id, to whichever
// account the machine is logged in to, which might be on Workers Paid, billed with no cap. This refuses
// unless wrangler.jsonc names a real account ID, shows who Wrangler is logged in as and which account it
// is about to use, then builds and deploys, so what's uploaded is always a fresh build of this checkout.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// Cloudflare account IDs are 32 lowercase hexadecimal characters, as the dashboard shows them.
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

function fail(message) {
	console.error(`\nnpm run deploy: ${message}\n`);
	process.exit(1);
}

/** wrangler.jsonc's top-level account_id: JSONC, so comments are stripped first (none is inside a string). */
function configuredAccountId() {
	const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
	const json = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, string) =>
		string ? string : ''
	);
	return JSON.parse(json.replace(/,(\s*[}\]])/g, '$1')).account_id;
}

function run(command, args, env = process.env) {
	console.log(`\n$ ${[command, ...args].join(' ')}`);
	const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env });
	if (result.error) fail(`couldn't run ${command}: ${result.error.message}`);
	if (result.status !== 0) fail(`${command} ${args.join(' ')} failed (exit ${result.status}).`);
}

const accountId = configuredAccountId();
if (typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId)) {
	fail(
		[
			'wrangler.jsonc does not name the account to deploy to, so nothing was deployed.',
			'',
			`  account_id is ${JSON.stringify(accountId ?? null)}.`,
			'',
			"Set it to the ID of JustSend's dedicated Cloudflare account: the one on the Workers Free plan,",
			'with no payment method on file. In the dashboard, search (Cmd/Ctrl+K) for "Copy account ID",',
			'or find it under Account details on the Workers & Pages page; `npx wrangler whoami` lists the',
			'IDs of the accounts it can use. A fork uses its own account. See docs/hosting.md.'
		].join('\n')
	);
}

// The account in wrangler.jsonc wins over CLOUDFLARE_ACCOUNT_ID in Wrangler 4, but a different value
// there means someone meant another account: stop and ask rather than guess.
const fromEnv = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID;
if (fromEnv && fromEnv !== accountId) {
	fail(
		`CLOUDFLARE_ACCOUNT_ID is set to ${fromEnv}, but wrangler.jsonc names ${accountId}. Unset it, or make them match.`
	);
}

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
console.log(
	`Deploying to account ${accountId}, named in wrangler.jsonc. Wrangler is logged in as:`
);
run(npx, ['wrangler', 'whoami']);

// A person reads whoami and says yes. Nothing deploys unattended: CI never deploys, and `--yes` is for
// someone who has just read it.
if (!process.argv.includes('--yes')) {
	if (!process.stdin.isTTY)
		fail('not a terminal, so nobody can confirm. Run it yourself, or pass --yes.');
	const prompt = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await prompt.question(
		`\nIs ${accountId} JustSend's own account, on the Free plan with no card? Deploy there? [y/N] `
	);
	prompt.close();
	if (!/^y(es)?$/i.test(answer.trim())) fail('nothing was deployed.');
}

run('npm', ['run', 'build']);
run(npx, ['wrangler', 'deploy']);
